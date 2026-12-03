import { Worker } from 'bullmq';
import { getSiteConfig } from '../config.js';
import { logger } from '../logger.js';
import { QUEUE_NAMES } from '../queues/index.js';
import { runFissionForArticle } from '../autonomous/fission.js';
import { runAutoSiloForArticle, healSingleArticle } from '../autonomous/healer.js';

export function startAutonomousWorkers({ connection, store }) {
  const fissionWorker = new Worker(
    QUEUE_NAMES.FISSION,
    async (job) => {
      const { articleId } = job.data;
      const row = store.getArticleById(Number(articleId));
      if (!row || !row.generated_json) return { skipped: true };
      const site = getSiteConfig(row.site_id);
      const article = JSON.parse(row.generated_json);
      const created = await runFissionForArticle({
        store,
        site,
        articleId: row.id,
        article,
        publishedUrl: row.published_url || site.domain,
      });
      logger.info('Event worker completed social-fission', { articleId, count: created.length });
      return { count: created.length };
    },
    { connection: connection.duplicate(), concurrency: 1 }
  );

  const healWorker = new Worker(
    QUEUE_NAMES.HEAL,
    async (job) => {
      const { action, articleId } = job.data;
      const row = store.getArticleById(Number(articleId));
      if (!row || !row.generated_json) return { skipped: true };
      const site = getSiteConfig(row.site_id);
      const article = JSON.parse(row.generated_json);

      if (action === 'auto_silo') {
        const res = await runAutoSiloForArticle({
          store,
          site,
          newArticleId: row.id,
          newArticle: article,
          publishedUrl: row.published_url || site.domain,
        });
        logger.info('Event worker completed auto-silo', { articleId, updated: res.updated });
        return res;
      }

      const res = await healSingleArticle({ store, site, articleId: row.id });
      logger.info('Event worker completed seo-heal', { articleId });
      return res;
    },
    { connection: connection.duplicate(), concurrency: 1 }
  );

  fissionWorker.on('failed', (job, err) => {
    logger.warn('social-fission worker failed', { jobId: job?.id, err: err.message });
  });
  healWorker.on('failed', (job, err) => {
    logger.warn('seo-heal worker failed', { jobId: job?.id, err: err.message });
  });

  return {
    async close() {
      await Promise.all([fissionWorker.close(), healWorker.close()]);
    },
  };
}
