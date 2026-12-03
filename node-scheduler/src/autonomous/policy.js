import { config } from '../config.js';
import { isGscConfigured } from './gsc.js';
import { isSmtpConfigured } from '../backlinks/mailer.js';
import { getAvailableMediaProviders } from '../media/generator.js';

function detectArchetype(site = {}) {
  const blob = `${site.id || ''} ${site.name || ''} ${site.domain || ''} ${site.brand_voice || ''}`.toLowerCase();
  if (blob.includes('game') || blob.includes('synthplay')) return 'games';
  if (blob.includes('steel') || blob.includes('guoyu') || blob.includes('warehouse') || blob.includes('b2b')) return 'b2b_industrial';
  return 'saas_ai';
}

export function buildDefaultSitePolicy(site = {}) {
  const arch = detectArchetype(site);
  const isGames = arch === 'games';
  const isB2b = arch === 'b2b_industrial';

  return {
    image_strategy: 'unsplash', // unsplash | flux | openai | none
    auto_syndicate: true,
    auto_fission: true,
    auto_silo: true,
    auto_broken_email: false, // false = put in approval box, true = auto SMTP send
    auto_radar_to_pool: false,

    video: {
      mode: 'slideshow_tts', // slideshow_tts (default <$0.01) | ai_video_tts (Replicate/Runway) | script_only
      duration_seconds: 30, // 15 | 30 | 45 | 60
      aspect_ratio: '9:16', // 9:16 | 16:9
      voice: 'en-US-AndrewNeural',
      burn_subtitles: true,
    },

    channels: {
      x: {
        enabled: true,
        mode: 'approval', // auto_drip | approval | draft_only
        delay_minutes: 15,
        daily_cap: 5,
        hashtags: isGames ? '#HTML5Games #BrowserGames #IndieGames' : isB2b ? '#SteelStructure #IndustrialConstruction #Manufacturing' : '#AI #SEO #GEO',
      },
      linkedin: {
        enabled: !isGames,
        mode: 'approval',
        delay_minutes: 60,
        daily_cap: 3,
        hashtags: isB2b ? '#SteelWarehouse #PrefabBuildings #B2BManufacturing' : '#AISearch #SaaS #DigitalMarketing',
      },
      youtube_shorts: {
        enabled: true,
        mode: 'approval',
        delay_minutes: 90,
        daily_cap: 2,
        hashtags: isGames ? '#shorts #browsergames #gaming' : isB2b ? '#shorts #steelbuilding #construction' : '#shorts #aitools #tech',
      },
      tiktok: {
        enabled: isGames || !isB2b,
        mode: 'approval',
        delay_minutes: 120,
        daily_cap: 2,
        hashtags: isGames ? '#webgames #indiegames #fyp' : '#aitools #productivity #tech',
      },
      reddit: {
        enabled: true,
        mode: 'approval',
        delay_minutes: 180,
        daily_cap: 2,
        hashtags: isGames ? 'r/WebGames, r/playmygame, r/indiegaming' : isB2b ? 'r/Construction, r/smallbusiness, r/supplychain' : 'r/SEO, r/SaaS, r/Entrepreneur',
      },
    },
  };
}

export function mergeSitePolicy(site, saved = null) {
  const defaults = buildDefaultSitePolicy(site);
  if (!saved || typeof saved !== 'object') return defaults;

  const mergedChannels = {};
  for (const key of Object.keys(defaults.channels)) {
    mergedChannels[key] = {
      ...defaults.channels[key],
      ...(saved.channels?.[key] || {}),
    };
  }

  return {
    ...defaults,
    ...saved,
    video: {
      ...defaults.video,
      ...(saved.video || {}),
    },
    channels: mergedChannels,
  };
}

export function getPlatformCredentialStatus() {
  const media = getAvailableMediaProviders();
  return {
    x: Boolean(process.env.X_API_KEY && process.env.X_ACCESS_TOKEN),
    linkedin: Boolean(config.autonomous.linkedinAccessToken && config.autonomous.linkedinAuthorUrn),
    youtube_shorts: Boolean(process.env.YOUTUBE_REFRESH_TOKEN && process.env.YOUTUBE_CLIENT_ID),
    tiktok: Boolean(process.env.TIKTOK_ACCESS_TOKEN),
    reddit: Boolean(process.env.REDDIT_CLIENT_ID && process.env.REDDIT_REFRESH_TOKEN),
    social_webhook: Boolean(config.autonomous.socialWebhookUrl),
    gsc: isGscConfigured(),
    smtp: isSmtpConfigured(),
    flux_image: Boolean(media.image.find((p) => p.id === 'replicate_flux')?.configured),
    openai_image: Boolean(media.image.find((p) => p.id === 'openai')?.configured),
    ai_video: Boolean(media.video.find((p) => p.id !== 'mock' && p.configured)),
  };
}
