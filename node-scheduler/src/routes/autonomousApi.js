import express from 'express';
import { config, getSiteConfig } from '../config.js';
import { runFissionForArticle } from '../autonomous/fission.js';
import {
  runAutoSiloForArticle,
  diagnoseSitePagesForHealing,
  healSingleArticle,
} from '../autonomous/healer.js';
import { isGscConfigured, resolveGscServiceAccount, fetchGscPageMetrics } from '../autonomous/gsc.js';
import { runCommunityRadarForSite } from '../autonomous/radar.js';
import { mergeSitePolicy, getPlatformCredentialStatus } from '../autonomous/policy.js';
import { autoSyndicateArticle } from '../backlinks/syndicator.js';
import { pingBacklinkUrls } from '../backlinks/indexer.js';
import { getAvailableMediaProviders, generateAiVideo } from '../media/generator.js';
import {
  FACT_CATEGORIES,
  resolveGfhBridgeConfig,
  getSiteFirstPartyFacts,
  saveSiteFirstPartyFacts,
  getCachedGfhSnapshot,
  syncGfhContextForSite,
  fetchGfhRetests,
  extractSiteFactsFromWebsite,
} from '../autonomous/gfhBridge.js';

function extractVisualPromptFromScript(scriptText, fallbackTitle = '') {
  const visuals = [...String(scriptText || '').matchAll(/Visual:\s*([^\]]+)\]/gi)].map((m) => m[1].trim());
  if (visuals.length) {
    return `Cinematic vertical 9:16 tech/industry explainer video: ${visuals.slice(0, 3).join('; ')}. Clean modern motion graphics, crisp lighting, 4k.`.slice(0, 480);
  }
  return `Cinematic 9:16 vertical short video about ${fallbackTitle || 'industry insights'}, smooth camera motion, modern professional lighting, 4k.`.slice(0, 480);
}

export function createAutonomousRouter({ store, scrapeQueue = null, fissionQueue = null, healQueue = null }) {
  const router = express.Router();

  // Global Autonomous Monitoring KPIs & Switches
  router.get('/overview', (req, res) => {
    const kpis = store.getAutonomousOverview();
    const vidProviders = (getAvailableMediaProviders().video || []).filter((p) => p.configured && p.id !== 'mock');
    res.json({
      switches: {
        auto_syndicate: config.backlinks.autoSyndicateOnPublish,
        auto_fission: config.autonomous.autoFissionOnPublish,
        auto_silo: config.autonomous.autoSiloOnPublish,
        community_radar: config.autonomous.communityRadarEnabled,
        seo_heal: config.autonomous.seoHealEnabled,
        gsc_configured: isGscConfigured(store),
        video_provider_ready: vidProviders.length > 0 ? vidProviders[0].id : '',
      },
      kpis,
    });
  });

  // --- Phase 2: 1-to-N Social Fissions + Direct Guided Video Production ---
  router.get('/fissions', (req, res) => {
    const { site_id, platform } = req.query;
    const fissions = store.listSocialFissions({
      siteId: site_id ? String(site_id) : undefined,
      platform: platform ? String(platform) : undefined,
    });
    res.json({ count: fissions.length, fissions });
  });

  router.post('/fissions/generate', async (req, res) => {
    try {
      const { article_id } = req.body || {};
      const row = store.getArticleById(Number(article_id));
      if (!row || !row.generated_json) return res.status(404).json({ error: 'Article not found' });
      const site = getSiteConfig(row.site_id);
      const article = JSON.parse(row.generated_json);
      const created = await runFissionForArticle({
        store,
        site,
        articleId: row.id,
        article,
        publishedUrl: row.published_url || site.domain,
      });
      res.status(201).json({ count: created.length, fissions: created });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/fissions/:id/produce-video', async (req, res) => {
    try {
      const fission = store.getSocialFissionById(Number(req.params.id));
      if (!fission) return res.status(404).json({ error: 'Fission asset not found' });

      const extractedPrompt = extractVisualPromptFromScript(fission.content, fission.title);
      const vidProviders = (getAvailableMediaProviders().video || []).filter((p) => p.configured && p.id !== 'mock');
      const requestedProvider = req.body?.provider || (vidProviders.length ? vidProviders[0].id : '');

      if (!requestedProvider && !config.mockMode) {
        return res.json({
          needs_provider_config: true,
          extracted_prompt: extractedPrompt,
          message: '未配置视频生成 API Key（Replicate / Runway），已自动提取画面 Prompt 并引导至视频工作室',
        });
      }

      const providerToUse = requestedProvider || 'mock';
      const genRes = await generateAiVideo({
        provider: providerToUse,
        prompt: extractedPrompt,
        duration: 5,
        aspectRatio: '9:16',
      });

      const mediaRow = store.createMediaAsset({
        siteId: fission.site_id,
        mediaType: 'video',
        provider: genRes.provider,
        prompt: extractedPrompt,
        status: genRes.status,
        assetUrl: genRes.assetUrl,
        externalJobId: genRes.externalJobId,
      });

      const updatedFission = store.updateSocialFissionResult(fission.id, {
        status: genRes.assetUrl ? 'video_ready' : 'video_processing',
        publishedUrl: genRes.assetUrl || '',
      });

      res.status(201).json({
        needs_provider_config: false,
        extracted_prompt: extractedPrompt,
        provider: genRes.provider,
        video_url: genRes.assetUrl || '',
        media: mediaRow,
        fission: updatedFission,
      });
    } catch (err) {
      res.status(400).json({ error: err.response?.data?.detail || err.message });
    }
  });

  // --- Phase 3: High-Intent Community Radar ---
  router.get('/leads', (req, res) => {
    const { site_id } = req.query;
    const leads = store.listCommunityLeads({ siteId: site_id ? String(site_id) : undefined });
    res.json({ count: leads.length, leads });
  });

  router.post('/radar/scan', async (req, res) => {
    try {
      const { site_id, keyword, min_intent_score = 50 } = req.body || {};
      if (!site_id) return res.status(400).json({ error: 'site_id is required' });
      const site = getSiteConfig(site_id);
      const keywords = keyword ? String(keyword).split(',').map((s) => s.trim()).filter(Boolean) : [];
      const result = await runCommunityRadarForSite({
        store,
        site,
        keywords,
        minIntentScore: Number(min_intent_score) || 50,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.response?.data?.detail || err.message });
    }
  });

  router.patch('/leads/:id', (req, res) => {
    const { status } = req.body || {};
    if (!['new', 'replied', 'dismissed'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    const updated = store.updateCommunityLeadStatus(Number(req.params.id), status);
    res.json(updated);
  });

  // --- Phase 1: Auto-Silo + Diagnose-First Selective Self-Healing SEO ---
  router.get('/heal-logs', (req, res) => {
    const { site_id } = req.query;
    const logs = store.listHealLogs({ siteId: site_id ? String(site_id) : undefined });
    res.json({ count: logs.length, logs });
  });

  router.post('/heal/diagnose', async (req, res) => {
    try {
      const { site_id } = req.body || {};
      if (!site_id) return res.status(400).json({ error: 'site_id is required' });
      const site = getSiteConfig(site_id);
      const report = await diagnoseSitePagesForHealing({ store, site });
      res.json(report);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/heal/batch', async (req, res) => {
    try {
      const { site_id, article_ids = [] } = req.body || {};
      if (!site_id || !Array.isArray(article_ids) || !article_ids.length) {
        return res.status(400).json({ error: 'site_id and non-empty article_ids[] are required' });
      }
      const site = getSiteConfig(site_id);
      const results = [];
      for (const id of article_ids.slice(0, 5)) {
        try {
          const r = await healSingleArticle({ store, site, articleId: Number(id) });
          results.push({ article_id: Number(id), ok: true, summary: r.summary, url: r.url });
        } catch (err) {
          results.push({ article_id: Number(id), ok: false, error: err.message });
        }
      }
      res.json({
        processed: results.length,
        succeeded: results.filter((r) => r.ok).length,
        results,
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/silo/:articleId', async (req, res) => {
    try {
      const row = store.getArticleById(Number(req.params.articleId));
      if (!row || !row.generated_json) return res.status(404).json({ error: 'Article not found' });
      const site = getSiteConfig(row.site_id);
      const article = JSON.parse(row.generated_json);
      const result = await runAutoSiloForArticle({
        store,
        site,
        newArticleId: row.id,
        newArticle: article,
        publishedUrl: row.published_url || site.domain,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.response?.data?.detail || err.message });
    }
  });

  router.post('/heal/:articleId', async (req, res) => {
    try {
      const row = store.getArticleById(Number(req.params.articleId));
      if (!row) return res.status(404).json({ error: 'Article not found' });
      const site = getSiteConfig(row.site_id);
      const result = await healSingleArticle({ store, site, articleId: row.id });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.response?.data?.detail || err.message });
    }
  });

  // --- Per-Site Detailed Strategy & 5-Platform Channel Policy ---
  router.get('/policy/:siteId', (req, res) => {
    try {
      const site = getSiteConfig(req.params.siteId);
      const saved = store.getSitePolicy(site.id);
      res.json({
        site_id: site.id,
        policy: mergeSitePolicy(site, saved),
        credentials: getPlatformCredentialStatus({ store, siteId: site.id }),
      });
    } catch (err) {
      res.status(404).json({ error: err.message });
    }
  });

  router.put('/policy/:siteId', (req, res) => {
    try {
      const site = getSiteConfig(req.params.siteId);
      const incoming = req.body?.policy || req.body || {};
      const merged = mergeSitePolicy(site, incoming);
      store.upsertSitePolicy(site.id, merged);
      res.json({
        saved: true,
        site_id: site.id,
        policy: merged,
        credentials: getPlatformCredentialStatus({ store, siteId: site.id }),
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- Agency Global GSC Service Account Config & Live Test ---
  router.get('/gsc/config', (req, res) => {
    const sa = resolveGscServiceAccount(store);
    res.json({
      configured: sa.configured,
      client_email: sa.email,
    });
  });

  router.put('/gsc/config', (req, res) => {
    try {
      const { service_account_json, client_email, private_key } = req.body || {};
      let email = String(client_email || '').trim();
      let key = String(private_key || '').trim();

      if (service_account_json) {
        const parsed = typeof service_account_json === 'string'
          ? JSON.parse(service_account_json)
          : service_account_json;
        email = String(parsed.client_email || email).trim();
        key = String(parsed.private_key || key).trim();
      }

      if (!email || !key || !key.includes('PRIVATE KEY')) {
        return res.status(400).json({ error: '请粘贴有效的 Google Cloud Service Account JSON（需包含 client_email 和 private_key）' });
      }

      store.upsertSystemSetting('gsc_service_account', { client_email: email, private_key: key });
      res.json({ saved: true, configured: true, client_email: email });
    } catch (err) {
      res.status(400).json({ error: `JSON 解析失败: ${err.message}` });
    }
  });

  router.post('/gsc/test', async (req, res) => {
    try {
      const { site_id, gsc_property_url } = req.body || {};
      if (!site_id) return res.status(400).json({ error: 'site_id is required' });
      const site = getSiteConfig(site_id);
      if (gsc_property_url !== undefined) {
        const cur = store.getSiteCredentials(site.id);
        store.upsertSiteCredentials(site.id, { ...cur, gsc_property_url: String(gsc_property_url || '').trim() });
      }
      const result = await fetchGscPageMetrics(site.domain, { store, siteId: site.id });
      let totalClicks = 0;
      let totalImpressions = 0;
      for (const m of result.metrics.values()) {
        totalClicks += m.clicks;
        totalImpressions += m.impressions;
      }
      res.json({
        configured: result.configured,
        connected: Boolean(result.configured && !result.error && result.matched_property),
        service_email: result.service_email,
        matched_property: result.matched_property,
        pages_count: result.metrics.size,
        total_clicks_14d: totalClicks,
        total_impressions_14d: totalImpressions,
        error: result.error,
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- Per-Site Isolated Social & GSC Credentials ---
  router.get('/credentials/:siteId', (req, res) => {
    try {
      const site = getSiteConfig(req.params.siteId);
      const sc = store.getSiteCredentials(site.id);
      res.json({
        site_id: site.id,
        status: getPlatformCredentialStatus({ store, siteId: site.id }),
        public_fields: {
          gsc_property_url: sc.gsc_property_url || '',
          social_webhook_url: sc.social_webhook_url || '',
          aggregator_profile_key: sc.aggregator_profile_key || '',
          linkedin_author_urn: sc.linkedin_author_urn || '',
          x_api_key_set: Boolean(sc.x_api_key),
          x_access_token_set: Boolean(sc.x_access_token),
          linkedin_access_token_set: Boolean(sc.linkedin_access_token),
          youtube_client_id: sc.youtube_client_id || '',
          youtube_refresh_token_set: Boolean(sc.youtube_refresh_token),
          tiktok_access_token_set: Boolean(sc.tiktok_access_token),
          reddit_client_id: sc.reddit_client_id || '',
          reddit_refresh_token_set: Boolean(sc.reddit_refresh_token),
        },
      });
    } catch (err) {
      res.status(404).json({ error: err.message });
    }
  });

  router.put('/credentials/:siteId', (req, res) => {
    try {
      const site = getSiteConfig(req.params.siteId);
      const existing = store.getSiteCredentials(site.id);
      const body = req.body || {};

      // Non-secret fields overwrite directly; secret token fields only overwrite when non-empty (or explicitly cleared with "__CLEAR__")
      const next = { ...existing };
      const plainKeys = [
        'gsc_property_url',
        'social_webhook_url',
        'aggregator_profile_key',
        'linkedin_author_urn',
        'youtube_client_id',
        'reddit_client_id',
      ];
      for (const k of plainKeys) {
        if (body[k] !== undefined) next[k] = String(body[k]).trim();
      }

      const secretKeys = [
        'x_api_key',
        'x_api_secret',
        'x_access_token',
        'x_access_secret',
        'linkedin_access_token',
        'youtube_client_secret',
        'youtube_refresh_token',
        'tiktok_access_token',
        'reddit_client_secret',
        'reddit_refresh_token',
      ];
      for (const k of secretKeys) {
        if (body[k] === '__CLEAR__') {
          delete next[k];
        } else if (typeof body[k] === 'string' && body[k].trim() !== '') {
          next[k] = body[k].trim();
        }
      }

      store.upsertSiteCredentials(site.id, next);
      res.json({
        saved: true,
        site_id: site.id,
        status: getPlatformCredentialStatus({ store, siteId: site.id }),
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- Cross-Module Chain #1: Community Lead -> Enqueue Targeted Answer Article ---
  router.post('/leads/:id/to-article', async (req, res) => {
    try {
      if (!scrapeQueue) return res.status(503).json({ error: 'scrapeQueue is not available' });
      const lead = store.getCommunityLeadById(Number(req.params.id));
      if (!lead) return res.status(404).json({ error: 'Community lead not found' });

      const site = getSiteConfig(lead.site_id);
      const cleanTopic = String(req.body?.keyword || lead.title || '')
        .replace(/^(ask hn:|show hn:|question:|help:)\s*/i, '')
        .replace(/[^\w\s-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 90);

      if (cleanTopic.length < 3) {
        return res.status(400).json({ error: '无法从原帖标题提取有效关键词' });
      }

      const { created, article } = store.upsertKeyword({
        siteId: lead.site_id,
        keyword: cleanTopic,
        intent: 'commercial',
        publishStatus: site.publish?.default_status || 'publish',
      });

      if (created) {
        await scrapeQueue.add(
          'scrape-keyword',
          { articleId: article.id, immediatePublish: Boolean(req.body?.immediate_publish) },
          { jobId: `scrape-${article.id}` }
        );
      }

      const updatedLead = store.linkLeadToArticle(lead.id, article.id);
      res.status(202).json({
        created,
        article_id: article.id,
        keyword: article.keyword,
        lead: updatedLead,
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- Cross-Module Chain #4: External WordPress Manual Publish Event Hook ---
  router.post('/wp-published', async (req, res) => {
    try {
      const { site_id, title, url, slug = '', excerpt = '', content_html = '', tags = [] } = req.body || {};
      if (!site_id || !title || !url) {
        return res.status(400).json({ error: 'site_id, title, and url are required' });
      }
      const site = getSiteConfig(site_id);
      const policy = mergeSitePolicy(site, store.getSitePolicy(site.id));

      // Upsert into local SQLite ledger as a published article so Auto-Silo / Fission / Lifecycle track it!
      const { article } = store.upsertKeyword({
        siteId: site.id,
        keyword: String(title).trim().slice(0, 120),
        intent: 'informational',
        publishStatus: 'publish',
      });
      const syntheticGen = {
        title: String(title).trim(),
        slug: slug || String(title).toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        focus_keyword: String(title).trim(),
        meta_title: String(title).trim().slice(0, 60),
        meta_description: String(excerpt || title).slice(0, 160),
        summary_bullets: excerpt ? [String(excerpt).slice(0, 220)] : [String(title)],
        content_html: content_html || `<p>${excerpt || title}</p>`,
        tags: Array.isArray(tags) ? tags : [],
        faq: [],
      };
      store.updateState(article.id, 'published', {
        generated_json: JSON.stringify(syntheticGen),
        published_url: url,
        published_at: new Date().toISOString(),
        indexed_status: 'wp_manual',
      });

      let backlinks = 0;
      if (config.backlinks.autoSyndicateOnPublish && policy.auto_syndicate) {
        const syn = await autoSyndicateArticle({
          store,
          site,
          articleId: article.id,
          title: syntheticGen.title,
          summary: syntheticGen.meta_description,
          targetUrl: url,
          anchorText: syntheticGen.title,
          tags: syntheticGen.tags,
          pingFn: pingBacklinkUrls,
        }).catch(() => ({ succeeded: 0 }));
        backlinks = syn.succeeded || 0;
      }

      if (config.autonomous.autoFissionOnPublish && policy.auto_fission && fissionQueue) {
        await fissionQueue.add('wp-manual-fission', { articleId: article.id }, { jobId: `wp-fission-${article.id}-${Date.now()}` }).catch(() => {});
      }
      if (config.autonomous.autoSiloOnPublish && policy.auto_silo && healQueue) {
        await healQueue.add('wp-manual-silo', { action: 'auto_silo', articleId: article.id }, { jobId: `wp-silo-${article.id}-${Date.now()}` }).catch(() => {});
      }

      res.status(202).json({
        accepted: true,
        article_id: article.id,
        auto_backlinks: backlinks,
        queued_fission: Boolean(policy.auto_fission && fissionQueue),
        queued_silo: Boolean(policy.auto_silo && healQueue),
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- Global Fact Hub (globalfacthub.com) Bidirectional Bridge & First-Party Facts ---
  router.get('/gfh/status/:siteId', (req, res) => {
    try {
      const site = getSiteConfig(req.params.siteId);
      const bridge = resolveGfhBridgeConfig({ store, site });
      const facts = getSiteFirstPartyFacts({ store, siteId: site.id });
      const snapshot = getCachedGfhSnapshot({ store, siteId: site.id });
      res.json({
        site_id: site.id,
        domain: bridge.domain,
        bridge_url: bridge.baseUrl,
        configured: bridge.configured,
        token_source: bridge.tokenSource,
        fact_categories: FACT_CATEGORIES,
        first_party_facts: facts,
        citation_gaps: snapshot.citation_gaps || [],
        last_synced_at: snapshot.last_synced_at || null,
        stats: snapshot.stats || null,
      });
    } catch (err) {
      res.status(404).json({ error: err.message });
    }
  });

  router.post('/facts/extract/:siteId', async (req, res) => {
    try {
      const site = getSiteConfig(req.params.siteId);
      const result = await extractSiteFactsFromWebsite({ store, site });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/gfh/sync/:siteId', async (req, res) => {
    try {
      const site = getSiteConfig(req.params.siteId);
      const days = Number(req.body?.days || 30);
      const limit = Number(req.body?.limit || 20);
      const result = await syncGfhContextForSite({ store, site, days, limit });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.response?.data?.detail || err.message });
    }
  });

  router.put('/gfh/facts/:siteId', (req, res) => {
    try {
      const site = getSiteConfig(req.params.siteId);
      const body = req.body || {};

      // Save optional per-site GFH bridge URL/token into site_credentials
      if (body.gfh_bridge_url !== undefined || body.gfh_bridge_token !== undefined) {
        const sc = store.getSiteCredentials(site.id);
        const nextCreds = { ...sc };
        if (body.gfh_bridge_url !== undefined) {
          nextCreds.gfh_bridge_url = String(body.gfh_bridge_url || '').trim();
        }
        if (typeof body.gfh_bridge_token === 'string' && body.gfh_bridge_token.trim() !== '') {
          nextCreds.gfh_bridge_token = body.gfh_bridge_token.trim();
        } else if (body.gfh_bridge_token === '__CLEAR__') {
          delete nextCreds.gfh_bridge_token;
        }
        store.upsertSiteCredentials(site.id, nextCreds);
      }

      const patch = {};
      if (body.structured_facts && typeof body.structured_facts === 'object') {
        patch.structured_facts = body.structured_facts;
      }
      if (body.manual_facts !== undefined) {
        patch.manual_facts = typeof body.manual_facts === 'string'
          ? body.manual_facts.split('\n').map((s) => s.trim()).filter(Boolean)
          : Array.isArray(body.manual_facts) ? body.manual_facts : [];
      }

      const saved = saveSiteFirstPartyFacts({ store, siteId: site.id, patch });
      const bridge = resolveGfhBridgeConfig({ store, site });
      res.json({
        saved: true,
        site_id: site.id,
        configured: bridge.configured,
        token_source: bridge.tokenSource,
        first_party_facts: saved,
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/gfh/dispatch-gap', async (req, res) => {
    try {
      const {
        site_id,
        action = 'create_article',
        buyer_question = '',
        target_url = '',
        cited_competitor_urls = [],
        immediate_publish = false,
      } = req.body || {};
      if (!site_id || !buyer_question) {
        return res.status(400).json({ error: 'site_id and buyer_question are required' });
      }
      const site = getSiteConfig(site_id);

      // If heal_existing, locate matching published article by URL or slug and run targeted 2026 AI Overview heal
      if (action === 'heal_existing' && target_url) {
        const normTarget = String(target_url).replace(/\/+$/, '').toLowerCase();
        const targetSlug = normTarget.split('/').pop() || '';
        const published = store.listArticles({ siteId: site.id, state: 'published', limit: 200 });
        const matched = published.find((a) => {
          const u = String(a.published_url || '').replace(/\/+$/, '').toLowerCase();
          return u === normTarget || (targetSlug && u.endsWith(`/${targetSlug}`));
        });

        if (matched) {
          const healRes = await healSingleArticle({
            store,
            site,
            articleId: matched.id,
            buyerQuestion: buyer_question,
            citedCompetitorUrls: Array.isArray(cited_competitor_urls) ? cited_competitor_urls : [],
          });
          return res.json({
            dispatched: 'heal_existing',
            article_id: matched.id,
            summary: healRes.summary,
            url: healRes.url,
            gfh_retest: healRes.gfh_retest,
          });
        }
      }

      // Otherwise enqueue targeted buyer_question article into scrapeQueue
      if (!scrapeQueue) return res.status(503).json({ error: 'scrapeQueue is not available' });
      const cleanKw = String(buyer_question).trim().slice(0, 120);
      const { created, article } = store.upsertKeyword({
        siteId: site.id,
        keyword: cleanKw,
        intent: 'commercial',
        publishStatus: site.publish?.default_status || 'publish',
      });
      if (created) {
        await scrapeQueue.add(
          'scrape-keyword',
          { articleId: article.id, immediatePublish: Boolean(immediate_publish) },
          { jobId: `scrape-${article.id}` }
        );
      }
      res.status(202).json({
        dispatched: 'create_article',
        created,
        article_id: article.id,
        keyword: article.keyword,
      });
    } catch (err) {
      res.status(400).json({ error: err.response?.data?.detail || err.message });
    }
  });

  router.get('/gfh/retests/:siteId', async (req, res) => {
    try {
      const site = getSiteConfig(req.params.siteId);
      const status = String(req.query.status || 'scheduled');
      const limit = Number(req.query.limit || 50);
      const result = await fetchGfhRetests({ store, site, status, limit });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.response?.data?.detail || err.message });
    }
  });

  return router;
}
