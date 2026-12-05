import axios from 'axios';
import OpenAI from 'openai';
import { config } from '../config.js';
import { logger } from '../logger.js';

export const FACT_CATEGORIES = [
  { key: 'brand_entity', label: '🏢 品牌与实体身份', hint: '品牌全称、定位、所在地、服务对象与官方域名' },
  { key: 'specs_products', label: '⚙️ 产品/服务与核心参数', hint: '核心产品线、技术规格、支持平台/语言、材质标准' },
  { key: 'pricing_delivery', label: '💰 价格区间、交期与 SLA', hint: '套餐价/FOB 区间、免费试用、起订量、交付周期与质保' },
  { key: 'proof_authority', label: '🏆 资质认证、数据与背书', hint: 'ISO/CE/SOC2 认证、实测数据、客户规模、行业基准' },
  { key: 'differentiators', label: '✨ 核心差异化与独特优势', hint: '独家技术/方法论、相比竞品的明确差异点' },
  { key: 'qa_evidence', label: '💬 高频买家问答与标准口径', hint: '常见采购/使用疑问的官方权威回答' },
];

export function emptyStructuredFacts() {
  return {
    brand_entity: [],
    specs_products: [],
    pricing_delivery: [],
    proof_authority: [],
    differentiators: [],
    qa_evidence: [],
  };
}

export function normalizeStructuredFacts(input = {}) {
  const out = emptyStructuredFacts();
  for (const cat of FACT_CATEGORIES) {
    const raw = input?.[cat.key];
    if (Array.isArray(raw)) {
      out[cat.key] = raw.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 12);
    } else if (typeof raw === 'string') {
      out[cat.key] = raw
        .split('\n')
        .map((s) => s.replace(/^[-•*]\s*/, '').trim())
        .filter(Boolean)
        .slice(0, 12);
    }
  }
  return out;
}

function extractCleanDomain(siteDomain = '') {
  return String(siteDomain || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\/.*$/, '')
    .toLowerCase();
}

/**
 * Resolve GFH Bridge URL & Bearer token for a given site.
 * Zero-friction: for globalfacthub.com it automatically reuses site.publish.bearer_token (SEO_INGEST_TOKEN).
 * For client sites tracked in GFH, users can optionally set per-site gfh_bridge_token or global GFH_BRIDGE_TOKEN.
 */
export function resolveGfhBridgeConfig({ store = null, site = null } = {}) {
  const siteId = site?.id || '';
  const sc = store && siteId ? store.getSiteCredentials(siteId) : {};
  const baseUrl = String(
    sc.gfh_bridge_url || config.autonomous.gfhBridgeBaseUrl || 'https://app.globalfacthub.com'
  )
    .trim()
    .replace(/\/+$/, '');

  const webhookUrl = String(site?.publish?.webhook_url || '').toLowerCase();
  const domainLower = String(site?.domain || '').toLowerCase();
  const isGfhSite = webhookUrl.includes('globalfacthub.com') || domainLower.includes('globalfacthub.com');
  const sitePublishToken = isGfhSite
    ? String(site?.publish?.bearer_token || site?.publish?.webhook_secret || '').trim()
    : '';
  const envFallback = String(
    config.autonomous.gfhBridgeToken || process.env.SAAS_GLOBALFACTHUB_TOKEN || ''
  ).trim();

  const token = String(
    sc.gfh_bridge_token || sitePublishToken || envFallback
  ).trim();

  return {
    baseUrl,
    token,
    domain: extractCleanDomain(site?.domain || ''),
    configured: Boolean(baseUrl && token),
    tokenSource: sc.gfh_bridge_token
      ? 'site_credentials'
      : sitePublishToken
        ? 'site_publish_bearer_token'
        : envFallback
          ? 'env'
          : 'none',
  };
}

export function getSiteFirstPartyFacts({ store, siteId }) {
  if (!store || !siteId) {
    return {
      structured_facts: emptyStructuredFacts(),
      manual_facts: [],
      brand_facts: [],
      ai_citation_index: null,
      extracted_pages: [],
      updated_at: null,
    };
  }
  const saved = store.getSystemSetting(`site_facts:${siteId}`) || {};
  return {
    structured_facts: normalizeStructuredFacts(saved.structured_facts || {}),
    manual_facts: Array.isArray(saved.manual_facts) ? saved.manual_facts : [],
    brand_facts: Array.isArray(saved.brand_facts) ? saved.brand_facts : [],
    ai_citation_index: saved.ai_citation_index || null,
    extracted_pages: Array.isArray(saved.extracted_pages) ? saved.extracted_pages : [],
    updated_at: saved.updated_at || null,
  };
}

export function saveSiteFirstPartyFacts({ store, siteId, patch = {} }) {
  const cur = getSiteFirstPartyFacts({ store, siteId });
  const next = {
    ...cur,
    ...patch,
    structured_facts: patch.structured_facts
      ? normalizeStructuredFacts(patch.structured_facts)
      : cur.structured_facts,
    updated_at: new Date().toISOString(),
  };
  store.upsertSystemSetting(`site_facts:${siteId}`, next);
  return next;
}

export function getCachedGfhSnapshot({ store, siteId }) {
  if (!store || !siteId) return { citation_gaps: [], last_synced_at: null, stats: null };
  return store.getSystemSetting(`gfh_snapshot:${siteId}`) || {
    citation_gaps: [],
    last_synced_at: null,
    stats: null,
  };
}

/**
 * Format first-party facts (6 structured categories + legacy manual + GFH synced + AI Citation Index)
 * into a concise prompt block strictly scoped to ONE site.
 */
export function formatFirstPartyFactsForPrompt(factsObj = {}) {
  const lines = [];

  const sf = normalizeStructuredFacts(factsObj.structured_facts || {});
  for (const cat of FACT_CATEGORIES) {
    const items = sf[cat.key] || [];
    for (const item of items.slice(0, 6)) {
      lines.push(`- [${cat.key}] ${item}`);
    }
  }

  const manual = Array.isArray(factsObj.manual_facts) ? factsObj.manual_facts : [];
  for (const item of manual.slice(0, 8)) {
    const text = String(item || '').trim();
    if (text) lines.push(`- [First-Party Fact] ${text}`);
  }

  const brandFacts = Array.isArray(factsObj.brand_facts) ? factsObj.brand_facts : [];
  for (const bf of brandFacts.slice(0, 10)) {
    if (!bf || !bf.key || !bf.value) continue;
    const src = bf.source_url ? ` (Source: ${bf.source_url})` : '';
    lines.push(`- [${bf.category || 'brand'}] ${bf.key}: ${bf.value}${src}`);
  }

  const idx = factsObj.ai_citation_index;
  if (idx && idx.leaderboard_summary) {
    const s = idx.leaderboard_summary;
    const refUrl = idx.report_url || 'https://globalfacthub.com/benchmarks/ai-citation-index';
    lines.push(
      `- [Original Research: ${idx.report_title || 'AI Citation & Readiness Index'}] Audited ${s.domains_audited ?? 'N/A'} live domains: llms.txt adoption ${s.llms_txt_adoption_pct ?? 'N/A'}%, open AI crawlers ${s.open_ai_crawlers_pct ?? 'N/A'}%, JSON-LD adoption ${s.jsonld_adoption_pct ?? 'N/A'}%, average AI readiness score ${s.avg_readiness_score ?? 'N/A'}/100. (Cite: ${refUrl})`
    );
    const samples = Array.isArray(idx.sample_verified_domains) ? idx.sample_verified_domains.slice(0, 4) : [];
    for (const d of samples) {
      lines.push(
        `  * Verified domain benchmark: ${d.domain} (${d.category || 'Web'}) scored ${d.ai_readiness_score}/100, llms.txt=${d.has_llms_txt ? 'Yes' : 'No'}, AI crawlers=${d.robots_ai_allowed || 'checked'} (${d.verify_audit_url || refUrl})`
      );
    }
  }

  return lines.join('\n');
}

function htmlToCleanText(html = '', maxChars = 3500) {
  return String(html || '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

/**
 * Automatically crawl a site's own live pages (homepage, /llms.txt, /about, /pricing, /products, /faq, /contact)
 * and extract verifiable, 6-category AI-Search First-Party Facts strictly isolated to that site.
 */
export async function extractSiteFactsFromWebsite({ store, site }) {
  const baseDomain = String(site?.domain || '').trim().replace(/\/+$/, '');
  if (!baseDomain || !/^https?:\/\//i.test(baseDomain)) {
    throw new Error(`站点 "${site?.id}" 缺少有效的 http/https 域名`);
  }

  const candidatePaths = ['', '/llms.txt', '/about', '/about-us', '/pricing', '/products', '/services', '/faq', '/contact'];
  const fetchedPages = [];

  if (!config.mockMode) {
    const results = await Promise.allSettled(
      candidatePaths.map(async (p) => {
        const url = `${baseDomain}${p}`;
        const resp = await axios.get(url, {
          timeout: 7_000,
          maxRedirects: 3,
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SEOAutoFactBot/1.0)' },
          validateStatus: (s) => s >= 200 && s < 300,
        });
        const body = typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data || '');
        const clean = p === '/llms.txt' ? body.slice(0, 4000) : htmlToCleanText(body, 2800);
        if (clean.length < 80) return null;
        return { url, path: p || '/', text: clean };
      })
    );
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) fetchedPages.push(r.value);
    }
  }

  let extracted = emptyStructuredFacts();

  if (config.mockMode || !config.llm.apiKey) {
    extracted = {
      brand_entity: [
        `${site.name || site.id} (${baseDomain}) operates in the ${site.style_profile || 'web'} category.`,
      ],
      specs_products: [
        `Core focus topics: ${(site.auto_discovery?.seed_keywords || [site.name || site.id]).slice(0, 3).join(', ')}.`,
      ],
      pricing_delivery: [
        'Pricing and delivery timelines depend on scope; buyers can request transparent quotes directly on the official website.',
      ],
      proof_authority: [
        `Official verified domain: ${baseDomain} with structured FAQ and technical documentation.`,
      ],
      differentiators: [
        site.brand_voice || 'Data-driven, transparent technical specifications and practical buyer guidance.',
      ],
      qa_evidence: [
        `Official support and inquiry portal available at ${baseDomain}.`,
      ],
    };
  } else {
    if (!fetchedPages.length) {
      throw new Error(`未能抓取到 ${baseDomain} 的公开页面内容，请确认站点可公网访问`);
    }
    const client = new OpenAI({ apiKey: config.llm.apiKey, baseURL: config.llm.baseUrl, timeout: 45_000 });
    const completion = await client.chat.completions.create({
      model: config.llm.model,
      temperature: 0.2,
      max_tokens: 2400,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: `You are a 2026 AI Search (Google AI Overviews / GEO / AIO) Entity & First-Party Fact Extractor.
Read the crawled live pages of "${site.name}" (${baseDomain}) and extract ONLY verifiable, concrete first-party facts explicitly present on this website.
STRICT RULE: NEVER fabricate numbers, certifications, or prices not found in the crawled pages. If a category has no explicit facts on the site, return an empty array [] for that category.
Write each fact as a crisp, standalone 1-sentence statement (in the site's primary language: ${site.language || 'en'}) that an AI search engine can quote verbatim.
Return ONLY valid JSON with these exact 6 keys (2–5 concise items per populated category):
{
  "brand_entity": ["Brand name, positioning, HQ/location, target audience, official URL"],
  "specs_products": ["Specific products, services, technical specs, supported platforms/languages"],
  "pricing_delivery": ["Exact plans/pricing tiers, MOQ, free trial, lead time, SLA/warranty"],
  "proof_authority": ["Certifications (ISO/CE/SOC2), audited metrics, user counts, verifiable case studies"],
  "differentiators": ["Unique methodology, proprietary capabilities, concrete advantages over alternatives"],
  "qa_evidence": ["Common buyer questions and the site's exact official policy/answer"]
}`,
        },
        {
          role: 'user',
          content: JSON.stringify({
            site_id: site.id,
            site_name: site.name,
            domain: baseDomain,
            crawled_pages: fetchedPages.slice(0, 6),
          }),
        },
      ],
    });

    const raw = (completion.choices?.[0]?.message?.content || '')
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '');
    extracted = normalizeStructuredFacts(JSON.parse(raw));
  }

  const saved = saveSiteFirstPartyFacts({
    store,
    siteId: site.id,
    patch: {
      structured_facts: extracted,
      extracted_pages: fetchedPages.map((p) => p.url),
    },
  });

  const totalFacts = FACT_CATEGORIES.reduce((sum, c) => sum + (saved.structured_facts[c.key]?.length || 0), 0);
  logger.info('Auto-extracted categorized first-party facts for site', {
    siteId: site.id,
    pagesCrawled: fetchedPages.length,
    totalFacts,
  });

  return {
    extracted: true,
    site_id: site.id,
    domain: baseDomain,
    pages_crawled: fetchedPages.map((p) => p.url),
    total_facts: totalFacts,
    first_party_facts: saved,
  };
}

/**
 * Sync full GFH context (citation_gaps + first_party_facts + preferred_directories + published_guides)
 * into seo-auto's SQLite store.
 */
export async function syncGfhContextForSite({ store, site, days = 30, limit = 20 }) {
  const bridge = resolveGfhBridgeConfig({ store, site });
  if (!bridge.configured) {
    throw new Error('未配置 GFH 桥接 Token（globalfacthub 自动复用 webhook_secret，其余站点请在下方填入 GFH Token）');
  }

  const resp = await axios.get(`${bridge.baseUrl}/api/v1/internal/seo-bridge/context`, {
    params: { domain: bridge.domain, days, limit },
    headers: { Authorization: `Bearer ${bridge.token}` },
    timeout: 25_000,
  });

  const data = resp.data || {};
  const citationGaps = Array.isArray(data.citation_gaps) ? data.citation_gaps : [];
  const fpf = data.first_party_facts || {};
  const preferredDirs = Array.isArray(data.preferred_directories) ? data.preferred_directories : [];
  const publishedGuides = Array.isArray(data.published_guides) ? data.published_guides : [];

  // 1. Merge GFH first-party facts while preserving any user-entered manual_facts
  const savedFacts = saveSiteFirstPartyFacts({
    store,
    siteId: site.id,
    patch: {
      brand_facts: Array.isArray(fpf.brand_facts) ? fpf.brand_facts : [],
      ai_citation_index: fpf.ai_citation_index || null,
    },
  });

  // 2. Sync published_guides into existing_links for TF-IDF Auto-Silo
  const guideUrls = publishedGuides.map((g) => g.url).filter(Boolean);
  const guidesAdded = guideUrls.length ? store.saveExistingLinks(site.id, guideUrls) : 0;

  // 3. Import AI-cited preferred directories without live backlinks into Tab 4 backlink_prospects
  const newDirs = preferredDirs
    .filter((d) => d && d.already_has_live_backlink === false && (d.sample_url || d.domain))
    .map((d) => ({
      source_url: d.sample_url || `https://${d.domain}`,
      source_domain: d.domain || '',
      discovery_type: 'gfh_ai_cited',
      cms_fingerprint: 'directory',
      contact_email: '',
      page_title: `[AI 高被引信源] ${d.domain} (${d.citations || 1}次引用 · ${(d.engines || []).join('/')})`,
      page_excerpt: `Global Fact Hub 监测到 AI 引擎（${(d.engines || []).join(', ')}）高频引用该域名，当前我方尚无存活外链，建议优先入驻或建联。`,
      relevance_score: Math.min(99, 75 + Number(d.citations || 0)),
    }));
  const dirsImported = newDirs.length ? store.upsertBacklinkProspects(site.id, newDirs) : 0;

  // 4. Persist snapshot for instant UI rendering
  const snapshot = {
    domain: data.domain || bridge.domain,
    project_id: data.project_id || null,
    generated_at: data.generated_at || new Date().toISOString(),
    last_synced_at: new Date().toISOString(),
    citation_gaps: citationGaps,
    stats: {
      gaps_total: citationGaps.length,
      gaps_heal: citationGaps.filter((g) => g.action === 'heal_existing').length,
      gaps_create: citationGaps.filter((g) => g.action === 'create_article').length,
      brand_facts_count: savedFacts.brand_facts.length,
      has_citation_index: Boolean(savedFacts.ai_citation_index),
      guides_total: publishedGuides.length,
      guides_added: guidesAdded,
      dirs_total: preferredDirs.length,
      dirs_imported: dirsImported,
    },
  };
  store.upsertSystemSetting(`gfh_snapshot:${site.id}`, snapshot);

  return {
    synced: true,
    ...snapshot,
    first_party_facts: savedFacts,
  };
}

/**
 * Notify Global Fact Hub when an article is published or self-healed to schedule a 7-day AI citation retest.
 */
export async function notifyGfhPublished({
  store,
  site,
  publishedUrl,
  slug = '',
  actionType = 'create_article',
  buyerQuestion = '',
  changedSummary = '',
  retestDays = 7,
}) {
  if (!publishedUrl) return { skipped: true, reason: 'missing_url' };
  const bridge = resolveGfhBridgeConfig({ store, site });
  if (!bridge.configured) return { skipped: true, reason: 'bridge_not_configured' };

  try {
    const resp = await axios.post(
      `${bridge.baseUrl}/api/v1/internal/seo-bridge/published`,
      {
        site_id: site.id,
        domain: bridge.domain,
        published_url: publishedUrl,
        slug: slug || publishedUrl.replace(/\/+$/, '').split('/').pop() || '',
        action_type: actionType,
        buyer_question: buyerQuestion || '',
        changed_summary: changedSummary || '',
        retest_days: Number(retestDays) || 7,
      },
      {
        headers: {
          Authorization: `Bearer ${bridge.token}`,
          'Content-Type': 'application/json',
        },
        timeout: 15_000,
      }
    );
    logger.info('GFH 7-day AI citation retest scheduled', {
      siteId: site.id,
      publishedUrl,
      actionType,
      retestDueAt: resp.data?.retest_due_at,
    });
    return { ok: true, ...(resp.data || {}) };
  } catch (err) {
    logger.warn('GFH publish callback failed (non-blocking)', {
      siteId: site.id,
      publishedUrl,
      err: err.response?.data?.detail || err.message,
    });
    return { ok: false, error: err.response?.data?.detail || err.message };
  }
}

/**
 * Query scheduled/completed 7-day AI citation retest queue from Global Fact Hub.
 */
export async function fetchGfhRetests({ store, site, status = 'scheduled', limit = 50 }) {
  const bridge = resolveGfhBridgeConfig({ store, site });
  if (!bridge.configured) {
    return { configured: false, retests: [], error: null };
  }
  const resp = await axios.get(`${bridge.baseUrl}/api/v1/internal/seo-bridge/retests`, {
    params: { domain: bridge.domain, status, limit },
    headers: { Authorization: `Bearer ${bridge.token}` },
    timeout: 15_000,
  });
  const payload = resp.data || {};
  const list = Array.isArray(payload) ? payload : (payload.retests || payload.items || payload.events || []);
  return {
    configured: true,
    domain: bridge.domain,
    count: list.length,
    retests: list,
  };
}
