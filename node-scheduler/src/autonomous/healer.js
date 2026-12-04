import axios from 'axios';
import OpenAI from 'openai';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { publishArticle } from '../publishers/index.js';
import { renderArticleHtml } from '../templates/renderer.js';
import { submitToIndexNow } from '../indexing/indexnow.js';
import { sendNotification } from '../notify/notifier.js';
import { fetchGscPageMetrics } from './gsc.js';

/**
 * Phase 1A: Bidirectional Auto-Silo Internal Linking
 * Direction 1 (Old -> New): Finds up to 3 semantically closest older published articles on the SAME site
 *   and injects a contextual link pointing to the new article.
 * Direction 2 (New -> Site Pool): Also checks existing site pages (Sitemap existing_links + other published posts)
 *   and injects up to 2 relevant internal links into the target article if missing.
 */
export async function runAutoSiloForArticle({ store, site, newArticleId, newArticle, publishedUrl }) {
  if (!publishedUrl) {
    return { updated: 0, old_to_new: 0, new_to_old: 0, candidates_count: 0, already_linked: 0, errors: ['文章尚无已发布 URL'] };
  }

  // Note: listArticles() does NOT select generated_json — do NOT filter by a.generated_json!
  const allPublished = store.listArticles({ siteId: site.id, state: 'published', limit: 80 });
  const candidates = allPublished
    .filter((a) => a.id !== Number(newArticleId) && a.published_url)
    .map((a) => ({
      id: a.id,
      title: a.keyword,
      keyword: a.keyword,
      url: a.published_url,
    }));

  let oldToNew = 0;
  let newToOld = 0;
  let alreadyLinked = 0;
  const errors = [];
  let matches = [];

  // Direction 1: Inject link pointing TO newArticle into up to 3 older published articles
  if (candidates.length > 0) {
    const resp = await axios.post(
      `${config.scraperUrl}/autonomous/silo-match`,
      {
        new_title: newArticle.title || newArticle.focus_keyword || '',
        new_keyword: newArticle.focus_keyword || '',
        new_excerpt: newArticle.meta_description || '',
        candidates,
        top_k: 3,
      },
      { timeout: 15_000 }
    );
    matches = resp.data?.matches || [];

    for (const m of matches) {
      try {
        const oldRow = store.getArticleById(m.id);
        if (!oldRow || !oldRow.generated_json) continue;
        const oldGen = JSON.parse(oldRow.generated_json);
        if ((oldGen.content_html || '').includes(publishedUrl)) {
          alreadyLinked += 1;
          continue;
        }

        const linkSnippet = `\n<p><strong>Related Guide:</strong> For deeper 2026 benchmarks and specifications, see our updated breakdown on <a href="${publishedUrl}">${m.suggested_anchor || newArticle.title}</a>.</p>`;
        oldGen.content_html = `${oldGen.content_html || ''}${linkSnippet}`;

        const freshHtml = renderArticleHtml({ article: oldGen, site });
        await publishArticle({
          site,
          article: oldGen,
          renderedHtml: freshHtml,
          publishStatus: 'publish',
          featuredImage: oldRow.featured_image_url ? { url: oldRow.featured_image_url, alt: oldGen.title } : null,
        });

        store.updateState(oldRow.id, 'published', {
          generated_json: JSON.stringify(oldGen),
          rendered_html: freshHtml,
        });

        const simLabel = m.score > 0.05 ? `相似度 ${m.score}` : '同站最新关联';
        store.createHealLog({
          siteId: site.id,
          articleId: oldRow.id,
          actionType: 'auto_silo',
          targetUrl: oldRow.published_url || '',
          summary: `老文章 #${oldRow.id} → 注入指向 #${newArticleId} 的内链「${m.suggested_anchor}」(${simLabel})`,
          status: 'done',
        });
        oldToNew += 1;
      } catch (err) {
        errors.push(`#${m.id}: ${err.message}`);
        logger.warn('Auto-Silo old->new update failed', { oldId: m.id, err: err.message });
      }
    }
  }

  // Direction 2: Ensure newArticle itself links out to existing site pages (Sitemap existing_links + published pool)
  try {
    const targetRow = store.getArticleById(Number(newArticleId));
    if (targetRow && targetRow.generated_json) {
      const targetGen = JSON.parse(targetRow.generated_json);
      const siteLinks = store.getInternalLinksForSite(site.id, 40) || [];
      const linkPool = siteLinks
        .filter((l) => l.published_url && l.published_url !== publishedUrl && !(targetGen.content_html || '').includes(l.published_url))
        .slice(0, 3);

      if (linkPool.length > 0 && oldToNew === 0) {
        const itemsHtml = linkPool
          .map((l) => `<li><a href="${l.published_url}">${l.title || l.keyword || l.published_url}</a></li>`)
          .join('');
        targetGen.content_html = `${targetGen.content_html || ''}\n<h3>Further Reading on ${site.name}</h3>\n<ul>${itemsHtml}</ul>`;
        const freshHtml = renderArticleHtml({ article: targetGen, site });
        await publishArticle({
          site,
          article: targetGen,
          renderedHtml: freshHtml,
          publishStatus: 'publish',
          featuredImage: targetRow.featured_image_url ? { url: targetRow.featured_image_url, alt: targetGen.title } : null,
        });
        store.updateState(targetRow.id, 'published', {
          generated_json: JSON.stringify(targetGen),
          rendered_html: freshHtml,
        });
        store.createHealLog({
          siteId: site.id,
          articleId: targetRow.id,
          actionType: 'auto_silo',
          targetUrl: publishedUrl,
          summary: `文章 #${targetRow.id} 正文自动补入 ${linkPool.length} 条全站关联内链`,
          status: 'done',
        });
        newToOld = linkPool.length;
      }
    }
  } catch (err) {
    errors.push(`new->old: ${err.message}`);
  }

  return {
    updated: oldToNew + newToOld,
    old_to_new: oldToNew,
    new_to_old: newToOld,
    candidates_count: candidates.length,
    already_linked: alreadyLinked,
    errors,
    matches,
  };
}

/**
 * Phase 1B-1: Page Health & GSC Decline Diagnostic Scanner
 * Scans ALL published pages on a site BEFORE healing:
 * - Pulls real 14d vs prev-14d GSC clicks/impressions/position_drop if GSC Service Account is configured
 * - Audits word count, H2 structure, internal link count, FAQ schema, age in days, and computes Health Score (0-100)
 */
export async function diagnoseSitePagesForHealing({ store, site }) {
  const published = store.listArticles({ siteId: site.id, state: 'published', limit: 60 });
  const gsc = await fetchGscPageMetrics(site.domain, { store, siteId: site.id });
  const cleanHost = String(site.domain || '').replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();

  const pages = [];
  for (const row of published) {
    const full = store.getArticleById(row.id);
    if (!full) continue;
    let gen = {};
    try { gen = full.generated_json ? JSON.parse(full.generated_json) : {}; } catch {}

    const bodyHtml = gen.content_html || full.rendered_html || '';
    const plainText = bodyHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const wordCount = plainText ? plainText.split(' ').length : 0;
    const h2Count = (bodyHtml.match(/<h2\b/gi) || []).length;
    const hasFaq = (Array.isArray(gen.faq) && gen.faq.length >= 2) || /FAQPage/i.test(full.rendered_html || '');
    const hrefs = [...bodyHtml.matchAll(/href=["']([^"']+)["']/gi)].map((m) => m[1]);
    const internalLinkCount = hrefs.filter((h) => h.startsWith('/') || (cleanHost && h.toLowerCase().includes(cleanHost))).length;

    const pubDate = full.published_at || full.updated_at || full.created_at;
    const ageDays = pubDate ? Math.max(0, Math.floor((Date.now() - new Date(pubDate).getTime()) / 86400_000)) : 0;

    const normUrl = String(full.published_url || '').replace(/\/+$/, '').toLowerCase();
    const gscMetric = normUrl ? gsc.metrics.get(normUrl) || null : null;

    let score = 100;
    const issues = [];

    if (wordCount < 900) {
      score -= 22;
      issues.push(`字数偏薄 (${wordCount}词)`);
    }
    if (h2Count < 3) {
      score -= 12;
      issues.push(`H2 结构不足 (${h2Count}个)`);
    }
    if (internalLinkCount === 0) {
      score -= 18;
      issues.push('缺少站内内链 (孤岛页)');
    }
    if (!hasFaq) {
      score -= 12;
      issues.push('缺少 FAQ Schema');
    }
    if (ageDays >= 30) {
      score -= 15;
      issues.push(`${ageDays} 天未更新`);
    }
    if (gscMetric) {
      if (gscMetric.position_drop >= 3) {
        score -= 30;
        issues.push(`GSC 排名下滑 -${gscMetric.position_drop} 位`);
      }
      if (gscMetric.impressions >= 100 && gscMetric.ctr < 0.015) {
        score -= 15;
        issues.push(`高曝光低点击 (CTR ${(gscMetric.ctr * 100).toFixed(1)}%)`);
      }
    }

    score = Math.max(10, Math.min(100, score));
    const recommendedHeal = score < 78 || (gscMetric && gscMetric.position_drop >= 3);

    pages.push({
      article_id: full.id,
      title: gen.title || full.keyword,
      keyword: full.keyword,
      published_url: full.published_url || '',
      word_count: wordCount,
      h2_count: h2Count,
      internal_links: internalLinkCount,
      has_faq: hasFaq,
      age_days: ageDays,
      gsc: gscMetric,
      health_score: score,
      issues,
      recommended_heal: Boolean(recommendedHeal),
    });
  }

  // Sort worst health score first so user immediately sees pages needing attention
  pages.sort((a, b) => a.health_score - b.health_score);

  return {
    site_id: site.id,
    gsc_configured: gsc.configured,
    gsc_error: gsc.error,
    total_pages: pages.length,
    needs_heal_count: pages.filter((p) => p.recommended_heal).length,
    pages,
  };
}

/**
 * Phase 1B-2: Self-Healing SEO Article Refresh
 * Fetches fresh Top-3 SERP competitors, identifies information gaps via DeepSeek,
 * upgrades content density while STRICTLY preserving original URL slug, republishes & pings IndexNow.
 */
export async function healSingleArticle({ store, site, articleId }) {
  const row = store.getArticleById(Number(articleId));
  if (!row || !row.generated_json) {
    throw new Error(`Published article #${articleId} not found`);
  }

  const oldGen = JSON.parse(row.generated_json);
  const originalSlug = oldGen.slug;

  const serpResp = await axios.post(
    `${config.scraperUrl}/scrape`,
    {
      keyword: row.keyword,
      language_code: site.language || 'en',
      top_n: 3,
      mock: config.mockMode,
    },
    { timeout: 60_000 }
  );
  const competitors = (serpResp.data?.competitors || []).map((c) => ({
    title: c.title,
    headings: (c.headings || []).slice(0, 8),
  }));

  let upgraded = { ...oldGen };

  if (config.mockMode || !config.llm.apiKey) {
    upgraded.content_html = `${oldGen.content_html}\n<h2>2026 Market & Specification Update</h2>\n<p>Updated with latest industry benchmarks, pricing shifts, and buyer evaluation criteria for ${row.keyword}.</p>`;
    upgraded.meta_title = oldGen.meta_title;
  } else {
    const client = new OpenAI({ apiKey: config.llm.apiKey, baseURL: config.llm.baseUrl });
    const completion = await client.chat.completions.create({
      model: config.llm.model,
      temperature: 0.4,
      max_tokens: 3500,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: `You are a senior Self-Healing SEO editor for "${site.name}" (${site.domain}).
Compare our existing article against the current Top-3 SERP competitor headings.
Identify missing subtopics, outdated data, or thin sections, and return an upgraded version with higher information density and 2026 data.
CRITICAL RULE: Keep the exact same topic intent and NEVER change the URL slug.
Return ONLY valid JSON: { "meta_title": "...", "meta_description": "...", "summary_bullets": ["..."], "content_html": "<h2>...</h2>...", "faq": [{"question":"...","answer":"..."}], "heal_summary": "1-sentence summary of what was improved" }`,
        },
        {
          role: 'user',
          content: JSON.stringify({
            keyword: row.keyword,
            existing_title: oldGen.title,
            existing_bullets: oldGen.summary_bullets || [],
            existing_html_excerpt: String(oldGen.content_html || '').slice(0, 6000),
            fresh_top3_competitors: competitors,
          }),
        },
      ],
    });

    const raw = (completion.choices?.[0]?.message?.content || '')
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '');
    const parsed = JSON.parse(raw);

    upgraded = {
      ...oldGen,
      slug: originalSlug,
      meta_title: String(parsed.meta_title || oldGen.meta_title || oldGen.title).slice(0, 60),
      meta_description: String(parsed.meta_description || oldGen.meta_description || '').slice(0, 160),
      summary_bullets: Array.isArray(parsed.summary_bullets) && parsed.summary_bullets.length ? parsed.summary_bullets : oldGen.summary_bullets,
      content_html: parsed.content_html || oldGen.content_html,
      faq: Array.isArray(parsed.faq) && parsed.faq.length ? parsed.faq : oldGen.faq,
    };
    upgraded._healSummary = String(parsed.heal_summary || '补充最新 SERP 信息差与 2026 数据并翻新结构');
  }

  const freshHtml = renderArticleHtml({ article: upgraded, site });
  const pubRes = await publishArticle({
    site,
    article: upgraded,
    renderedHtml: freshHtml,
    publishStatus: 'publish',
    featuredImage: row.featured_image_url ? { url: row.featured_image_url, alt: upgraded.title } : null,
  });

  if (pubRes.publishedUrl) {
    await submitToIndexNow({ site, publishedUrl: pubRes.publishedUrl }).catch(() => {});
  }

  const healSummary = upgraded._healSummary || '完成 SERP 竞品信息差对比与 2026 内容翻新，保留原 Slug 覆写发布';
  delete upgraded._healSummary;

  store.updateState(row.id, 'published', {
    generated_json: JSON.stringify(upgraded),
    rendered_html: freshHtml,
    published_url: pubRes.publishedUrl || row.published_url,
    published_at: new Date().toISOString(),
  });

  const log = store.createHealLog({
    siteId: site.id,
    articleId: row.id,
    actionType: 'gsc_heal',
    targetUrl: pubRes.publishedUrl || row.published_url || '',
    summary: healSummary,
    status: 'done',
  });

  await sendNotification({
    title: `🩹 [SEO 自愈翻新完成] ${site.id} · #${row.id}`,
    body: `文章「${upgraded.title}」已对照最新 Top3 竞品完成翻新并覆写发布（保留原 Slug）。\n改进摘要：${healSummary}\n链接：${pubRes.publishedUrl || row.published_url}`,
  }).catch(() => {});

  return { article_id: row.id, url: pubRes.publishedUrl || row.published_url, summary: healSummary, log };
}
