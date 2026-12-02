import axios from 'axios';
import { config } from '../config.js';
import { logger } from '../logger.js';

async function sendTelegram(text) {
  const { telegramBotToken, telegramChatId } = config.notify;
  if (!telegramBotToken || !telegramChatId) return false;

  await axios.post(
    `https://api.telegram.org/bot${telegramBotToken}/sendMessage`,
    {
      chat_id: telegramChatId,
      text,
      disable_web_page_preview: true,
    },
    { timeout: 10_000 }
  );
  return true;
}

async function sendFeishu(title, text) {
  const { feishuWebhookUrl } = config.notify;
  if (!feishuWebhookUrl) return false;

  await axios.post(
    feishuWebhookUrl,
    {
      msg_type: 'post',
      content: {
        post: {
          zh_cn: {
            title,
            content: [[{ tag: 'text', text }]],
          },
        },
      },
    },
    { timeout: 10_000 }
  );
  return true;
}

export async function sendNotification({ title, body }) {
  const fullText = `${title}\n\n${body}`;
  const hasChannel = Boolean(
    (config.notify.telegramBotToken && config.notify.telegramChatId) ||
      config.notify.feishuWebhookUrl
  );

  if (!hasChannel) {
    logger.info('Notification (no channel configured — logged locally)', { title, body });
    return { delivered: false, channels: [] };
  }

  const deliveredChannels = [];
  const errors = [];

  try {
    if (await sendTelegram(fullText)) deliveredChannels.push('telegram');
  } catch (err) {
    errors.push(`telegram: ${err.message}`);
  }

  try {
    if (await sendFeishu(title, body)) deliveredChannels.push('feishu');
  } catch (err) {
    errors.push(`feishu: ${err.message}`);
  }

  if (errors.length) {
    logger.warn('Notification delivery had partial errors', { errors, deliveredChannels });
  }
  return { delivered: deliveredChannels.length > 0, channels: deliveredChannels, errors };
}

export async function sendFailureAlert({ stage, siteId, keyword, articleId, errorMessage }) {
  return sendNotification({
    title: `⚠️ [SEO Matrix] 任务失败告警 (${stage})`,
    body: [
      `站点: ${siteId || 'unknown'}`,
      `文章 ID: ${articleId ?? 'N/A'}`,
      `关键词: ${keyword || 'N/A'}`,
      `阶段: ${stage}`,
      `错误: ${errorMessage}`,
    ].join('\n'),
  });
}

export function formatDailyReport(summary) {
  const siteLines = (summary.last24hBySite || []).length
    ? summary.last24hBySite
        .map((r) => `- ${r.site_id}: 已发布 ${r.published} 篇 | 失败 ${r.failed} 篇 | 排队中 ${r.pending} 篇`)
        .join('\n')
    : '- 过去 24 小时暂无新增任务';

  return {
    title: `📊 [SEO Matrix] 每日自动化战报 (${summary.mockMode ? 'MOCK' : 'LIVE'})`,
    body: [
      `过去 24 小时分站点表现：`,
      siteLines,
      ``,
      `累计总计：`,
      `- 累计文章数: ${summary.totals.total_articles}`,
      `- 累计已发布: ${summary.totals.total_published}`,
      `- 累计 SERP 费用: $${Number(summary.totals.total_scrape_cost_usd || 0).toFixed(4)}`,
      `- 累计 LLM Tokens: ${summary.totals.total_llm_tokens || 0}`,
    ].join('\n'),
  };
}
