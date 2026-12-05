import express from 'express';
import axios from 'axios';
import { parse } from 'csv-parse/sync';
import { config, getSiteConfig, loadTargets } from '../config.js';
import { runAutoDiscoveryForSite, runDailyReport } from '../scheduler/cron.js';
import { buildSiteProfileFromSnapshot } from '../ai/siteAnalyzer.js';
import {
  getAvailableMediaProviders,
  generateAiImage,
  generateAiVideo,
} from '../media/generator.js';
import { createBacklinksRouter } from './backlinksApi.js';
import { createAutonomousRouter } from './autonomousApi.js';
import { getSiteFirstPartyFacts, extractSiteFactsFromWebsite } from '../autonomous/gfhBridge.js';

export function createApiRouter({ store, scrapeQueue, publishQueue, fissionQueue = null, healQueue = null }) {
  const router = express.Router();

  // Accept either Bearer token (CLI/API) or Basic Auth (Web Dashboard UI)
  router.use((req, res, next) => {
    const auth = req.headers.authorization || '';
    if (auth.startsWith('Bearer ')) {
      const token = auth.slice(7).trim();
      if (token && token === config.apiBearerToken) return next();
    } else if (auth.startsWith('Basic ')) {
      const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf-8');
      const [user, ...passParts] = decoded.split(':');
      if (user === config.adminUser && passParts.join(':') === config.adminPassword) {
        return next();
      }
    }
    return res.status(401).json({ error: 'Unauthorized: invalid credentials' });
  });

  router.get('/sites', (req, res) => {
    const targets = loadTargets();
    const dynamicMap = store.listDynamicSites();
    const sanitized = Object.entries(targets.sites || {}).map(([id, s]) => ({
      id,
      name: s.name,
      domain: s.domain,
      type: s.type,
      language: s.language || 'en',
      style_profile: s.style_profile,
      brand_voice: s.brand_voice || '',
      seed_keywords: s.auto_discovery?.seed_keywords || [],
      default_status: s.publish?.default_status || 'publish',
      daily_limit: s.publish?.daily_limit || 10,
      drip_interval_minutes: s.publish?.drip_interval_minutes || 60,
      webhook_url: s.publish?.webhook_url || '',
      wp_api_base: s.publish?.wp_api_base || '',
      indexnow_key: s.indexing?.indexnow_key || '',
      source: dynamicMap[id] ? 'dashboard' : 'targets.json',
    }));
    res.json({ mock_mode: config.mockMode, sites: sanitized });
  });

  router.get('/sites/:siteId', (req, res) => {
    try {
      const site = getSiteConfig(req.params.siteId);
      res.json({ site_id: req.params.siteId, config_block: site });
    } catch (err) {
      res.status(404).json({ error: err.message });
    }
  });

  /**
   * Save or update a site configuration dynamically (persisted in SQLite, active immediately)
   */
  router.post('/sites', (req, res) => {
    try {
      const { site_id, config_block } = req.body || {};
      const cleanId = String(site_id || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '');
      if (!cleanId || !config_block || typeof config_block !== 'object') {
        return res.status(400).json({ error: 'site_id and config_block object are required' });
      }
      if (!config_block.domain || !config_block.type) {
        return res.status(400).json({ error: 'config_block.domain and config_block.type are required' });
      }

      const saved = store.upsertDynamicSite(cleanId, config_block);

      // Auto-extract 6-category AI-Search first-party facts from the newly bound site in background (strictly isolated to cleanId)
      const existingFacts = getSiteFirstPartyFacts({ store, siteId: cleanId });
      const hasAnyFacts = Object.values(existingFacts.structured_facts || {}).some((arr) => arr.length > 0);
      if (!hasAnyFacts) {
        extractSiteFactsFromWebsite({ store, site: { id: cleanId, ...saved } }).catch(() => {});
      }

      res.status(201).json({ saved: true, site_id: cleanId, site: saved, auto_extracting_facts: !hasAnyFacts });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.delete('/sites/:siteId', (req, res) => {
    const deleted = store.deleteDynamicSite(req.params.siteId);
    if (!deleted) {
      return res.status(404).json({ error: 'Dynamic site not found (sites in targets.json must be edited in file)' });
    }
    res.json({ deleted: true, site_id: req.params.siteId });
  });

  /**
   * Enqueue one or more keywords via JSON:
   * { "site_id": "defengstructures", "keywords": ["prefab steel warehouse"], "immediate_publish": false }
   */
  router.post('/keywords', async (req, res) => {
    try {
      const { site_id, keywords, intent = 'informational', publish_status, immediate_publish = false } = req.body || {};
      if (!site_id || !Array.isArray(keywords) || keywords.length === 0) {
        return res.status(400).json({ error: 'site_id and non-empty keywords[] are required' });
      }

      const site = getSiteConfig(site_id);
      const effectiveStatus = publish_status || site.publish?.default_status || 'publish';

      const queued = [];
      const skipped = [];

      for (const rawKw of keywords) {
        const kw = typeof rawKw === 'string' ? rawKw : rawKw?.keyword;
        const kwIntent = (typeof rawKw === 'object' && rawKw?.intent) || intent;
        if (!kw || String(kw).trim().length < 2) continue;

        const { created, article } = store.upsertKeyword({
          siteId: site_id,
          keyword: kw,
          intent: kwIntent,
          publishStatus: effectiveStatus,
        });

        if (!created) {
          skipped.push({ keyword: article.keyword, existing_id: article.id, state: article.state });
          continue;
        }

        await scrapeQueue.add(
          'scrape-keyword',
          { articleId: article.id, immediatePublish: Boolean(immediate_publish) },
          { jobId: `scrape-${article.id}` }
        );
        queued.push({ id: article.id, keyword: article.keyword, state: article.state });
      }

      res.status(202).json({
        site_id,
        queued_count: queued.length,
        skipped_duplicates: skipped.length,
        queued,
        skipped,
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  /**
   * Bulk CSV import (Content-Type: text/csv)
   * Expected header: site_id,keyword,intent,publish_status
   */
  router.post(
    '/keywords/csv',
    express.text({ type: ['text/csv', 'text/plain'], limit: '2mb' }),
    async (req, res) => {
      try {
        const records = parse(req.body || '', {
          columns: true,
          skip_empty_lines: true,
          trim: true,
        });

        const queued = [];
        const skipped = [];

        for (const row of records) {
          if (!row.site_id || !row.keyword) continue;
          const site = getSiteConfig(row.site_id);
          const effectiveStatus = row.publish_status || site.publish?.default_status || 'publish';

          const { created, article } = store.upsertKeyword({
            siteId: row.site_id,
            keyword: row.keyword,
            intent: row.intent || 'informational',
            publishStatus: effectiveStatus,
          });

          if (!created) {
            skipped.push({ site_id: row.site_id, keyword: article.keyword, existing_id: article.id });
            continue;
          }

          await scrapeQueue.add(
            'scrape-keyword',
            { articleId: article.id, immediatePublish: false },
            { jobId: `scrape-${article.id}` }
          );
          queued.push({ id: article.id, site_id: row.site_id, keyword: article.keyword });
        }

        res.status(202).json({
          queued_count: queued.length,
          skipped_duplicates: skipped.length,
          queued,
          skipped,
        });
      } catch (err) {
        res.status(400).json({ error: `CSV import failed: ${err.message}` });
      }
    }
  );

  router.get('/articles', (req, res) => {
    const { site_id, state, limit = '50', offset = '0' } = req.query;
    const rows = store.listArticles({
      siteId: site_id ? String(site_id) : undefined,
      state: state ? String(state) : undefined,
      limit: Math.min(200, Math.max(1, Number(limit) || 50)),
      offset: Math.max(0, Number(offset) || 0),
    });
    res.json({ count: rows.length, articles: rows });
  });

  router.get('/articles/:id', (req, res) => {
    const article = store.getArticleById(Number(req.params.id));
    if (!article) return res.status(404).json({ error: 'Article not found' });
    res.json({
      ...article,
      serp_json: article.serp_json ? JSON.parse(article.serp_json) : null,
      generated_json: article.generated_json ? JSON.parse(article.generated_json) : null,
    });
  });

  router.post('/articles/:id/publish-now', async (req, res) => {
    try {
      const articleId = Number(req.params.id);
      const article = store.getArticleById(articleId);
      if (!article) return res.status(404).json({ error: 'Article not found' });
      if (!article.generated_json || !article.rendered_html) {
        return res.status(400).json({ error: 'Article has not finished generating yet' });
      }

      const existingJob = await publishQueue.getJob(`publish-${articleId}`);
      if (existingJob) {
        await existingJob.remove().catch(() => {});
      }

      store.updateState(articleId, 'queued_publish', {
        scheduled_publish_at: new Date().toISOString(),
        error_message: null,
      });

      await publishQueue.add(
        'publish-article',
        { articleId, manualForce: true },
        { jobId: `publish-${articleId}-now-${Date.now()}`, delay: 0 }
      );

      res.status(202).json({ triggered: true, article_id: articleId });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/stats', (req, res) => {
    res.json({ mock_mode: config.mockMode, ...store.getStats() });
  });

  /**
   * On-demand long-tail keyword discovery & auto-enqueue for a site:
   * { "site_id": "defengstructures", "limit": 5, "immediate_publish": false }
   */
  router.post('/discover', async (req, res) => {
    try {
      const { site_id, limit, immediate_publish = false } = req.body || {};
      if (!site_id) {
        return res.status(400).json({ error: 'site_id is required' });
      }
      const site = getSiteConfig(site_id);
      const result = await runAutoDiscoveryForSite({
        siteId: site_id,
        site,
        store,
        scrapeQueue,
        overrideLimit: limit ? Number(limit) : undefined,
        immediatePublish: Boolean(immediate_publish),
      });
      res.status(202).json(result);
    } catch (err) {
      const detail = err.response?.data?.detail || err.message;
      res.status(400).json({ error: detail });
    }
  });

  /**
   * Trigger daily report immediately (useful for testing Telegram/Feishu webhook delivery)
   */
  router.post('/reports/daily', async (req, res) => {
    try {
      const result = await runDailyReport({ store });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * Auto-analyze a domain (homepage + sitemap) and generate a ready-to-paste targets.json config block:
   * { "domain": "https://example.com", "site_id": "mysite", "import_existing_links": true }
   */
  router.post('/sites/analyze', async (req, res) => {
    try {
      const { domain, site_id, import_existing_links = false, max_sitemap_urls = 30 } = req.body || {};
      if (!domain) {
        return res.status(400).json({ error: 'domain is required (e.g. "https://example.com")' });
      }

      const scrapeResp = await axios.post(
        `${config.scraperUrl}/analyze-site`,
        {
          domain,
          max_sitemap_urls: Number(max_sitemap_urls) || 30,
          mock: config.mockMode,
        },
        { timeout: 30_000 }
      );

      const snapshot = scrapeResp.data;
      const result = await buildSiteProfileFromSnapshot({ snapshot, siteId: site_id });

      let importedLinksCount = 0;
      if (import_existing_links && snapshot.existing_urls?.length) {
        importedLinksCount = store.saveExistingLinks(result.site_id, snapshot.existing_urls);
      }

      res.json({
        site_id: result.site_id,
        mock_mode: result.mock_mode,
        detected_wordpress: snapshot.is_wordpress,
        discovered_existing_urls: snapshot.existing_urls?.length || 0,
        imported_internal_links: importedLinksCount,
        suggested_targets_entry: {
          [result.site_id]: result.config_block,
        },
      });
    } catch (err) {
      const detail = err.response?.data?.detail || err.message;
      res.status(400).json({ error: `Site analysis failed: ${detail}` });
    }
  });

  /**
   * Discover keywords into the staging Keyword Pool (with Volume/KD/CPC/Intent) WITHOUT launching yet.
   * { "site_id": "synthplay", "seed_keyword": "optional override", "limit": 15 }
   */
  router.post('/discover/pool', async (req, res) => {
    try {
      const { site_id, seed_keyword, limit = 15 } = req.body || {};
      if (!site_id) return res.status(400).json({ error: 'site_id is required' });

      const site = getSiteConfig(site_id);
      const disc = site.auto_discovery || {};
      const seeds = seed_keyword
        ? [String(seed_keyword).trim()]
        : Array.isArray(disc.seed_keywords) && disc.seed_keywords.length
        ? disc.seed_keywords.slice(0, 3)
        : [site.name || site_id];

      let totalDiscovered = 0;
      let totalSaved = 0;

      for (const seed of seeds) {
        try {
          const resp = await axios.post(
            `${config.scraperUrl}/discover`,
            {
              seed_keyword: seed,
              language_code: site.language || 'en',
              limit: Math.min(30, Number(limit) || 15),
              max_difficulty: disc.max_difficulty ?? 45,
              min_search_volume: disc.min_search_volume ?? 0,
              mock: config.mockMode,
            },
            { timeout: 55_000 }
          );
          const ideas = resp.data?.ideas || [];
          totalDiscovered += ideas.length;
          totalSaved += store.upsertPoolKeywords(site_id, seed, ideas);
        } catch (err) {
          // Continue to next seed
        }
      }

      const pool = store.listPoolKeywords({ siteId: site_id, limit: 100 });
      res.json({
        site_id,
        seeds_used: seeds,
        discovered: totalDiscovered,
        saved_to_pool: totalSaved,
        keywords: pool,
      });
    } catch (err) {
      res.status(400).json({ error: err.response?.data?.detail || err.message });
    }
  });

  router.get('/keyword-pool', (req, res) => {
    const { site_id, status } = req.query;
    const keywords = store.listPoolKeywords({
      siteId: site_id ? String(site_id) : undefined,
      status: status ? String(status) : undefined,
      limit: 150,
    });
    res.json({ count: keywords.length, keywords });
  });

  router.post('/keyword-pool/launch', async (req, res) => {
    try {
      const { ids = [], publish_status = 'publish', immediate_publish = false } = req.body || {};
      if (!Array.isArray(ids) || !ids.length) {
        return res.status(400).json({ error: 'ids[] is required' });
      }
      const rows = store.getPoolKeywordsByIds(ids.map(Number));
      const queued = [];
      const skipped = [];
      const launchedIds = [];

      for (const row of rows) {
        const site = getSiteConfig(row.site_id);
        const effectiveStatus = publish_status || site.publish?.default_status || 'publish';
        const { created, article } = store.upsertKeyword({
          siteId: row.site_id,
          keyword: row.keyword,
          intent: row.intent || 'informational',
          publishStatus: effectiveStatus,
        });
        launchedIds.push(row.id);
        if (!created) {
          skipped.push({ keyword: row.keyword, existing_id: article.id });
          continue;
        }
        await scrapeQueue.add(
          'scrape-keyword',
          { articleId: article.id, immediatePublish: Boolean(immediate_publish) },
          { jobId: `scrape-${article.id}` }
        );
        queued.push({ id: article.id, site_id: row.site_id, keyword: row.keyword });
      }

      store.markPoolKeywordsStatus(launchedIds, 'queued');
      res.status(202).json({
        queued_count: queued.length,
        skipped_duplicates: skipped.length,
        queued,
        skipped,
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.delete('/keyword-pool', (req, res) => {
    const { ids = [] } = req.body || {};
    if (!Array.isArray(ids) || !ids.length) {
      return res.status(400).json({ error: 'ids[] is required' });
    }
    const deleted = store.deletePoolKeywords(ids.map(Number));
    res.json({ deleted });
  });

  // --- AI Image & Video Studio Endpoints ---
  router.get('/media/providers', (req, res) => {
    res.json(getAvailableMediaProviders());
  });

  router.get('/media/assets', (req, res) => {
    const { media_type, limit = '30' } = req.query;
    const assets = store.listMediaAssets({
      mediaType: media_type ? String(media_type) : undefined,
      limit: Math.min(100, Math.max(1, Number(limit) || 30)),
    });
    res.json({ count: assets.length, assets });
  });

  router.post('/media/generate-image', async (req, res) => {
    try {
      const { provider = 'unsplash', prompt, site_id = '', size = '1024x1024' } = req.body || {};
      const result = await generateAiImage({ provider, prompt, size });
      const saved = store.createMediaAsset({
        siteId: site_id,
        mediaType: 'image',
        provider: result.provider,
        prompt,
        status: result.status,
        assetUrl: result.assetUrl,
        externalJobId: result.externalJobId,
      });
      res.status(201).json(saved);
    } catch (err) {
      res.status(400).json({ error: err.response?.data?.error?.message || err.message });
    }
  });

  router.post('/media/generate-video', async (req, res) => {
    try {
      const { provider = 'mock', prompt, site_id = '', duration = 5, aspect_ratio = '16:9' } = req.body || {};
      const result = await generateAiVideo({ provider, prompt, duration: Number(duration) || 5, aspectRatio: aspect_ratio });
      const saved = store.createMediaAsset({
        siteId: site_id,
        mediaType: 'video',
        provider: result.provider,
        prompt,
        status: result.status,
        assetUrl: result.assetUrl,
        externalJobId: result.externalJobId,
      });
      res.status(201).json(saved);
    } catch (err) {
      res.status(400).json({ error: err.response?.data?.error?.message || err.message });
    }
  });

  // --- Single-Article Full Lifecycle Timeline (Cross-Module Chain #6) ---
  router.get('/articles/:id/lifecycle', (req, res) => {
    const lifecycle = store.getArticleLifecycle(Number(req.params.id));
    if (!lifecycle) return res.status(404).json({ error: 'Article not found' });
    res.json(lifecycle);
  });

  // --- Backlink Engine & Toxic Disavow Endpoints ---
  router.use('/backlinks', createBacklinksRouter({ store, scrapeQueue }));

  // --- Zero-Touch Autonomous Engine (Fission / Radar / Auto-Silo / Self-Healing / Policy / WP Hook) ---
  router.use('/autonomous', createAutonomousRouter({ store, scrapeQueue, fissionQueue, healQueue }));

  return router;
}
