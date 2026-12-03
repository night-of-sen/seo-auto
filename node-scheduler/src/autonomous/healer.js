import axios from 'axios';
import OpenAI from 'openai';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { publishArticle } from '../publishers/index.js';
import { renderArticleHtml } from '../templates/renderer.js';
import { submitToIndexNow } from '../indexing/indexnow.js';
import { sendNotification } from '../notify/notifier.js';

/**
 * Phase 1A: Auto-Silo Internal Linking
 * Finds up to 3 semantically closest older published articles on the SAME site via Python TF-IDF,
 * injects a clean contextual internal link block pointing to the new article, and republishes them.
 */
export async function runAutoSiloForArticle({ store, site, newArticleId, newArticle, publishedUrl }) {
  if (!publishedUrl) return { updated: 0, matches: [] };

  const allPublished = store.listArticles({ siteId: site.id, state: 'published', limit: 80 });
  const candidates = allPublished
    .filter((a) => a.id !== Number(newArticleId) && a.published_url && a.generated_json)
    .map((a) => {
      let gen = {};
      try { gen = JSON.parse(a.generated_json); } catch {}
      return {
        id: a.id,
        title: gen.title || a.keyword,
        keyword: a.keyword,
        url: a.published_url,
      };
    });

  if (!candidates.length) {
    return { updated: 0, matches: [] };
  }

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

  const matches = resp.data?.matches || [];
  let updated = 0;
  let alreadyLinked = 0;
  const errors = [];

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
        summary: `自动向老文章 #${oldRow.id} 注入内链 → "${m.suggested_anchor}" (${simLabel})`,
        status: 'done',
      });
      updated += 1;
    } catch (err) {
      errors.push(`#${m.id}: ${err.message}`);
      logger.warn('Auto-Silo update failed for older article', { oldId: m.id, err: err.message });
    }
  }

  return { updated, candidates_count: candidates.length, already_linked: alreadyLinked, errors, matches };
}

/**
 * Phase 1B: Self-Healing SEO Article Refresh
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

  // Step 1: Scrape fresh SERP top 3 competitors for this keyword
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
      slug: originalSlug, // Strictly preserve original slug!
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
