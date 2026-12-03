import express from 'express';
import axios from 'axios';
import { parse } from 'csv-parse/sync';
import { config, getSiteConfig } from '../config.js';
import { generateDisavowTxt } from '../backlinks/disavow.js';
import {
  generateOutreachDraft,
  generateBrokenLinkEmail,
  generatePrPitch,
} from '../backlinks/outreachAi.js';
import { syndicateBacklink, getSyndicationChannels, autoSyndicateArticle } from '../backlinks/syndicator.js';
import { pingBacklinkUrls } from '../backlinks/indexer.js';
import { isSmtpConfigured, sendOutreachEmail } from '../backlinks/mailer.js';
import { VERTICAL_DIRECTORIES } from '../backlinks/directories.js';
import { sendNotification } from '../notify/notifier.js';

function parseBacklinksInput(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return [];

  // Detect CSV with header vs plain newline-separated URLs
  const firstLine = text.split(/\r?\n/)[0].toLowerCase();
  if (firstLine.includes(',') && (firstLine.includes('url') || firstLine.includes('source') || firstLine.includes('domain') || firstLine.includes('link'))) {
    const records = parse(text, { columns: true, skip_empty_lines: true, trim: true, relax_column_count: true });
    return records
      .map((r) => {
        const lowerMap = Object.fromEntries(Object.entries(r).map(([k, v]) => [k.toLowerCase().trim(), String(v || '').trim()]));
        const sourceUrl =
          lowerMap.source_url ||
          lowerMap['source url'] ||
          lowerMap['referring page'] ||
          lowerMap['referring domain'] ||
          lowerMap.url ||
          lowerMap.link ||
          lowerMap.domain ||
          Object.values(lowerMap)[0] ||
          '';
        const targetUrl = lowerMap.target_url || lowerMap['target url'] || lowerMap.target || '';
        const anchorText = lowerMap.anchor_text || lowerMap.anchor || lowerMap['anchor text'] || '';
        return { source_url: sourceUrl, target_url: targetUrl, anchor_text: anchorText };
      })
      .filter((x) => x.source_url);
  }

  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const parts = line.split(/[,\t]/).map((p) => p.trim());
      return {
        source_url: parts[0],
        anchor_text: parts[1] || '',
        target_url: parts[2] || '',
      };
    });
}

export function createBacklinksRouter({ store, scrapeQueue }) {
  const router = express.Router();

  // --- 1. Discovery Engine ---
  router.post('/discover', async (req, res) => {
    try {
      const { site_id, keyword, mode = 'guest_post', limit = 8 } = req.body || {};
      if (!site_id) return res.status(400).json({ error: 'site_id is required' });
      const site = getSiteConfig(site_id);
      const searchKw = (keyword || site.auto_discovery?.seed_keywords?.[0] || site.name || site_id).trim();

      const resp = await axios.post(
        `${config.scraperUrl}/backlinks/discover`,
        {
          keyword: searchKw,
          mode,
          language_code: site.language || 'en',
          limit: Math.min(20, Math.max(1, Number(limit) || 8)),
          mock: config.mockMode,
        },
        { timeout: 55_000 }
      );

      const prospects = resp.data?.prospects || [];
      const saved = store.upsertBacklinkProspects(site_id, prospects);
      res.json({
        site_id,
        keyword: searchKw,
        mode,
        discovered: prospects.length,
        saved,
        cost_usd: resp.data?.cost_usd || 0,
        prospects: store.listBacklinkProspects({ siteId: site_id, limit: 80 }),
      });
    } catch (err) {
      res.status(400).json({ error: err.response?.data?.detail || err.message });
    }
  });

  router.get('/prospects', (req, res) => {
    const { site_id } = req.query;
    const prospects = store.listBacklinkProspects({ siteId: site_id ? String(site_id) : undefined });
    res.json({ count: prospects.length, prospects });
  });

  // --- 2. AI Outreach / Directory Bio Drafts ---
  router.post('/outreach', async (req, res) => {
    try {
      const { prospect_id, target_url, draft_type = 'outreach_email' } = req.body || {};
      const prospect = store.getBacklinkProspectById(Number(prospect_id));
      if (!prospect) return res.status(404).json({ error: 'Prospect not found' });

      const site = getSiteConfig(prospect.site_id);
      const generated = await generateOutreachDraft({
        site,
        prospect,
        targetUrl: target_url || site.domain,
        draftType: draft_type,
      });

      const saved = store.createOutreachDraft({
        siteId: prospect.site_id,
        prospectId: prospect.id,
        draftType: draft_type,
        subject: generated.subject,
        body: generated.body,
        targetUrl: target_url || site.domain,
      });
      store.updateBacklinkProspectStatus(prospect.id, 'drafted');
      res.status(201).json(saved);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/drafts', (req, res) => {
    const { site_id } = req.query;
    const drafts = store.listOutreachDrafts({ siteId: site_id ? String(site_id) : undefined });
    res.json({ count: drafts.length, drafts });
  });

  // --- 3. White-Hat Web 2.0 Syndication & Asset Ledger ---
  router.get('/channels', (req, res) => {
    res.json({
      auto_syndicate_on_publish: config.backlinks.autoSyndicateOnPublish,
      autopilot_enabled: config.cron.backlinkAutopilotEnabled,
      channels: getSyndicationChannels(),
    });
  });

  router.post('/syndicate', async (req, res) => {
    try {
      const { site_id, article_id, channel = 'telegraph', title, summary, target_url, anchor_text } = req.body || {};
      if (!site_id) return res.status(400).json({ error: 'site_id is required' });
      const site = getSiteConfig(site_id);

      let finalTitle = title;
      let finalSummary = summary;
      let finalTargetUrl = target_url || site.domain;
      let finalAnchor = anchor_text || site.name;
      let tags = [];

      if (article_id) {
        const row = store.getArticleById(Number(article_id));
        if (!row) return res.status(404).json({ error: 'Article not found' });
        const gen = row.generated_json ? JSON.parse(row.generated_json) : {};
        finalTitle = finalTitle || gen.title || row.keyword;
        finalSummary =
          finalSummary ||
          [gen.meta_description, ...(gen.summary_bullets || []).map((b) => `• ${b}`)].filter(Boolean).join('\n\n');
        finalTargetUrl = target_url || row.published_url || site.domain;
        finalAnchor = anchor_text || gen.focus_keyword || row.keyword;
        tags = gen.tags || [];
      }

      if (!finalTitle || !finalSummary) {
        return res.status(400).json({ error: 'Provide either article_id or both title and summary' });
      }

      const published = await syndicateBacklink({
        channel,
        site,
        title: finalTitle,
        summary: finalSummary,
        targetUrl: finalTargetUrl,
        anchorText: finalAnchor,
        tags,
      });

      const asset = store.upsertBacklinkAsset({
        siteId: site_id,
        articleId: article_id ? Number(article_id) : null,
        channel: published.channel,
        sourceUrl: published.sourceUrl,
        targetUrl: finalTargetUrl,
        anchorText: finalAnchor,
        relType: published.relType,
        httpStatus: 200,
        isLive: 1,
      });

      res.status(201).json(asset);
    } catch (err) {
      res.status(400).json({ error: err.response?.data?.error || err.message });
    }
  });

  router.get('/assets', (req, res) => {
    const { site_id } = req.query;
    const assets = store.listBacklinkAssets({ siteId: site_id ? String(site_id) : undefined });
    res.json({ count: assets.length, assets });
  });

  router.post('/assets/:id/verify', async (req, res) => {
    try {
      const asset = store.getBacklinkAssetById(Number(req.params.id));
      if (!asset) return res.status(404).json({ error: 'Backlink asset not found' });
      const site = getSiteConfig(asset.site_id);

      const resp = await axios.post(
        `${config.scraperUrl}/backlinks/verify`,
        { source_url: asset.source_url, target_domain: site.domain || asset.target_url },
        { timeout: 20_000 }
      );
      const updated = store.updateBacklinkAssetVerification(asset.id, {
        httpStatus: resp.data.http_status,
        isLive: resp.data.is_live,
        relType: resp.data.rel_type,
      });
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: err.response?.data?.detail || err.message });
    }
  });

  // --- 4. Toxic Link Auditor & Standard Google Disavow Generator ---
  router.post('/audit', async (req, res) => {
    try {
      const { site_id, raw_text, links } = req.body || {};
      if (!site_id) return res.status(400).json({ error: 'site_id is required' });
      const site = getSiteConfig(site_id);

      const parsedLinks = Array.isArray(links) && links.length ? links : parseBacklinksInput(raw_text);
      if (!parsedLinks.length) {
        return res.status(400).json({ error: 'Provide links[] or raw_text (GSC CSV or URLs)' });
      }

      const resp = await axios.post(
        `${config.scraperUrl}/backlinks/audit`,
        { site_domain: site.domain, links: parsedLinks },
        { timeout: 30_000 }
      );

      const auditData = resp.data;
      store.upsertToxicLinks(site_id, auditData.results || []);

      if (auditData.toxic_count > 0) {
        await sendNotification({
          title: `🛡️ [SEO Matrix] 发现 ${auditData.toxic_count} 条高危有毒外链 (${site_id})`,
          body: `本次共审计 ${auditData.total} 条外链：高危 ${auditData.toxic_count} 条，可疑 ${auditData.suspicious_count} 条，安全 ${auditData.safe_count} 条。请登录中控台一键导出 Google Disavow 文件。`,
        }).catch(() => {});
      }

      res.json({
        ...auditData,
        saved_links: store.listToxicLinks({ siteId: site_id }),
      });
    } catch (err) {
      res.status(400).json({ error: err.response?.data?.detail || err.message });
    }
  });

  router.get('/toxic', (req, res) => {
    const { site_id, risk_level } = req.query;
    const rows = store.listToxicLinks({
      siteId: site_id ? String(site_id) : undefined,
      riskLevel: risk_level ? String(risk_level) : undefined,
    });
    res.json({
      count: rows.length,
      links: rows.map((r) => ({ ...r, risk_reasons: JSON.parse(r.risk_reasons || '[]') })),
    });
  });

  router.patch('/toxic/:id', (req, res) => {
    const { disavow_selected, disavow_scope } = req.body || {};
    const updated = store.updateToxicLinkSelection(Number(req.params.id), {
      disavowSelected: disavow_selected,
      disavowScope: disavow_scope,
    });
    if (!updated) return res.status(404).json({ error: 'Toxic link not found' });
    res.json({ ...updated, risk_reasons: JSON.parse(updated.risk_reasons || '[]') });
  });

  router.get('/disavow.txt', (req, res) => {
    try {
      const siteId = String(req.query.site_id || '');
      if (!siteId) return res.status(400).send('site_id query param is required');
      let siteDomain = '';
      try {
        siteDomain = getSiteConfig(siteId).domain;
      } catch {
        siteDomain = siteId;
      }
      const selected = store.listToxicLinks({ siteId, onlySelected: true, limit: 50000 });
      const content = generateDisavowTxt({ siteId, siteDomain, links: selected });

      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="disavow-${siteId}.txt"`);
      res.send(content);
    } catch (err) {
      res.status(500).send(err.message);
    }
  });

  // --- 5. One-Click Multi-Platform Broadcast Syndication ---
  router.post('/syndicate-all', async (req, res) => {
    try {
      const { site_id, article_id, title, summary, target_url, anchor_text } = req.body || {};
      if (!site_id) return res.status(400).json({ error: 'site_id is required' });
      const site = getSiteConfig(site_id);

      let finalTitle = title;
      let finalSummary = summary;
      let finalTargetUrl = target_url || site.domain;
      let finalAnchor = anchor_text || site.name;
      let tags = [];

      if (article_id) {
        const row = store.getArticleById(Number(article_id));
        if (!row) return res.status(404).json({ error: 'Article not found' });
        const gen = row.generated_json ? JSON.parse(row.generated_json) : {};
        finalTitle = finalTitle || gen.title || row.keyword;
        finalSummary =
          finalSummary ||
          [gen.meta_description, ...(gen.summary_bullets || []).map((b) => `• ${b}`)].filter(Boolean).join('\n\n');
        finalTargetUrl = target_url || row.published_url || site.domain;
        finalAnchor = anchor_text || gen.focus_keyword || row.keyword;
        tags = gen.tags || [];
      }

      if (!finalTitle || !finalSummary) {
        return res.status(400).json({ error: 'Provide either article_id or both title and summary' });
      }

      const summaryRes = await autoSyndicateArticle({
        store,
        site,
        articleId: article_id ? Number(article_id) : null,
        title: finalTitle,
        summary: finalSummary,
        targetUrl: finalTargetUrl,
        anchorText: finalAnchor,
        tags,
        pingFn: pingBacklinkUrls,
      });

      res.status(201).json(summaryRes);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- 6. Broken Link Hijacking Engine ---
  router.post('/scan-broken', async (req, res) => {
    try {
      const { page_url, max_links = 35 } = req.body || {};
      if (!page_url) return res.status(400).json({ error: 'page_url is required' });
      const resp = await axios.post(
        `${config.scraperUrl}/backlinks/broken-links`,
        {
          page_url: String(page_url).trim(),
          max_links: Math.min(60, Math.max(5, Number(max_links) || 35)),
          mock: config.mockMode,
        },
        { timeout: 60_000 }
      );
      res.json(resp.data);
    } catch (err) {
      res.status(400).json({ error: err.response?.data?.detail || err.message });
    }
  });

  router.post('/broken-replace', async (req, res) => {
    try {
      const {
        site_id,
        keyword,
        source_page = '',
        broken_url = '',
        contact_email = '',
        immediate_publish = false,
      } = req.body || {};
      if (!site_id || !keyword) return res.status(400).json({ error: 'site_id and keyword are required' });
      if (!scrapeQueue) return res.status(503).json({ error: 'scrapeQueue is not available' });

      const site = getSiteConfig(site_id);
      const effectiveStatus = site.publish?.default_status || 'publish';
      const { created, article } = store.upsertKeyword({
        siteId: site_id,
        keyword: String(keyword).trim(),
        intent: 'informational',
        publishStatus: effectiveStatus,
      });

      if (created) {
        await scrapeQueue.add(
          'scrape-keyword',
          { articleId: article.id, immediatePublish: Boolean(immediate_publish) },
          { jobId: `scrape-${article.id}` }
        );
      }

      // Bind broken-link callback task so publishWorker auto-drafts/sends the outreach email once live!
      let task = null;
      if (source_page || broken_url) {
        task = store.createBrokenLinkTask({
          siteId: site_id,
          sourcePage: source_page,
          brokenUrl: broken_url,
          anchorText: String(keyword).trim(),
          contactEmail: contact_email,
          articleId: article.id,
        });
      }

      res.status(202).json({
        created,
        article_id: article.id,
        keyword: article.keyword,
        state: article.state,
        published_url: article.published_url || '',
        broken_task: task,
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/broken-tasks', (req, res) => {
    const { site_id } = req.query;
    const tasks = store.listBrokenLinkTasks({ siteId: site_id ? String(site_id) : undefined });
    res.json({ count: tasks.length, tasks });
  });

  router.post('/broken-tasks/:id/send', async (req, res) => {
    try {
      const task = store.getBrokenLinkTaskById(Number(req.params.id));
      if (!task) return res.status(404).json({ error: 'Broken link task not found' });
      const to = (req.body?.to || task.contact_email || '').trim();
      if (!to) return res.status(400).json({ error: '请填写收件人邮箱后再发送' });
      if (!task.email_body) return res.status(400).json({ error: '替代文尚未发布完成，暂未生成提醒信' });

      await sendOutreachEmail({
        to,
        subject: task.email_subject || 'Quick heads-up: broken link on your page',
        body: task.email_body,
      });
      const updated = store.updateBrokenLinkTask(task.id, { status: 'sent' });
      res.json({ sent: true, to, task: updated });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/broken-email', async (req, res) => {
    try {
      const { site_id, page_url, broken_url, anchor_text = '', replacement_url = '' } = req.body || {};
      if (!site_id || !page_url || !broken_url) {
        return res.status(400).json({ error: 'site_id, page_url, and broken_url are required' });
      }
      const site = getSiteConfig(site_id);
      const draft = await generateBrokenLinkEmail({
        site,
        pageUrl: page_url,
        brokenUrl: broken_url,
        anchorText: anchor_text,
        replacementUrl: replacement_url || site.domain,
      });
      res.json(draft);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- 7. Digital PR Journalist Query Pitch (HARO / Connectively / Qwoted) ---
  router.post('/pr-pitch', async (req, res) => {
    try {
      const { site_id, journalist_query, expert_name = 'Founder & Lead Engineer' } = req.body || {};
      if (!site_id || !journalist_query) {
        return res.status(400).json({ error: 'site_id and journalist_query are required' });
      }
      const site = getSiteConfig(site_id);
      const pitch = await generatePrPitch({
        site,
        journalistQuery: String(journalist_query).trim(),
        expertName: String(expert_name || 'Founder & Lead Engineer').trim(),
      });
      res.json(pitch);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- 8. Direct SMTP Outreach Email Sender ---
  router.post('/send-email', async (req, res) => {
    try {
      const { to, subject, body } = req.body || {};
      const result = await sendOutreachEmail({ to, subject, body });
      res.json({ sent: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- 9. Curated Vertical High-DR Directory Checklists ---
  router.get('/directories', (req, res) => {
    res.json({
      smtp_configured: isSmtpConfigured(),
      directories: VERTICAL_DIRECTORIES,
    });
  });

  // --- 10. Competitor Backlink Spy ---
  router.post('/competitor-spy', async (req, res) => {
    try {
      const { site_id, competitor_domain, limit = 12 } = req.body || {};
      if (!site_id || !competitor_domain) {
        return res.status(400).json({ error: 'site_id and competitor_domain are required' });
      }
      const site = getSiteConfig(site_id);
      const resp = await axios.post(
        `${config.scraperUrl}/backlinks/competitor-spy`,
        {
          competitor_domain: String(competitor_domain).trim(),
          language_code: site.language || 'en',
          limit: Math.min(30, Math.max(1, Number(limit) || 12)),
          mock: config.mockMode,
        },
        { timeout: 65_000 }
      );
      const prospects = resp.data?.prospects || [];
      const saved = store.upsertBacklinkProspects(site_id, prospects);
      res.json({
        site_id,
        competitor_domain: resp.data?.competitor_domain || competitor_domain,
        source: resp.data?.source || 'unknown',
        discovered: prospects.length,
        saved,
        cost_usd: resp.data?.cost_usd || 0,
      });
    } catch (err) {
      res.status(400).json({ error: err.response?.data?.detail || err.message });
    }
  });

  // --- 11. Auto Broken-Link Hunt (Keyword -> Resource Pages -> Dead Outbound Links + Owner Emails) ---
  router.post('/auto-broken-hunt', async (req, res) => {
    try {
      const { site_id, keyword, max_pages = 3 } = req.body || {};
      if (!site_id) return res.status(400).json({ error: 'site_id is required' });
      const site = getSiteConfig(site_id);
      const kw = String(keyword || site.auto_discovery?.seed_keywords?.[0] || site.name || site_id).trim();
      const resp = await axios.post(
        `${config.scraperUrl}/backlinks/auto-broken-hunt`,
        {
          keyword: kw,
          language_code: site.language || 'en',
          max_pages: Math.min(6, Math.max(1, Number(max_pages) || 3)),
          max_links_per_page: 25,
          mock: config.mockMode,
        },
        { timeout: 90_000 }
      );
      res.json(resp.data);
    } catch (err) {
      res.status(400).json({ error: err.response?.data?.detail || err.message });
    }
  });

  // --- 12. Batch AI Outreach + Rate-Limited SMTP Sender (capped safely at 5 per batch) ---
  router.post('/batch-outreach', async (req, res) => {
    try {
      const { site_id, max_send = 5, send_smtp = true } = req.body || {};
      if (!site_id) return res.status(400).json({ error: 'site_id is required' });
      if (send_smtp && !isSmtpConfigured()) {
        return res.status(400).json({ error: 'SMTP 未配置：请先在 .env 填入 SMTP_HOST / SMTP_USER / SMTP_PASS 后重试' });
      }
      const site = getSiteConfig(site_id);
      const allProspects = store.listBacklinkProspects({ siteId: site_id, limit: 80 });
      const eligible = allProspects
        .filter((p) => p.contact_email && p.status !== 'contacted')
        .slice(0, Math.min(5, Math.max(1, Number(max_send) || 5)));

      if (!eligible.length) {
        return res.json({ processed: 0, sent: 0, results: [], message: '当前靶场池中没有含有效邮箱且未发送的目标' });
      }

      const results = [];
      for (let i = 0; i < eligible.length; i += 1) {
        const p = eligible[i];
        try {
          const generated = await generateOutreachDraft({
            site,
            prospect: p,
            targetUrl: site.domain,
            draftType: 'outreach_email',
          });
          store.createOutreachDraft({
            siteId: site_id,
            prospectId: p.id,
            draftType: 'outreach_email',
            subject: generated.subject,
            body: generated.body,
            targetUrl: site.domain,
          });
          if (send_smtp) {
            await sendOutreachEmail({
              to: p.contact_email,
              subject: generated.subject,
              body: generated.body,
            });
            store.updateBacklinkProspectStatus(p.id, 'contacted');
            results.push({ domain: p.source_domain, email: p.contact_email, ok: true, status: 'sent' });
            if (i < eligible.length - 1) {
              await new Promise((r) => setTimeout(r, 2500));
            }
          } else {
            store.updateBacklinkProspectStatus(p.id, 'drafted');
            results.push({ domain: p.source_domain, email: p.contact_email, ok: true, status: 'drafted' });
          }
        } catch (err) {
          results.push({ domain: p.source_domain, email: p.contact_email, ok: false, error: err.message });
        }
      }

      res.json({
        processed: eligible.length,
        sent: results.filter((r) => r.ok && r.status === 'sent').length,
        results,
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- 13. One-Click Backlink Indexing Booster (Ping-O-Matic + WebSub) ---
  router.post('/ping-assets', async (req, res) => {
    try {
      const { site_id } = req.body || {};
      const assets = store.listBacklinkAssets({ siteId: site_id ? String(site_id) : undefined, limit: 20 });
      const liveUrls = assets.filter((a) => a.is_live && a.source_url).map((a) => a.source_url);
      const proto = req.headers['x-forwarded-proto'] || req.protocol;
      const feedPath = site_id ? `/feeds/backlinks/${encodeURIComponent(site_id)}.xml` : '/feeds/backlinks.xml';
      const feedUrl = `${proto}://${req.get('host')}${feedPath}`;

      const pingRes = await pingBacklinkUrls({
        title: `SEO Matrix Backlinks (${site_id || 'all'})`,
        urls: liveUrls,
        feedUrl,
      });
      res.json({ feed_url: feedUrl, total_live_assets: liveUrls.length, ...pingRes });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  return router;
}
