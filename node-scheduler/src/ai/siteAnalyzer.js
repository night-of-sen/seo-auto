import OpenAI from 'openai';
import { z } from 'zod';
import { config } from '../config.js';

const AnalyzedProfileSchema = z.object({
  name: z.string().min(2).max(120),
  style_profile: z.enum(['b2b-industrial', 'saas-dense']),
  image_fallback_query: z.string().min(3).max(150),
  brand_voice: z.string().min(20).max(1200),
  seed_keywords: z.array(z.string().min(2)).min(3).max(10),
  cta: z.object({
    heading: z.string().min(5).max(200),
    description: z.string().min(10).max(500),
    button_text: z.string().min(2).max(60),
    button_url: z.string().url(),
  }),
});

function deriveSiteId(domain) {
  const host = new URL(domain).hostname.replace(/^www\./, '');
  return host.split('.')[0].toLowerCase().replace(/[^a-z0-9_-]/g, '');
}

function buildMockProfile(snapshot) {
  const base = snapshot.domain.replace(/\/$/, '');
  const isB2b = snapshot.is_wordpress || /steel|struct|factory|industrial|metal/i.test(snapshot.title + ' ' + snapshot.excerpt);

  if (isB2b) {
    return {
      name: snapshot.title.split('|')[0].split('-')[0].trim().slice(0, 60) || 'Industrial Site',
      style_profile: 'b2b-industrial',
      image_fallback_query: 'industrial steel warehouse engineering',
      brand_voice:
        'Authoritative B2B engineering tone focused on technical specifications, compliance standards, turnkey timelines, and measurable ROI.',
      seed_keywords: [
        'prefab steel warehouse',
        'steel workshop building',
        'metal factory construction cost',
        'custom industrial steel structure',
      ],
      cta: {
        heading: 'Request a Custom Engineering Quote',
        description: 'Share your project dimensions, load requirements, and location to receive a tailored technical proposal within 24 hours.',
        button_text: 'Get Free Quote',
        button_url: `${base}/contact/`,
      },
    };
  }

  return {
    name: snapshot.title.split('|')[0].split('-')[0].trim().slice(0, 60) || 'SaaS Platform',
    style_profile: 'saas-dense',
    image_fallback_query: 'modern software analytics dashboard',
    brand_voice:
      'Crisp, data-driven SaaS and developer-focused analytical tone with scannable comparison tables and actionable implementation takeaways.',
    seed_keywords: [
      'ai search optimization',
      'brand citation tracking',
      'llm visibility monitoring',
      'geo seo strategy',
    ],
    cta: {
      heading: 'Start Monitoring Your AI Search Visibility',
      description: 'Benchmark your brand citations across leading AI engines and uncover high-impact content gaps.',
      button_text: 'Start Free Audit',
      button_url: `${base}/signup`,
    },
  };
}

function assembleTargetsConfig({ siteId, snapshot, profile }) {
  const base = snapshot.domain.replace(/\/$/, '');
  const envPrefix = siteId.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  const type = snapshot.is_wordpress ? 'wordpress' : 'webhook';

  const publish =
    type === 'wordpress'
      ? {
          default_status: 'publish',
          daily_limit: 8,
          drip_interval_minutes: 90,
          wp_api_base: `${base}/wp-json/wp/v2`,
          wp_username: `\${WP_${envPrefix}_USER}`,
          wp_app_password: `\${WP_${envPrefix}_APP_PASSWORD}`,
          seo_plugin: 'rankmath',
          default_category_ids: [1],
          author_id: 1,
        }
      : {
          default_status: 'publish',
          daily_limit: 10,
          drip_interval_minutes: 60,
          webhook_url: `${base}/api/v1/seo/ingest`,
          bearer_token: `\${SAAS_${envPrefix}_TOKEN}`,
          hmac_secret: `\${SAAS_${envPrefix}_HMAC_SECRET}`,
        };

  return {
    site_id: siteId,
    config_block: {
      name: profile.name,
      domain: base,
      type,
      language: snapshot.language || 'en',
      style_profile: profile.style_profile,
      image_fallback_query: profile.image_fallback_query,
      brand_voice: profile.brand_voice,
      auto_discovery: {
        enabled: true,
        seed_keywords: profile.seed_keywords,
        max_per_run: 5,
        max_difficulty: 35,
        min_search_volume: 50,
      },
      indexing: {
        enabled: true,
        indexnow_key: `\${${envPrefix}_INDEXNOW_KEY}`,
      },
      cta: profile.cta,
      publish,
    },
  };
}

export async function buildSiteProfileFromSnapshot({ snapshot, siteId }) {
  const resolvedSiteId = siteId || deriveSiteId(snapshot.domain);

  if (config.mockMode) {
    const profile = buildMockProfile(snapshot);
    return {
      ...assembleTargetsConfig({ siteId: resolvedSiteId, snapshot, profile }),
      mock_mode: true,
    };
  }

  if (!config.llm.apiKey) {
    throw new Error('LLM_API_KEY is required when MOCK_MODE=false');
  }

  const client = new OpenAI({
    apiKey: config.llm.apiKey,
    baseURL: config.llm.baseUrl,
  });

  const systemPrompt = `You are a senior SEO strategist. Given a website's homepage snapshot and sample URLs, infer its exact business niche, brand voice, best UI style profile ("b2b-industrial" for manufacturing/B2B/engineering/services OR "saas-dense" for SaaS/tech/AI/developer tools), 4-6 high-intent SEO seed keywords, a stock photo fallback query, and a conversion CTA block.
Return ONLY raw valid JSON matching:
{
  "name": "Brand Name",
  "style_profile": "b2b-industrial" | "saas-dense",
  "image_fallback_query": "3-5 word English stock photo search query",
  "brand_voice": "2-3 sentence brand voice instruction for SEO writers",
  "seed_keywords": ["kw1", "kw2", "kw3", "kw4", "kw5"],
  "cta": {
    "heading": "...",
    "description": "...",
    "button_text": "...",
    "button_url": "https://..."
  }
}`;

  const userPrompt = JSON.stringify(
    {
      domain: snapshot.domain,
      title: snapshot.title,
      description: snapshot.description,
      language: snapshot.language,
      is_wordpress: snapshot.is_wordpress,
      h1: snapshot.h1,
      h2: snapshot.h2,
      nav_items: snapshot.nav_items,
      excerpt: snapshot.excerpt,
      sample_urls: (snapshot.existing_urls || []).slice(0, 15),
    },
    null,
    2
  );

  const completion = await client.chat.completions.create({
    model: config.llm.model,
    temperature: 0.3,
    max_tokens: 1200,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  });

  const raw = (completion.choices?.[0]?.message?.content || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '');

  const parsed = AnalyzedProfileSchema.parse(JSON.parse(raw));
  return {
    ...assembleTargetsConfig({ siteId: resolvedSiteId, snapshot, profile: parsed }),
    mock_mode: false,
  };
}
