import { Worker } from 'bullmq';
import axios from 'axios';
import { config, getSiteConfig } from '../config.js';
import { logger } from '../logger.js';
import { QUEUE_NAMES } from '../queues/index.js';

export function startScrapeWorker({ connection, store, generateQueue }) {
  const worker = new Worker(
    QUEUE_NAMES.SCRAPE,
    async (job) => {
      const { articleId, immediatePublish = false } = job.data;
      const row = store.getArticleById(articleId);
      if (!row) {
        throw new Error(`Article ${articleId} not found in SQLite`);
      }

      const site = getSiteConfig(row.site_id);
      store.updateState(articleId, 'scraping', { error_message: null });

      logger.info('Scraping SERP', { articleId, siteId: row.site_id, keyword: row.keyword });

      const resp = await axios.post(
        `${config.scraperUrl}/scrape`,
        {
          keyword: row.keyword,
          language_code: site.language || 'en',
          mock: config.mockMode,
        },
        { timeout: 45_000 }
      );

      const serpData = resp.data;
      store.updateState(articleId, 'queued_generate', {
        serp_json: JSON.stringify(serpData),
        scrape_cost_usd: Number(serpData.cost_usd || 0),
      });

      await generateQueue.add(
        'generate-article',
        { articleId, immediatePublish },
        { jobId: `generate-${articleId}` }
      );

      return { articleId, competitors: serpData.competitors?.length || 0 };
    },
    {
      connection,
      concurrency: config.concurrency.scrape,
    }
  );

  worker.on('failed', (job, err) => {
    const articleId = job?.data?.articleId;
    if (articleId) {
      store.updateState(articleId, 'failed_scrape', { error_message: err.message });
    }
    logger.error('Scrape job failed', { jobId: job?.id, articleId, err: err.message });
  });

  return worker;
}
