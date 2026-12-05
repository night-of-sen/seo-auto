import axios from 'axios';
import OpenAI from 'openai';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { publishArticle } from '../publishers/index.js';
import { renderArticleHtml } from '../templates/renderer.js';
import { submitToIndexNow } from '../indexing/indexnow.js';
import { sendNotification } from '../notify/notifier.js';
import { fetchGscPageMetrics } from './gsc.js';
import { getSiteFirstPartyFacts, formatFirstPartyFactsForPrompt, notifyGfhPublished } from './gfhBridge.js';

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
      const siteLinks = store.getRecentPublishedLinks(site.id, 40) || [];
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

function countWordsInHtml(html = '') {
  const plainText = String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return plainText ? plainText.split(' ').length : 0;
}

function countInternalLinksInHtml(html = '', siteDomain = '') {
  const cleanHost = String(siteDomain || '').replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
  const hrefs = [...String(html || '').matchAll(/href=["']([^"']+)["']/gi)].map((m) => m[1]);
  return hrefs.filter((h) => h.startsWith('/') || (cleanHost && h.toLowerCase().includes(cleanHost))).length;
}

/**
 * Shared single-source-of-truth page health auditor used by both Diagnosis and Healing (before/after).
 */
export function auditArticleHealth({ full, site, gscMetric = null }) {
  let gen = {};
  try { gen = full.generated_json ? JSON.parse(full.generated_json) : {}; } catch {}

  const bodyHtml = gen.content_html || full.rendered_html || '';
  const wordCount = countWordsInHtml(bodyHtml);
  const h2Count = (bodyHtml.match(/<h2\b/gi) || []).length;
  const hasFaq = (Array.isArray(gen.faq) && gen.faq.length >= 2) || /FAQPage/i.test(full.rendered_html || '');
  const internalLinkCount = countInternalLinksInHtml(bodyHtml, site.domain);

  const pubDate = full.published_at || full.updated_at || full.created_at;
  const ageDays = pubDate ? Math.max(0, Math.floor((Date.now() - new Date(pubDate).getTime()) / 86400_000)) : 0;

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
    if (gscMetric.position >= 4 && gscMetric.position <= 20) {
      score -= 10;
      issues.push(`🎯 第 ${gscMetric.position.toFixed(1)} 位 (4-20名AI概览潜力页)`);
    }
  }

  score = Math.max(10, Math.min(100, score));
  const isStrikingDistance = Boolean(gscMetric && gscMetric.position >= 4 && gscMetric.position <= 20);
  const recommendedHeal = score < 78 || (gscMetric && gscMetric.position_drop >= 3) || isStrikingDistance;

  return {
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

  const pages = [];
  for (const row of published) {
    const full = store.getArticleById(row.id);
    if (!full) continue;
    const normUrl = String(full.published_url || '').replace(/\/+$/, '').toLowerCase();
    const gscMetric = normUrl ? gsc.metrics.get(normUrl) || null : null;
    pages.push(auditArticleHealth({ full, site, gscMetric }));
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
 * Diagnoses exact page deficiencies, fetches fresh Top-3 SERP competitors + same-site internal link pool + first-party facts,
 * upgrades content depth with 2026 Answer-First chunks & weaves internal links while STRICTLY preserving original URL slug,
 * republishes, pings IndexNow, notifies GFH for 7-day AI citation retest, and verifies before->after health score improvement.
 */
export async function healSingleArticle({ store, site, articleId, buyerQuestion = '', citedCompetitorUrls = [] }) {
  const row = store.getArticleById(Number(articleId));
  if (!row || !row.generated_json) {
    throw new Error(`Published article #${articleId} not found`);
  }

  const before = auditArticleHealth({ full: row, site });
  const oldGen = JSON.parse(row.generated_json);
  const originalSlug = oldGen.slug;
  const targetWordCount = Math.max(1250, before.word_count + 350);
  const firstPartyFactsText = formatFirstPartyFactsForPrompt(
    getSiteFirstPartyFacts({ store, siteId: site.id })
  );

  // Pull real same-site internal links (other published articles + imported sitemap URLs) to cure orphan pages
  const rawLinks = store.getRecentPublishedLinks(site.id, 30) || [];
  const seenLinkUrls = new Set([String(row.published_url || '').replace(/\/+$/, '').toLowerCase()]);
  const candidateInternalLinks = [];
  for (const l of rawLinks) {
    const u = String(l.published_url || '').trim();
    const norm = u.replace(/\/+$/, '').toLowerCase();
    if (!u || seenLinkUrls.has(norm)) continue;
    seenLinkUrls.add(norm);
    candidateInternalLinks.push({
      title: l.title || l.keyword || u,
      url: u,
    });
    if (candidateInternalLinks.length >= 8) break;
  }

  let competitors = [];
  try {
    const serpResp = await axios.post(
      `${config.scraperUrl}/scrape`,
      {
        keyword: buyerQuestion || row.keyword,
        language_code: site.language || 'en',
        top_n: 3,
        mock: config.mockMode,
      },
      { timeout: 45_000 }
    );
    competitors = (serpResp.data?.competitors || []).map((c) => ({
      title: c.title,
      headings: (c.headings || []).slice(0, 8),
    }));
  } catch (err) {
    logger.warn('Self-heal SERP fetch failed; continuing with internal audit refresh', { articleId, err: err.message });
  }

  let upgraded = { ...oldGen, slug: originalSlug };

  if (config.mockMode || !config.llm.apiKey) {
    const extraLinksHtml = candidateInternalLinks.slice(0, 3)
      .map((l) => `<li><a href="${l.url}">${l.title}</a> — complementary 2026 implementation guide</li>`)
      .join('');
    upgraded.title = String(oldGen.title || row.keyword).replace(/\b202[345]\b/g, '2026');
    upgraded.meta_title = String(oldGen.meta_title || upgraded.title).replace(/\b202[345]\b/g, '2026').slice(0, 60);
    upgraded.content_html = `${oldGen.content_html || ''}
<h2>What Changed for ${buyerQuestion || row.keyword} in 2026?</h2>
<p>${'Modern buyers evaluating ' + (buyerQuestion || row.keyword) + ' in 2026 prioritize measurable ROI, transparent pricing tiers, verifiable technical documentation, and lifecycle support SLAs. '.repeat(8)}</p>
<h2>How Should Teams Compare ${row.keyword} Options and Total Cost?</h2>
<p>${'Before finalizing any vendor or architecture decision, audit data ownership, integration readiness, security compliance, and 12-month total cost of ownership across realistic operating volumes. '.repeat(8)}</p>
${extraLinksHtml ? `<h2>Related Guides on ${site.name}</h2><ul>${extraLinksHtml}</ul>` : ''}`;
    if (!Array.isArray(upgraded.faq) || upgraded.faq.length < 3) {
      upgraded.faq = [
        ...(Array.isArray(upgraded.faq) ? upgraded.faq : []),
        { question: `What changed for ${row.keyword} in 2026?`, answer: 'Pricing transparency, AI-assisted automation, and stricter compliance verification are now standard baseline requirements.' },
        { question: `How should teams evaluate ${row.keyword} ROI?`, answer: 'Track 90-day operational metrics, onboarding speed, and verified customer outcomes rather than headline pricing alone.' },
        { question: `What is the biggest mistake buyers make with ${row.keyword}?`, answer: 'Selecting purely on initial quote without auditing integration depth, SLAs, and post-deployment support.' },
      ].slice(0, 4);
    }
    upgraded._healSummary = '已按 2026 AI 概览标准扩充提问式 H2、独立答案块、补齐 FAQ 并织入站内关联内链';
  } else {
    const client = new OpenAI({ apiKey: config.llm.apiKey, baseURL: config.llm.baseUrl, timeout: 90_000 });
    const completion = await client.chat.completions.create({
      model: config.llm.model,
      temperature: 0.4,
      max_tokens: 6000,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: `You are a senior Self-Healing SEO & GEO/AIO editor for "${site.name}" (${site.domain}).
Upgrade this existing article to fix ALL diagnosed SEO deficiencies, win 2026 Google AI Overviews / ChatGPT / Perplexity citations, and outperform the Top-3 SERP competitors.

MANDATORY REQUIREMENTS:
1. Keep the EXACT same core topic intent and NEVER change the URL slug.
2. Refresh outdated years (e.g., 2024/2025 -> 2026) in title, meta_title, and body copy.
3. INFORMATION GAIN: If "first_party_facts" are provided, weave those exact verified metrics/benchmarks into the text and comparison <table> with clear attribution.
4. AI ANSWER-FIRST CHUNKING: Write at least 3 <h2> headings as real buyer questions (directly answering "target_buyer_question" if provided). Immediately under EVERY <h2>, start with a standalone 40–60 word direct-answer paragraph that explicitly names the subject (no ambiguous "it/this/above") so AI Overviews can quote it verbatim.
5. Expand content_html thoroughly to AT LEAST ${targetWordCount} words with high information density: at least 4 rich <h2> sections, concrete 2026 benchmarks, an HTML comparison <table>, and actionable buyer criteria. Do NOT summarize or shorten the existing article!
6. INTERNAL LINKS: If "available_internal_links" is non-empty, naturally embed 2 to 4 contextual <a href="EXACT_URL">descriptive anchor text</a> links inside body paragraphs using ONLY URLs from "available_internal_links".
7. Include 4 detailed FAQ items in "faq".
8. Return ONLY valid JSON with exact keys:
{ "title": "...", "meta_title": "...", "meta_description": "...", "summary_bullets": ["..."], "content_html": "<h2>...</h2>...", "faq": [{"question":"...","answer":"..."}], "heal_summary": "1-sentence Chinese summary of exact improvements made" }`,
        },
        {
          role: 'user',
          content: JSON.stringify({
            keyword: row.keyword,
            target_buyer_question: buyerQuestion || undefined,
            ai_cited_competitor_urls: citedCompetitorUrls.length ? citedCompetitorUrls : undefined,
            first_party_facts: firstPartyFactsText || undefined,
            diagnosed_issues_to_fix: before.issues,
            current_metrics: {
              word_count: before.word_count,
              h2_count: before.h2_count,
              internal_links: before.internal_links,
              has_faq: before.has_faq,
              health_score: before.health_score,
            },
            target_min_words: targetWordCount,
            existing_title: oldGen.title,
            existing_bullets: oldGen.summary_bullets || [],
            existing_html: String(oldGen.content_html || '').slice(0, 12000),
            available_internal_links: candidateInternalLinks,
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

    const parsedBody = String(parsed.content_html || parsed.html || parsed.body_html || parsed.content || '').trim();
    const parsedWords = countWordsInHtml(parsedBody);

    // Never allow a heal pass to accidentally SHRINK an article below its previous word count
    let finalHtml = parsedWords >= Math.max(before.word_count, 500) ? parsedBody : `${oldGen.content_html || ''}\n${parsedBody}`;

    // If still thin (< 950 words), run one focused supplementary deep-dive pass so the word-count defect is genuinely cured
    if (countWordsInHtml(finalHtml) < 950) {
      try {
        const expandResp = await client.chat.completions.create({
          model: config.llm.model,
          temperature: 0.45,
          max_tokens: 2200,
          messages: [
            {
              role: 'system',
              content: `Write 2 additional in-depth HTML sections (using question-form <h2>, a 50-word standalone Answer-First <p>, <table>, <ul>) totaling 450-600 words for "${buyerQuestion || row.keyword}" on "${site.name}" covering 2026 benchmarks, pricing/ROI comparison table, and common buyer pitfalls. Return raw HTML only (no markdown fences).`,
            },
            {
              role: 'user',
              content: `Article title: ${parsed.title || oldGen.title}. First-party facts: ${firstPartyFactsText || 'None'}. Competitor topics: ${JSON.stringify(competitors.slice(0, 2))}`,
            },
          ],
        });
        const extraHtml = (expandResp.choices?.[0]?.message?.content || '')
          .trim()
          .replace(/^```(?:html)?\s*/i, '')
          .replace(/\s*```$/i, '');
        if (countWordsInHtml(extraHtml) >= 120) {
          finalHtml = `${finalHtml}\n${extraHtml}`;
        }
      } catch (err) {
        logger.warn('Self-heal supplementary expansion failed', { articleId, err: err.message });
      }
    }

    upgraded = {
      ...oldGen,
      slug: originalSlug,
      title: String(parsed.title || oldGen.title || row.keyword).replace(/\b202[345]\b/g, '2026'),
      meta_title: String(parsed.meta_title || parsed.title || oldGen.meta_title || oldGen.title).replace(/\b202[345]\b/g, '2026').slice(0, 60),
      meta_description: String(parsed.meta_description || oldGen.meta_description || '').slice(0, 160),
      summary_bullets: Array.isArray(parsed.summary_bullets) && parsed.summary_bullets.length ? parsed.summary_bullets : oldGen.summary_bullets,
      content_html: finalHtml,
      faq: Array.isArray(parsed.faq) && parsed.faq.length >= 2 ? parsed.faq : oldGen.faq,
    };
    upgraded._healSummary = String(parsed.heal_summary || '补充一手信息增益、提问式H2/独立答案块与2026数据并翻新结构');
  }

  // Deterministic internal-link guardrail: if the page STILL has < 2 internal links, weave real same-site links now
  const postLlmLinks = countInternalLinksInHtml(upgraded.content_html, site.domain);
  if (postLlmLinks < 2 && candidateInternalLinks.length > 0) {
    const missingLinks = candidateInternalLinks
      .filter((l) => !(upgraded.content_html || '').includes(l.url))
      .slice(0, 3);
    if (missingLinks.length > 0) {
      const liHtml = missingLinks
        .map((l) => `<li><a href="${l.url}">${l.title}</a></li>`)
        .join('');
      upgraded.content_html = `${upgraded.content_html || ''}\n<h2>Related Guides &amp; Resources on ${site.name}</h2>\n<ul>${liHtml}</ul>`;
    }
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

  const rawHealSummary = upgraded._healSummary || '完成 SERP 竞品信息差对比与 2026 内容翻新，保留原 Slug 覆写发布';
  delete upgraded._healSummary;

  const updatedRow = store.updateState(row.id, 'published', {
    generated_json: JSON.stringify(upgraded),
    rendered_html: freshHtml,
    published_url: pubRes.publishedUrl || row.published_url,
    published_at: new Date().toISOString(),
  });

  const after = auditArticleHealth({ full: updatedRow, site });
  const deltaSummary = `${rawHealSummary}（健康分 ${before.health_score}→${after.health_score} · ${before.word_count}词→${after.word_count}词 · ${before.internal_links}内链→${after.internal_links}内链）`;

  const log = store.createHealLog({
    siteId: site.id,
    articleId: row.id,
    actionType: 'gsc_heal',
    targetUrl: pubRes.publishedUrl || row.published_url || '',
    summary: deltaSummary,
    status: 'done',
  });

  // Notify Global Fact Hub to schedule 7-day AI citation retest (non-blocking)
  const gfhRetest = await notifyGfhPublished({
    store,
    site,
    publishedUrl: pubRes.publishedUrl || row.published_url,
    slug: originalSlug,
    actionType: 'heal_existing',
    buyerQuestion: buyerQuestion || row.keyword,
    changedSummary: deltaSummary,
    retestDays: 7,
  }).catch(() => ({ ok: false }));

  await sendNotification({
    title: `🩹 [SEO 自愈翻新完成] ${site.id} · #${row.id} (${before.health_score}→${after.health_score}分)`,
    body: `文章「${upgraded.title}」已对照最新 Top3 竞品完成翻新并覆写发布（保留原 Slug）。\n变化：${before.word_count}词→${after.word_count}词 | ${before.internal_links}内链→${after.internal_links}内链\n改进摘要：${rawHealSummary}\n链接：${pubRes.publishedUrl || row.published_url}`,
  }).catch(() => {});

  return {
    article_id: row.id,
    url: pubRes.publishedUrl || row.published_url,
    summary: deltaSummary,
    before,
    after,
    gfh_retest: gfhRetest,
    log,
  };
}
