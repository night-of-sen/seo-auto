import express from 'express';
import { config, getSiteConfig } from '../config.js';
import { runFissionForArticle } from '../autonomous/fission.js';
import { runAutoSiloForArticle, healSingleArticle } from '../autonomous/healer.js';
import { runCommunityRadarForSite } from '../autonomous/radar.js';

export function createAutonomousRouter({ store }) {
  const router = express.Router();

  // Global Autonomous Monitoring KPIs & Switches
  router.get('/overview', (req, res) => {
    const kpis = store.getAutonomousOverview();
    res.json({
      switches: {
        auto_syndicate: config.backlinks.autoSyndicateOnPublish,
        auto_fission: config.autonomous.autoFissionOnPublish,
        auto_silo: config.autonomous.autoSiloOnPublish,
        community_radar: config.autonomous.communityRadarEnabled,
        seo_heal: config.autonomous.seoHealEnabled,
      },
      kpis,
    });
  });

  // --- Phase 2: 1-to-N Social Fissions ---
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

  // --- Phase 3: High-Intent Community Radar ---
  router.get('/leads', (req, res) => {
    const { site_id } = req.query;
    const leads = store.listCommunityLeads({ siteId: site_id ? String(site_id) : undefined });
    res.json({ count: leads.length, leads });
  });

  router.post('/radar/scan', async (req, res) => {
    try {
      const { site_id, keyword, min_intent_score = 65 } = req.body || {};
      if (!site_id) return res.status(400).json({ error: 'site_id is required' });
      const site = getSiteConfig(site_id);
      const keywords = keyword ? String(keyword).split(',').map((s) => s.trim()).filter(Boolean) : [];
      const result = await runCommunityRadarForSite({
        store,
        site,
        keywords,
        minIntentScore: Number(min_intent_score) || 65,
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

  // --- Phase 1: Auto-Silo & Self-Healing SEO ---
  router.get('/heal-logs', (req, res) => {
    const { site_id } = req.query;
    const logs = store.listHealLogs({ siteId: site_id ? String(site_id) : undefined });
    res.json({ count: logs.length, logs });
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
