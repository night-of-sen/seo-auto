import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config();

function interpolateEnv(value) {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Z0-9_]+)\}/gi, (_, key) => process.env[key] ?? '');
  }
  if (Array.isArray(value)) {
    return value.map(interpolateEnv);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, interpolateEnv(v)])
    );
  }
  return value;
}

export const config = {
  mockMode: (process.env.MOCK_MODE ?? 'true').toLowerCase() === 'true',
  port: Number(process.env.PORT || 3100),
  adminUser: process.env.ADMIN_USER || 'admin',
  adminPassword: process.env.ADMIN_PASSWORD || 'change_me_to_a_strong_password',
  apiBearerToken: process.env.API_BEARER_TOKEN || 'change_me_to_a_random_32char_token',

  redis: {
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: Number(process.env.REDIS_PORT || 6379),
    password: process.env.REDIS_PASSWORD || undefined,
  },

  scraperUrl: (process.env.SCRAPER_URL || 'http://127.0.0.1:8000').replace(/\/$/, ''),
  sqlitePath: process.env.SQLITE_PATH || path.resolve('./data/seo.db'),
  targetsConfigPath:
    process.env.TARGETS_CONFIG_PATH || path.resolve('../config/targets.example.json'),

  concurrency: {
    scrape: Number(process.env.SCRAPE_CONCURRENCY || 2),
    generate: Number(process.env.GENERATE_CONCURRENCY || 2),
    publish: Number(process.env.PUBLISH_CONCURRENCY || 2),
  },

  llm: {
    baseUrl: process.env.LLM_BASE_URL || 'https://api.deepseek.com/v1',
    apiKey: process.env.LLM_API_KEY || '',
    model: process.env.LLM_MODEL || 'deepseek-chat',
    temperature: Number(process.env.LLM_TEMPERATURE || 0.4),
    maxTokens: Number(process.env.LLM_MAX_TOKENS || 4096),
  },

  media: {
    provider: process.env.IMAGE_PROVIDER || 'pexels', // pexels | unsplash | none
    pexelsApiKey: process.env.PEXELS_API_KEY || '',
    unsplashAccessKey: process.env.UNSPLASH_ACCESS_KEY || '',
    // AI Image Generation providers
    openaiImageBaseUrl: process.env.IMAGE_GEN_OPENAI_BASE_URL || 'https://api.openai.com/v1',
    openaiImageApiKey: process.env.IMAGE_GEN_OPENAI_API_KEY || '',
    openaiImageModel: process.env.IMAGE_GEN_OPENAI_MODEL || 'gpt-image-1',
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    geminiImageModel: process.env.GEMINI_IMAGE_MODEL || 'imagen-3.0-generate-002',
    replicateApiToken: process.env.REPLICATE_API_TOKEN || '',
    replicateImageModel: process.env.REPLICATE_IMAGE_MODEL || 'black-forest-labs/flux-schnell',
    // AI Video Generation providers
    replicateVideoModel: process.env.REPLICATE_VIDEO_MODEL || 'minimax/video-01',
    runwayApiKey: process.env.RUNWAY_API_KEY || '',
    customVideoUrl: process.env.VIDEO_GEN_CUSTOM_URL || '',
    customVideoApiKey: process.env.VIDEO_GEN_CUSTOM_API_KEY || '',
  },

  notify: {
    telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
    telegramChatId: process.env.TELEGRAM_CHAT_ID || '',
    feishuWebhookUrl: process.env.FEISHU_WEBHOOK_URL || '',
  },

  cron: {
    timezone: process.env.CRON_TIMEZONE || 'UTC',
    autoFeedEnabled: (process.env.AUTO_FEED_ENABLED ?? 'false').toLowerCase() === 'true',
    autoFeedSchedule: process.env.AUTO_FEED_CRON || '0 3 * * *',
    dailyReportEnabled: (process.env.DAILY_REPORT_ENABLED ?? 'true').toLowerCase() === 'true',
    dailyReportSchedule: process.env.DAILY_REPORT_CRON || '0 8 * * *',
    backlinkAutopilotEnabled: (process.env.BACKLINK_AUTOPILOT_ENABLED ?? 'true').toLowerCase() === 'true',
    backlinkAutopilotSchedule: process.env.BACKLINK_AUTOPILOT_CRON || '30 3 * * *',
  },

  backlinks: {
    autoSyndicateOnPublish: (process.env.AUTO_SYNDICATE_ON_PUBLISH ?? 'true').toLowerCase() === 'true',
    devtoApiKey: process.env.DEVTO_API_KEY || '',
    hashnodeApiKey: process.env.HASHNODE_API_KEY || '',
    hashnodePublicationId: process.env.HASHNODE_PUBLICATION_ID || '',
    telegraphAccessToken: process.env.TELEGRAPH_ACCESS_TOKEN || '',
    githubGistToken: process.env.GITHUB_GIST_TOKEN || '',
    mediumToken: process.env.MEDIUM_INTEGRATION_TOKEN || '',
    wpcomAccessToken: process.env.WPCOM_ACCESS_TOKEN || '',
    wpcomSiteDomain: process.env.WPCOM_SITE_DOMAIN || '',
    bloggerAccessToken: process.env.BLOGGER_ACCESS_TOKEN || '',
    bloggerBlogId: process.env.BLOGGER_BLOG_ID || '',
    smtpHost: process.env.SMTP_HOST || '',
    smtpPort: Number(process.env.SMTP_PORT || 587),
    smtpUser: process.env.SMTP_USER || '',
    smtpPass: process.env.SMTP_PASS || '',
    smtpFrom: process.env.SMTP_FROM || '',
  },

  autonomous: {
    autoFissionOnPublish: (process.env.AUTO_FISSION_ON_PUBLISH ?? 'true').toLowerCase() === 'true',
    autoSiloOnPublish: (process.env.AUTO_SILO_ON_PUBLISH ?? 'true').toLowerCase() === 'true',
    communityRadarEnabled: (process.env.COMMUNITY_RADAR_ENABLED ?? 'true').toLowerCase() === 'true',
    communityRadarSchedule: process.env.COMMUNITY_RADAR_CRON || '0 */6 * * *',
    seoHealEnabled: (process.env.SEO_HEAL_ENABLED ?? 'false').toLowerCase() === 'true',
    seoHealSchedule: process.env.SEO_HEAL_CRON || '0 4 * * 0',
    linkedinAccessToken: process.env.LINKEDIN_ACCESS_TOKEN || '',
    linkedinAuthorUrn: process.env.LINKEDIN_AUTHOR_URN || '',
    socialWebhookUrl: process.env.SOCIAL_WEBHOOK_URL || '',
    gscClientEmail: process.env.GSC_CLIENT_EMAIL || '',
    gscPrivateKey: process.env.GSC_PRIVATE_KEY || '',
    gfhBridgeBaseUrl: process.env.GFH_BRIDGE_BASE_URL || 'https://app.globalfacthub.com',
    gfhBridgeToken: process.env.GFH_BRIDGE_TOKEN || process.env.SEO_BRIDGE_TOKEN || process.env.SEO_INGEST_TOKEN || '',
  },
};

let dynamicSiteStore = null;

export function setSiteStore(store) {
  dynamicSiteStore = store;
}

export function loadTargets() {
  let fileTargets = { sites: {} };
  let filePath = config.targetsConfigPath;
  if (!fs.existsSync(filePath)) {
    const fallback = path.resolve(path.dirname(filePath), 'targets.example.json');
    if (fs.existsSync(fallback)) {
      filePath = fallback;
    } else {
      filePath = null;
    }
  }

  if (filePath) {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    fileTargets = interpolateEnv(raw);
  }

  const dynamicSites = dynamicSiteStore ? interpolateEnv(dynamicSiteStore.listDynamicSites()) : {};
  return {
    sites: {
      ...(fileTargets.sites || {}),
      ...dynamicSites,
    },
  };
}

export function getSiteConfig(siteId) {
  const targets = loadTargets();
  const site = targets.sites?.[siteId];
  if (!site) {
    throw new Error(`Unknown site_id "${siteId}". Available: ${Object.keys(targets.sites || {}).join(', ')}`);
  }
  return { id: siteId, ...site };
}
