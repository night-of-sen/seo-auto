import { Worker } from 'bullmq';
import { config, getSiteConfig } from '../config.js';
import { logger } from '../logger.js';
import { QUEUE_NAMES } from '../queues/index.js';
import { generateSeoArticle } from '../ai/client.js';
import { renderArticleHtml } from '../templates/renderer.js';
import { sendFailureAlert } from '../notify/notifier.js';
import { getSiteFirstPartyFacts, formatFirstPartyFactsForPrompt } from '../autonomous/gfhBridge.js';

export function startGenerateWorker({ connection, store, publishQueue }) {
  const worker = new Worker(
    QUEUE_NAMES.GENERATE,
    async (job) => {
      const { articleId, immediatePublish = false } = job.data;
      const row = store.getArticleById(articleId);
      if (!row) {
        throw new Error(`Article ${articleId} not found in SQLite`);
      }

      const site = getSiteConfig(row.site_id);
      const serpData = row.serp_json ? JSON.parse(row.serp_json) : {};
      const internalLinks = store.getRecentPublishedLinks(row.site_id, 8);
      const firstPartyFactsText = formatFirstPartyFactsForPrompt(
        getSiteFirstPartyFacts({ store, siteId: row.site_id })
      );

      store.updateState(articleId, 'generating', { error_message: null });
      logger.info('Generating SEO article', {
        articleId,
        siteId: row.site_id,
        keyword: row.keyword,
        styleProfile: site.style_profile,
        hasFirstPartyFacts: Boolean(firstPartyFactsText),
      });

      const { article, tokensUsed } = await generateSeoArticle({
        site,
        keyword: row.keyword,
        intent: row.intent,
        serpData,
        internalLinks,
        firstPartyFactsText,
      });

      const renderedHtml = renderArticleHtml({ article, site });

      // Drip-feed scheduling per site (can be bypassed with immediatePublish=true for smoke tests)
      let delayMs = 0;
      let scheduledIso = new Date().toISOString();
      if (!immediatePublish) {
        const slot = store.reserveDripPublishDelayMs(row.site_id, {
          dailyLimit: site.publish?.daily_limit || 10,
          dripIntervalMinutes: site.publish?.drip_interval_minutes || 60,
        });
        delayMs = slot.delayMs;
        scheduledIso = slot.scheduledIso;
      }

      store.updateState(articleId, 'queued_publish', {
        generated_json: JSON.stringify(article),
        rendered_html: renderedHtml,
        llm_tokens_used: tokensUsed,
        scheduled_publish_at: scheduledIso,
      });

      await publishQueue.add(
        'publish-article',
        { articleId, manualForce: Boolean(immediatePublish) },
        {
          jobId: `publish-${articleId}`,
          delay: delayMs,
        }
      );

      logger.info('Article generated and scheduled for publish', {
        articleId,
        siteId: row.site_id,
        delayMs,
        scheduledIso,
      });

      return { articleId, title: article.title, delayMs, scheduledIso };
    },
    {
      connection,
      concurrency: config.concurrency.generate,
    }
  );

  worker.on('failed', async (job, err) => {
    const articleId = job?.data?.articleId;
    const row = articleId ? store.getArticleById(articleId) : null;
    if (articleId) {
      store.updateState(articleId, 'failed_generate', { error_message: err.message });
    }
    logger.error('Generate job failed', { jobId: job?.id, articleId, err: err.message });

    if (job && job.attemptsMade >= (job.opts?.attempts || 1)) {
      await sendFailureAlert({
        stage: 'generate',
        siteId: row?.site_id,
        keyword: row?.keyword,
        articleId,
        errorMessage: err.message,
      }).catch(() => {});
    }
  });

  return worker;
}
