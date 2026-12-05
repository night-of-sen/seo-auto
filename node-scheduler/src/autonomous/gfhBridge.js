import axios from 'axios';
import { config } from '../config.js';
import { logger } from '../logger.js';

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
 * Zero-friction: for globalfacthub.com it automatically reuses site.publish.webhook_secret (SEO_INGEST_TOKEN).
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
    return { manual_facts: [], brand_facts: [], ai_citation_index: null, updated_at: null };
  }
  const saved = store.getSystemSetting(`site_facts:${siteId}`) || {};
  return {
    manual_facts: Array.isArray(saved.manual_facts) ? saved.manual_facts : [],
    brand_facts: Array.isArray(saved.brand_facts) ? saved.brand_facts : [],
    ai_citation_index: saved.ai_citation_index || null,
    updated_at: saved.updated_at || null,
  };
}

export function saveSiteFirstPartyFacts({ store, siteId, patch = {} }) {
  const cur = getSiteFirstPartyFacts({ store, siteId });
  const next = {
    ...cur,
    ...patch,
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
 * Format first-party facts (manual + GFH synced + AI Citation Index) into a concise prompt block
 * so every generated or healed article contains verifiable Information Gain.
 */
export function formatFirstPartyFactsForPrompt(factsObj = {}) {
  const lines = [];

  const manual = Array.isArray(factsObj.manual_facts) ? factsObj.manual_facts : [];
  for (const item of manual.slice(0, 12)) {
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
