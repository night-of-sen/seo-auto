import cron from 'node-cron';
import axios from 'axios';
import { config, loadTargets } from '../config.js';
import { logger } from '../logger.js';
import { formatDailyReport, sendNotification } from '../notify/notifier.js';

/**
 * Discover long-tail keywords via python-scraper /discover and enqueue deduplicated ideas
 * up to each site's configured daily_limit.
 */
export async function runAutoDiscoveryForSite({
  siteId,
  site,
  store,
  scrapeQueue,
  overrideLimit,
  immediatePublish = false,
}) {
  const disc = site.auto_discovery || {};
  const seeds = Array.isArray(disc.seed_keywords) ? disc.seed_keywords : [];
  if (!seeds.length) {
    return { siteId, discovered: 0, queued: 0, skipped: 0 };
  }

  const maxToQueue = overrideLimit || disc.max_per_run || site.publish?.daily_limit || 5;
  const effectiveStatus = site.publish?.default_status || 'publish';
  let discovered = 0;
  let queued = 0;
  let skipped = 0;

  for (const seed of seeds) {
    if (queued >= maxToQueue) break;

    let ideas = [];
    try {
      const resp = await axios.post(
        `${config.scraperUrl}/discover`,
        {
          seed_keyword: seed,
          language_code: site.language || 'en',
          limit: Math.min(30, maxToQueue * 2),
          max_difficulty: disc.max_difficulty ?? 40,
          min_search_volume: disc.min_search_volume ?? 50,
          mock: config.mockMode,
        },
        { timeout: 55_000 }
      );
      ideas = resp.data?.ideas || [];
    } catch (err) {
      logger.warn('Keyword discovery failed for seed, continuing to next seed', {
        siteId,
        seed,
        err: err.response?.data?.detail || err.message,
      });
      continue;
    }

    discovered += ideas.length;

    for (const idea of ideas) {
      if (queued >= maxToQueue) break;
      const { created, article } = store.upsertKeyword({
        siteId,
        keyword: idea.keyword,
        intent: idea.intent || 'informational',
        publishStatus: effectiveStatus,
      });

      if (!created) {
        skipped += 1;
        continue;
      }

      await scrapeQueue.add(
        'scrape-keyword',
        { articleId: article.id, immediatePublish: Boolean(immediatePublish) },
        { jobId: `scrape-${article.id}` }
      );
      queued += 1;
    }
  }

  logger.info('Auto keyword discovery finished', { siteId, discovered, queued, skipped });
  return { siteId, discovered, queued, skipped };
}

export async function runDailyReport({ store }) {
  const summary = {
    mockMode: config.mockMode,
    ...store.getDailySummary(),
  };
  const msg = formatDailyReport(summary);
  const delivery = await sendNotification(msg);
  return { summary, delivery };
}

export function startCronJobs({ store, scrapeQueue }) {
  const tasks = [];

  if (config.cron.autoFeedEnabled && cron.validate(config.cron.autoFeedSchedule)) {
    const feedTask = cron.schedule(
      config.cron.autoFeedSchedule,
      async () => {
        logger.info('Cron triggered: off-peak auto keyword discovery');
        try {
          const targets = loadTargets(true);
          for (const [siteId, site] of Object.entries(targets.sites || {})) {
            if (!site.auto_discovery?.enabled) continue;
            try {
              await runAutoDiscoveryForSite({ siteId, site, store, scrapeQueue });
            } catch (err) {
              logger.error('Auto discovery failed for site', { siteId, err: err.message });
            }
          }
        } catch (err) {
          logger.error('Auto discovery cron error', { err: err.message });
        }
      },
      { timezone: config.cron.timezone }
    );
    tasks.push(feedTask);
    logger.info('Scheduled off-peak auto-feed cron', {
      schedule: config.cron.autoFeedSchedule,
      timezone: config.cron.timezone,
    });
  }

  if (config.cron.dailyReportEnabled && cron.validate(config.cron.dailyReportSchedule)) {
    const reportTask = cron.schedule(
      config.cron.dailyReportSchedule,
      async () => {
        logger.info('Cron triggered: daily SEO report');
        try {
          await runDailyReport({ store });
        } catch (err) {
          logger.error('Daily report cron error', { err: err.message });
        }
      },
      { timezone: config.cron.timezone }
    );
    tasks.push(reportTask);
    logger.info('Scheduled daily report cron', {
      schedule: config.cron.dailyReportSchedule,
      timezone: config.cron.timezone,
    });
  }

  if (config.cron.backlinkAutopilotEnabled && cron.validate(config.cron.backlinkAutopilotSchedule)) {
    const blTask = cron.schedule(
      config.cron.backlinkAutopilotSchedule,
      async () => {
        logger.info('Cron triggered: backlink autopilot liveness & ping check');
        try {
          const assets = store.listBacklinkAssets({ limit: 25 });
          let dropped = 0;
          for (const a of assets) {
            try {
              const resp = await axios.post(
                `${config.scraperUrl}/backlinks/verify`,
                { source_url: a.source_url, target_domain: a.target_url },
                { timeout: 15_000 }
              );
              store.updateBacklinkAssetVerification(a.id, {
                httpStatus: resp.data.http_status,
                isLive: resp.data.is_live,
                relType: resp.data.rel_type,
              });
              if (!resp.data.is_live) dropped += 1;
            } catch {
              // skip unreachable during cron
            }
          }
          if (dropped > 0) {
            await sendNotification({
              title: `⚠️ [SEO Matrix] 外链巡航检测：发现 ${dropped} 条外链掉链`,
              body: `本次自动巡检了 ${assets.length} 条外链资产，其中 ${dropped} 条疑似失效，请前往中控台 Tab 4 查看。`,
            }).catch(() => {});
          }
        } catch (err) {
          logger.error('Backlink autopilot cron error', { err: err.message });
        }
      },
      { timezone: config.cron.timezone }
    );
    tasks.push(blTask);
    logger.info('Scheduled backlink autopilot cron', {
      schedule: config.cron.backlinkAutopilotSchedule,
      timezone: config.cron.timezone,
    });
  }

  if (config.autonomous.communityRadarEnabled && cron.validate(config.autonomous.communityRadarSchedule)) {
    const radarTask = cron.schedule(
      config.autonomous.communityRadarSchedule,
      async () => {
        logger.info('Cron triggered: zero-ban Reddit community radar');
        try {
          const { runCommunityRadarForSite } = await import('../autonomous/radar.js');
          const targets = loadTargets();
          for (const [siteId, site] of Object.entries(targets.sites || {})) {
            await runCommunityRadarForSite({ store, site: { id: siteId, ...site } }).catch(() => {});
          }
        } catch (err) {
          logger.error('Community radar cron error', { err: err.message });
        }
      },
      { timezone: config.cron.timezone }
    );
    tasks.push(radarTask);
    logger.info('Scheduled community radar cron', { schedule: config.autonomous.communityRadarSchedule });
  }

  if (config.autonomous.seoHealEnabled && cron.validate(config.autonomous.seoHealSchedule)) {
    const healTask = cron.schedule(
      config.autonomous.seoHealSchedule,
      async () => {
        logger.info('Cron triggered: weekly self-healing SEO refresh');
        try {
          const { healSingleArticle } = await import('../autonomous/healer.js');
          const targets = loadTargets();
          for (const [siteId, site] of Object.entries(targets.sites || {})) {
            const oldest = store.listArticles({ siteId, state: 'published', limit: 50 }).slice(-1)[0];
            if (oldest) {
              await healSingleArticle({ store, site: { id: siteId, ...site }, articleId: oldest.id }).catch(() => {});
            }
          }
        } catch (err) {
          logger.error('Self-healing SEO cron error', { err: err.message });
        }
      },
      { timezone: config.cron.timezone }
    );
    tasks.push(healTask);
    logger.info('Scheduled self-healing SEO cron', { schedule: config.autonomous.seoHealSchedule });
  }

  return {
    stop() {
      for (const t of tasks) t.stop();
    },
  };
}
