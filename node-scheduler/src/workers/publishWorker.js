import { Worker } from 'bullmq';
import { config, getSiteConfig } from '../config.js';
import { logger } from '../logger.js';
import { QUEUE_NAMES } from '../queues/index.js';
import { publishArticle } from '../publishers/index.js';

export function startPublishWorker({ connection, store }) {
  const worker = new Worker(
    QUEUE_NAMES.PUBLISH,
    async (job) => {
      const { articleId } = job.data;
      const row = store.getArticleById(articleId);
      if (!row) {
        throw new Error(`Article ${articleId} not found in SQLite`);
      }

      const site = getSiteConfig(row.site_id);
      const article = JSON.parse(row.generated_json);
      const renderedHtml = row.rendered_html;

      store.updateState(articleId, 'publishing', { error_message: null });
      logger.info('Publishing article', {
        articleId,
        siteId: row.site_id,
        type: site.type,
        status: row.publish_status,
      });

      const result = await publishArticle({
        site,
        article,
        renderedHtml,
        publishStatus: row.publish_status,
      });

      store.updateState(articleId, 'published', {
        remote_post_id: result.remotePostId,
        published_url: result.publishedUrl,
        published_at: new Date().toISOString(),
        error_message: null,
      });

      logger.info('Article published successfully', {
        articleId,
        siteId: row.site_id,
        publishedUrl: result.publishedUrl,
        mockMode: result.mockMode,
      });

      return result;
    },
    {
      connection,
      concurrency: config.concurrency.publish,
    }
  );

  worker.on('failed', (job, err) => {
    const articleId = job?.data?.articleId;
    if (articleId) {
      store.updateState(articleId, 'failed_publish', { error_message: err.message });
    }
    logger.error('Publish job failed', { jobId: job?.id, articleId, err: err.message });
  });

  return worker;
}
