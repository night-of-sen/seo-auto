import axios from 'axios';
import OpenAI from 'openai';
import { config } from '../config.js';
import { logger } from '../logger.js';

function detectSiteArchetype(site) {
  const blob = `${site.id || ''} ${site.name || ''} ${site.domain || ''} ${site.brand_voice || ''}`.toLowerCase();
  if (blob.includes('game') || blob.includes('synthplay')) return 'games';
  if (blob.includes('steel') || blob.includes('guoyu') || blob.includes('warehouse') || blob.includes('b2b')) return 'b2b_industrial';
  return 'saas_ai';
}

/**
 * Split a long-form article into 3 tailored social/video assets via DeepSeek JSON mode:
 * - x_thread (3-5 punchy tweets with hooks + link)
 * - linkedin (B2B / industry insight post + link)
 * - video_script (30s Shorts/TikTok storyboard + voiceover)
 */
export async function generateSocialFissions({ site, article, publishedUrl }) {
  const url = publishedUrl || site.domain;
  const title = article.title || article.focus_keyword || site.name;
  const bullets = (article.summary_bullets || []).join('\n- ');
  const archetype = detectSiteArchetype(site);

  if (config.mockMode || !config.llm.apiKey) {
    return {
      x_thread: `1/ Most people overlook the biggest factor in ${title}. Here is what 2026 benchmarks actually show 🧵👇\n\n2/ Key takeaways:\n- ${bullets || 'Data-backed insights & practical specs'}\n\n3/ Full breakdown with interactive specs & FAQ here: ${url}`,
      linkedin: `We just published a comprehensive 2026 breakdown on "${title}" at ${site.name}.\n\nKey engineering & market takeaways:\n- ${bullets || 'Actionable benchmarks for decision makers'}\n\nRead the complete guide here: ${url}\n\n#SEO #IndustryInsights`,
      video_script: `[0-5s Hook | Visual: Bold kinetic text on clean dark background]\nVO: "Still guessing about ${title}? Here are the real 2026 numbers in 30 seconds."\n\n[5-22s Core Value | Visual: Split-screen benchmark chart & close-up B-roll]\nVO: "${(article.meta_description || title).slice(0, 180)}"\n\n[22-30s CTA | Visual: Clean brand card for ${site.name}]\nVO: "Check the full free guide at ${site.domain} — link in bio."`,
    };
  }

  const client = new OpenAI({ apiKey: config.llm.apiKey, baseURL: config.llm.baseUrl });
  const toneHint =
    archetype === 'games'
      ? 'Playful, energetic gamer voice suitable for X and TikTok/YouTube Shorts.'
      : archetype === 'b2b_industrial'
      ? 'Authoritative B2B manufacturing & engineering voice suitable for LinkedIn procurement managers and X.'
      : 'Sharp, data-driven SaaS/AI founder voice suitable for X tech threads and LinkedIn.';

  const completion = await client.chat.completions.create({
    model: config.llm.model,
    temperature: 0.55,
    max_tokens: 1400,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content: `You are an omni-channel content strategist for "${site.name}" (${site.domain}).
Tone: ${toneHint}
Transform the article summary into 3 ready-to-publish assets. Every asset MUST naturally include the target URL (${url}).
Return ONLY raw JSON with exact keys:
{
  "x_thread": "A 4-tweet numbered thread (1/ ... 2/ ... 3/ ... 4/ ...) with strong hook and CTA link",
  "linkedin": "A 150-220 word LinkedIn post with crisp bullet takeaways, 3 hashtags, and CTA link",
  "video_script": "A 30-second TikTok/Shorts storyboard with [timestamp | Visual] and VO lines"
}`,
      },
      {
        role: 'user',
        content: JSON.stringify({
          title,
          meta_description: article.meta_description || '',
          summary_bullets: article.summary_bullets || [],
          url,
        }),
      },
    ],
  });

  const raw = (completion.choices?.[0]?.message?.content || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '');
  const parsed = JSON.parse(raw);

  return {
    x_thread: String(parsed.x_thread || ''),
    linkedin: String(parsed.linkedin || ''),
    video_script: String(parsed.video_script || ''),
  };
}

/**
 * Optional official API / Webhook push for generated social assets.
 */
async function tryAutoPushSocial({ store, platform, content, title, targetUrl, site }) {
  if (config.mockMode) return { status: 'draft', publishedUrl: '' };

  const sc = store && site?.id ? store.getSiteCredentials(site.id) : {};
  const liToken = sc.linkedin_access_token || config.autonomous.linkedinAccessToken;
  const liUrn = sc.linkedin_author_urn || config.autonomous.linkedinAuthorUrn;
  const webhookUrl = sc.social_webhook_url || config.autonomous.socialWebhookUrl;

  // 1. Official LinkedIn Posts API (per-site credentials first)
  if (platform === 'linkedin' && liToken && liUrn) {
    try {
      const resp = await axios.post(
        'https://api.linkedin.com/v2/ugcPosts',
        {
          author: liUrn,
          lifecycleState: 'PUBLISHED',
          specificContent: {
            'com.linkedin.ugc.ShareContent': {
              shareCommentary: { text: content },
              shareMediaCategory: 'NONE',
            },
          },
          visibility: { 'com.linkedin.ugc.MemberNetworkVisibility': 'PUBLIC' },
        },
        {
          headers: {
            Authorization: `Bearer ${liToken}`,
            'X-Restli-Protocol-Version': '2.0.0',
            'Content-Type': 'application/json',
          },
          timeout: 15_000,
        }
      );
      return { status: 'published', publishedUrl: resp.headers?.['x-restli-id'] ? `https://www.linkedin.com/feed/update/${resp.headers['x-restli-id']}` : '' };
    } catch (err) {
      logger.warn('LinkedIn auto-push failed, saved as draft', { siteId: site?.id, err: err.message });
    }
  }

  // 2. Per-site Client Social Bridge Webhook (Make.com / Zapier / Buffer / Late / Upload-Post)
  if (webhookUrl) {
    try {
      await axios.post(
        webhookUrl,
        {
          site_id: site.id,
          profile_key: sc.aggregator_profile_key || '',
          platform,
          title,
          content,
          target_url: targetUrl,
        },
        { timeout: 10_000 }
      );
      return { status: 'published', publishedUrl: '' };
    } catch (err) {
      logger.warn('Social webhook push failed, saved as draft', { siteId: site?.id, platform, err: err.message });
    }
  }

  return { status: 'draft', publishedUrl: '' };
}

/**
 * Run 1-to-N fission for an article, persist all 3 assets to SQLite, and auto-push if configured.
 */
export async function runFissionForArticle({ store, site, articleId, article, publishedUrl }) {
  const generated = await generateSocialFissions({ site, article, publishedUrl });
  const title = article.title || article.focus_keyword || '';
  const saved = [];

  for (const platform of ['x_thread', 'linkedin', 'video_script']) {
    const content = generated[platform];
    if (!content) continue;
    const pushRes = await tryAutoPushSocial({
      store,
      platform,
      content,
      title,
      targetUrl: publishedUrl || site.domain,
      site,
    });
    const row = store.createSocialFission({
      siteId: site.id,
      articleId: articleId ? Number(articleId) : null,
      platform,
      title,
      content,
      targetUrl: publishedUrl || site.domain,
      status: pushRes.status,
      publishedUrl: pushRes.publishedUrl,
    });
    saved.push(row);
  }

  return saved;
}
