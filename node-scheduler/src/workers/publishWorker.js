import { Worker } from 'bullmq';
import { config, getSiteConfig } from '../config.js';
import { logger } from '../logger.js';
import { QUEUE_NAMES } from '../queues/index.js';
import { publishArticle } from '../publishers/index.js';
import { fetchFeaturedImage } from '../media/images.js';
import { generateAiImage } from '../media/generator.js';
import { submitToIndexNow } from '../indexing/indexnow.js';
import { sendFailureAlert, sendNotification } from '../notify/notifier.js';
import { renderArticleHtml, injectInlineImage } from '../templates/renderer.js';
import { autoSyndicateArticle } from '../backlinks/syndicator.js';
import { pingBacklinkUrls } from '../backlinks/indexer.js';
import { generateBrokenLinkEmail } from '../backlinks/outreachAi.js';
import { isSmtpConfigured, sendOutreachEmail } from '../backlinks/mailer.js';
import { mergeSitePolicy } from '../autonomous/policy.js';
import { notifyGfhPublished } from '../autonomous/gfhBridge.js';

async function resolveArticleImage({ policy, article, keyword, site }) {
  const strategy = policy?.image_strategy || 'unsplash';
  if (strategy === 'none') return null;

  if (strategy === 'flux' || strategy === 'openai') {
    const provider = strategy === 'flux' ? 'replicate_flux' : 'openai';
    try {
      const prompt = `Clean editorial hero photograph for article titled "${article.title || keyword}", professional industry photography, sharp focus, 16:9 composition, no text overlay`;
      const aiRes = await generateAiImage({ provider, prompt, size: '1792x1024' });
      if (aiRes?.assetUrl) {
        return {
          url: aiRes.assetUrl,
          alt: article.title || keyword,
          credit: `AI Editorial Visual (${provider})`,
        };
      }
    } catch (err) {
      logger.warn('AI image generation failed on publish, falling back to Unsplash', {
        strategy,
        err: err.message,
      });
    }
  }

  return fetchFeaturedImage({ keyword: article.focus_keyword || keyword, site });
}

export function startPublishWorker({ connection, store, publishQueue = null, fissionQueue = null, healQueue = null }) {
  const worker = new Worker(
    QUEUE_NAMES.PUBLISH,
    async (job) => {
      const { articleId, manualForce = false } = job.data;
      const row = store.getArticleById(articleId);
      if (!row) {
        throw new Error(`Article ${articleId} not found in SQLite`);
      }

      const site = getSiteConfig(row.site_id);

      // Hard publish-time rate-limit enforcement (skipped ONLY when user explicitly triggers manualForce)
      if (!manualForce && publishQueue) {
        const rate = store.checkPublishRateLimit(row.site_id, {
          dailyLimit: site.publish?.daily_limit || 10,
          dripIntervalMinutes: site.publish?.drip_interval_minutes || 60,
        });
        if (!rate.allowed) {
          store.updateState(articleId, 'queued_publish', {
            scheduled_publish_at: rate.nextSlotIso,
            error_message: null,
          });
          await publishQueue.add(
            'publish-article',
            { articleId, manualForce: false },
            {
              jobId: `publish-${articleId}-defer-${Date.now()}`,
              delay: Math.max(60_000, rate.waitMs),
            }
          );
          logger.info('Deferred publish to enforce live daily_limit / drip_interval', {
            articleId,
            siteId: row.site_id,
            reason: rate.reason,
            nextSlotIso: rate.nextSlotIso,
          });
          return { deferred: true, reason: rate.reason, nextSlotIso: rate.nextSlotIso };
        }
      }

      const policy = mergeSitePolicy(site, store.getSitePolicy(site.id));
      const article = JSON.parse(row.generated_json);

      store.updateState(articleId, 'publishing', { error_message: null });
      logger.info('Publishing article', {
        articleId,
        siteId: row.site_id,
        type: site.type,
        status: row.publish_status,
        imageStrategy: policy.image_strategy,
      });

      // Step 1: Resolve featured image based on per-site image_strategy (Unsplash / Flux AI / OpenAI / none)
      const featuredImage = await resolveArticleImage({
        policy,
        article,
        keyword: row.keyword,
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
      const isLivePublish = (result.status || row.publish_status) === 'publish' && Boolean(result.publishedUrl);
      if (isLivePublish) {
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

      // Step 4: Auto-Syndicate Tier-1 Backlinks + Ping Indexing (controlled by site policy + global flag)
      let backlinkSummary = null;
      if (isLivePublish && config.backlinks.autoSyndicateOnPublish && policy.auto_syndicate) {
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
        } catch (blErr) {
          logger.warn('Auto-syndication failed (non-blocking)', { articleId, err: blErr.message });
        }
      }

      // Step 5 & 6: Emit Event-Driven BullMQ jobs for Social Fission & Auto-Silo (respecting per-site policy)
      if (isLivePublish && config.autonomous.autoFissionOnPublish && policy.auto_fission && fissionQueue) {
        await fissionQueue.add('article-fission', { articleId }, { jobId: `fission-${articleId}-${Date.now()}` }).catch(() => {});
      }
      if (isLivePublish && config.autonomous.autoSiloOnPublish && policy.auto_silo && healQueue) {
        await healQueue.add('auto-silo', { action: 'auto_silo', articleId }, { jobId: `silo-${articleId}-${Date.now()}` }).catch(() => {});
      }

      // Step 6B: Notify Global Fact Hub to schedule 7-day AI citation retest (non-blocking)
      if (isLivePublish) {
        await notifyGfhPublished({
          store,
          site,
          publishedUrl: result.publishedUrl,
          slug: article.slug || '',
          actionType: 'create_article',
          buyerQuestion: row.keyword,
          changedSummary: `Published 2026 AI-ready article "${article.title || row.keyword}"`,
          retestDays: 7,
        }).catch(() => {});
      }

      // Step 7 (Cross-Module Chain #2): Callback any Broken-Link Replacement Tasks waiting on this article!
      if (isLivePublish) {
        try {
          const brokenTasks = store.getBrokenLinkTasksByArticleId(articleId);
          for (const task of brokenTasks) {
            if (task.status !== 'awaiting_article') continue;
            const draft = await generateBrokenLinkEmail({
              site,
              pageUrl: task.source_page,
              brokenUrl: task.broken_url,
              anchorText: task.anchor_text || row.keyword,
              replacementUrl: result.publishedUrl,
            });
            let nextStatus = 'ready_to_send';
            if (policy.auto_broken_email && isSmtpConfigured() && task.contact_email) {
              try {
                await sendOutreachEmail({
                  to: task.contact_email,
                  subject: draft.subject,
                  body: draft.body,
                });
                nextStatus = 'sent';
              } catch (mailErr) {
                logger.warn('Auto broken-link email send failed, left in approval queue', { taskId: task.id, err: mailErr.message });
              }
            }
            store.updateBrokenLinkTask(task.id, {
              emailSubject: draft.subject,
              emailBody: draft.body,
              status: nextStatus,
            });
            await sendNotification({
              title: `🔗 [死链替代文已上线] ${site.id} · ${nextStatus === 'sent' ? '已自动发提醒信' : '提醒信已就绪待发送'}`,
              body: `替代文：${result.publishedUrl}\n目标死链页：${task.source_page}\n收件邮箱：${task.contact_email || '(待填)'}`,
            }).catch(() => {});
          }
        } catch (btErr) {
          logger.warn('Broken-link callback failed (non-blocking)', { articleId, err: btErr.message });
        }
      }

      // Step 8 (Cross-Module Chain #1): Callback any Community Radar Leads waiting on this article!
      if (isLivePublish) {
        try {
          const linkedLeads = store.getLeadsByArticleId(articleId);
          for (const ld of linkedLeads) {
            const upgradedReply = `${ld.suggested_reply || ''}\n\n(Update: We also just published a detailed 2026 breakdown specifically answering this question here: ${result.publishedUrl})`.trim();
            store.updateLeadReply(ld.id, upgradedReply, 'ready_with_article');
            await sendNotification({
              title: `📡 [买方提问解答文已上线] ${site.id}`,
              body: `原帖：${ld.title}\n直达：${ld.post_url}\n精准解答文：${result.publishedUrl}\n\n💬 已自动把文章链接写入拟人回复草稿，前往 Tab 5 即可直接回复！`,
            }).catch(() => {});
          }
        } catch (ldErr) {
          logger.warn('Community lead callback failed (non-blocking)', { articleId, err: ldErr.message });
        }
      }

      logger.info('Article published successfully', {
        articleId,
        siteId: row.site_id,
        publishedUrl: result.publishedUrl,
        featuredImage: Boolean(featuredImage?.url),
        indexedStatus: indexResult.status,
        autoBacklinks: backlinkSummary?.succeeded || 0,
        mockMode: result.mockMode,
      });

      return { ...result, indexedStatus: indexResult.status, autoBacklinks: backlinkSummary?.succeeded || 0 };
    },
    {
      connection,
      concurrency: 1,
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
