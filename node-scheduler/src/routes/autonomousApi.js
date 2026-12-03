import express from 'express';
import { config, getSiteConfig } from '../config.js';
import { runFissionForArticle } from '../autonomous/fission.js';
import {
  runAutoSiloForArticle,
  diagnoseSitePagesForHealing,
  healSingleArticle,
} from '../autonomous/healer.js';
import { isGscConfigured } from '../autonomous/gsc.js';
import { runCommunityRadarForSite } from '../autonomous/radar.js';
import { getAvailableMediaProviders, generateAiVideo } from '../media/generator.js';

function extractVisualPromptFromScript(scriptText, fallbackTitle = '') {
  const visuals = [...String(scriptText || '').matchAll(/Visual:\s*([^\]]+)\]/gi)].map((m) => m[1].trim());
  if (visuals.length) {
    return `Cinematic vertical 9:16 tech/industry explainer video: ${visuals.slice(0, 3).join('; ')}. Clean modern motion graphics, crisp lighting, 4k.`.slice(0, 480);
  }
  return `Cinematic 9:16 vertical short video about ${fallbackTitle || 'industry insights'}, smooth camera motion, modern professional lighting, 4k.`.slice(0, 480);
}

export function createAutonomousRouter({ store }) {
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
        gsc_configured: isGscConfigured(),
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

  return router;
}
