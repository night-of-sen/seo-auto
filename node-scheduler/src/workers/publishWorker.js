import { Worker } from 'bullmq';
import { config, getSiteConfig } from '../config.js';
import { logger } from '../logger.js';
import { QUEUE_NAMES } from '../queues/index.js';
import { publishArticle } from '../publishers/index.js';
import { fetchFeaturedImage } from '../media/images.js';
import { submitToIndexNow } from '../indexing/indexnow.js';
import { sendFailureAlert } from '../notify/notifier.js';
import { renderArticleHtml, injectInlineImage } from '../templates/renderer.js';
import { autoSyndicateArticle } from '../backlinks/syndicator.js';
import { pingBacklinkUrls } from '../backlinks/indexer.js';
import { runFissionForArticle } from '../autonomous/fission.js';
import { runAutoSiloForArticle } from '../autonomous/healer.js';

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

      store.updateState(articleId, 'publishing', { error_message: null });
      logger.info('Publishing article', {
        articleId,
        siteId: row.site_id,
        type: site.type,
        status: row.publish_status,
      });

      // Step 1: Fetch featured image (non-blocking if unavailable)
      const featuredImage = await fetchFeaturedImage({
        keyword: article.focus_keyword || row.keyword,
        site,
      });

      // Always re-render with the latest site style_profile before publishing
      const freshHtml = renderArticleHtml({ article, site });
      const renderedHtml = injectInlineImage(freshHtml, featuredImage, site.style_profile);

      // Step 2: Publish to WordPress or SaaS Webhook
      const result = await publishArticle({
        site,
        article,
        renderedHtml,
        publishStatus: row.publish_status,
        featuredImage,
      });

      // Step 3: Submit to IndexNow if live-published (non-blocking)
      let indexResult = { status: 'skipped' };
      if ((result.status || row.publish_status) === 'publish' && result.publishedUrl) {
        indexResult = await submitToIndexNow({
          site,
          publishedUrl: result.publishedUrl,
        });
      }

      store.updateState(articleId, 'published', {
        rendered_html: renderedHtml,
        remote_post_id: result.remotePostId,
        published_url: result.publishedUrl,
        featured_image_url: featuredImage?.url || null,
        indexed_status: indexResult.status,
        indexed_at:
          indexResult.status === 'submitted' || indexResult.status === 'mock_submitted'
            ? new Date().toISOString()
            : null,
        published_at: new Date().toISOString(),
        error_message: null,
      });

      // Step 4: Auto-Syndicate Tier-1 Backlinks + Ping Indexing (strictly non-blocking)
      let backlinkSummary = null;
      if (
        config.backlinks.autoSyndicateOnPublish &&
        (result.status || row.publish_status) === 'publish' &&
        result.publishedUrl
      ) {
        try {
          const summary = [
            article.meta_description,
            ...(article.summary_bullets || []).map((b) => `• ${b}`),
          ]
            .filter(Boolean)
            .join('\n\n');
          backlinkSummary = await autoSyndicateArticle({
            store,
            site,
            articleId,
            title: article.title || row.keyword,
            summary: summary || article.title || row.keyword,
            targetUrl: result.publishedUrl,
            anchorText: article.focus_keyword || row.keyword,
            tags: article.tags || [],
            pingFn: pingBacklinkUrls,
          });
          logger.info('Auto-syndicated Tier-1 backlinks for published article', {
            articleId,
            siteId: row.site_id,
            succeeded: backlinkSummary.succeeded,
            attempted: backlinkSummary.attempted,
            pinged: backlinkSummary.pinged,
          });
        } catch (blErr) {
          logger.warn('Auto-syndication failed (non-blocking)', { articleId, err: blErr.message });
        }
      }

      // Step 5: Auto 1-to-N Social Content Fission (non-blocking)
      let fissionsCount = 0;
      if (
        config.autonomous.autoFissionOnPublish &&
        (result.status || row.publish_status) === 'publish' &&
        result.publishedUrl
      ) {
        try {
          const created = await runFissionForArticle({
            store,
            site,
            articleId,
            article,
            publishedUrl: result.publishedUrl,
          });
          fissionsCount = created.length;
        } catch (fErr) {
          logger.warn('Auto-fission failed (non-blocking)', { articleId, err: fErr.message });
        }
      }

      // Step 6: Auto-Silo Internal Linking into up to 3 older same-site articles (non-blocking)
      let siloUpdated = 0;
      if (
        config.autonomous.autoSiloOnPublish &&
        (result.status || row.publish_status) === 'publish' &&
        result.publishedUrl
      ) {
        try {
          const siloRes = await runAutoSiloForArticle({
            store,
            site,
            newArticleId: articleId,
            newArticle: article,
            publishedUrl: result.publishedUrl,
          });
          siloUpdated = siloRes.updated || 0;
        } catch (sErr) {
          logger.warn('Auto-silo failed (non-blocking)', { articleId, err: sErr.message });
        }
      }

      logger.info('Article published successfully', {
        articleId,
        siteId: row.site_id,
        publishedUrl: result.publishedUrl,
        featuredImage: Boolean(featuredImage?.url),
        indexedStatus: indexResult.status,
        autoBacklinks: backlinkSummary?.succeeded || 0,
        fissionsCount,
        siloUpdated,
        mockMode: result.mockMode,
      });

      return { ...result, indexedStatus: indexResult.status, autoBacklinks: backlinkSummary?.succeeded || 0, fissionsCount, siloUpdated };
    },
    {
      connection,
      concurrency: config.concurrency.publish,
    }
  );

  worker.on('failed', async (job, err) => {
    const articleId = job?.data?.articleId;
    const row = articleId ? store.getArticleById(articleId) : null;
    if (articleId) {
      store.updateState(articleId, 'failed_publish', { error_message: err.message });
    }
    logger.error('Publish job failed', { jobId: job?.id, articleId, err: err.message });

    if (job && job.attemptsMade >= (job.opts?.attempts || 1)) {
      await sendFailureAlert({
        stage: 'publish',
        siteId: row?.site_id,
        keyword: row?.keyword,
        articleId,
        errorMessage: err.message,
      }).catch(() => {});
    }
  });

  return worker;
}
