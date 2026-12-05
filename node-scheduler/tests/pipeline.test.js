import test from 'node:test';
import assert from 'node:assert/strict';

import { parseAndValidateArticle } from '../src/ai/validator.js';
import { renderArticleHtml, injectInlineImage } from '../src/templates/renderer.js';
import { createDatabase } from '../src/db/sqlite.js';
import { fetchFeaturedImage } from '../src/media/images.js';
import { submitToIndexNow } from '../src/indexing/indexnow.js';
import { formatDailyReport } from '../src/notify/notifier.js';
import { buildSiteProfileFromSnapshot } from '../src/ai/siteAnalyzer.js';
import { generateDisavowTxt } from '../src/backlinks/disavow.js';
import { resolveGscServiceAccount } from '../src/autonomous/gsc.js';
import { getPlatformCredentialStatus } from '../src/autonomous/policy.js';
import { healSingleArticle, auditArticleHealth } from '../src/autonomous/healer.js';
import {
  resolveGfhBridgeConfig,
  saveSiteFirstPartyFacts,
  getSiteFirstPartyFacts,
  formatFirstPartyFactsForPrompt,
  extractSiteFactsFromWebsite,
} from '../src/autonomous/gfhBridge.js';
import { buildSeoPrompts } from '../src/ai/prompts.js';

test('parseAndValidateArticle strips markdown fences and validates Zod schema', () => {
  const raw = '```json\n' + JSON.stringify({
    title: 'Prefab Steel Warehouse Guide 2026',
    slug: 'Prefab Steel Warehouse Guide!',
    meta_title: 'Prefab Steel Warehouse Specs & Pricing Guide',
    meta_description: 'Compare prefabricated steel warehouse specifications, wind load ratings, and turnkey pricing per square meter.',
    focus_keyword: 'prefab steel warehouse',
    summary_bullets: [
      'Faster erection timelines compared to concrete structures.',
      'Lower lifecycle maintenance and flexible clear-span layouts.',
    ],
    content_html: '<h2>Overview</h2><p>' + 'Industrial steel structures offer superior strength-to-weight ratios and rapid fabrication. '.repeat(5) + '</p>',
    faq: [
      { question: 'How much does a steel warehouse cost?', answer: 'Typical turnkey costs range between $85 and $160 per square meter depending on span and load.' },
      { question: 'How long does installation take?', answer: 'Most 2,000 sqm prefabricated steel warehouses are erected within 4 to 6 weeks.' },
    ],
    tags: ['steel', 'warehouse'],
  }) + '\n```';

  const article = parseAndValidateArticle(raw);
  assert.equal(article.slug, 'prefab-steel-warehouse-guide');
  assert.equal(article.faq.length, 2);
});

test('renderArticleHtml injects distinct SaaS and B2B industrial templates plus FAQ JSON-LD', () => {
  const article = {
    title: 'Sample Guide',
    summary_bullets: ['Bullet one', 'Bullet two'],
    content_html: '<h2>Section</h2><p>Body text</p>',
    faq: [{ question: 'Q1?', answer: 'A1 detailed answer.' }],
  };

  const b2bHtml = renderArticleHtml({
    article,
    site: {
      style_profile: 'b2b-industrial',
      cta: { heading: 'Get Quote', description: 'Fast response', button_text: 'Quote', button_url: 'https://example.com' },
    },
  });
  assert.match(b2bHtml, /seo-style-b2b-industrial/);
  assert.match(b2bHtml, /b2b-inquiry-box/);
  assert.match(b2bHtml, /application\/ld\+json/);

  const saasHtml = renderArticleHtml({
    article,
    site: {
      style_profile: 'saas-dense',
      cta: { heading: 'Try AIO', description: 'Track citations', button_text: 'Start', button_url: 'https://example.com' },
    },
  });
  assert.match(saasHtml, /seo-style-saas-dense/);
  assert.match(saasHtml, /bg-indigo-50/);
  assert.match(saasHtml, /FAQPage/);

  const withImg = injectInlineImage('<h2>One</h2><p>A</p><h2>Two</h2><p>B</p>', {
    url: 'https://images.pexels.com/photos/123.jpeg',
    alt: 'Demo image',
    credit: 'Photo by Test on Pexels',
  });
  assert.match(withImg, /<figure[\s\S]*123\.jpeg[\s\S]*<h2>Two<\/h2>/);
});

test('SQLite store enforces idempotency deduplication and drip-feed slot spacing', () => {
  const store = createDatabase(':memory:');
  try {
    const first = store.upsertKeyword({ siteId: 'defengstructures', keyword: '  Prefab Steel Warehouse  ' });
    const dup = store.upsertKeyword({ siteId: 'defengstructures', keyword: 'prefab   steel warehouse' });
    assert.equal(first.created, true);
    assert.equal(dup.created, false);
    assert.equal(first.article.id, dup.article.id);

    const slot1 = store.reserveDripPublishDelayMs('defengstructures', { dailyLimit: 8, dripIntervalMinutes: 90 });
    assert.equal(slot1.delayMs, 0);
    store.updateState(first.article.id, 'queued_publish', { scheduled_publish_at: slot1.scheduledIso });

    const slot2 = store.reserveDripPublishDelayMs('defengstructures', { dailyLimit: 8, dripIntervalMinutes: 90 });
    // dailyLimit=8 => 180 min spacing (>= 90 min dripIntervalMinutes)
    assert.ok(slot2.delayMs >= 179 * 60 * 1000, `Expected >= 179m delay, got ${slot2.delayMs}`);

    store.updateState(first.article.id, 'published', {
      published_url: 'https://defengstructures.com/prefab-steel-warehouse/',
      published_at: new Date().toISOString(),
      featured_image_url: 'https://images.pexels.com/photos/mock.jpeg',
      indexed_status: 'mock_submitted',
    });

    // Hard publish-time rate-limit check: dailyLimit=2 requires >=12h spacing
    const rateAfter1 = store.checkPublishRateLimit('defengstructures', { dailyLimit: 2, dripIntervalMinutes: 60 });
    assert.equal(rateAfter1.allowed, false);
    assert.ok(rateAfter1.waitMs >= 11 * 60 * 60 * 1000, `Expected >=11h spacing for 2/day, got ${rateAfter1.waitMs}`);

    const secondArt = store.upsertKeyword({ siteId: 'defengstructures', keyword: 'steel workshop' });
    store.updateState(secondArt.article.id, 'published', {
      published_url: 'https://defengstructures.com/steel-workshop/',
      published_at: new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString(),
    });
    const rateAfter2 = store.checkPublishRateLimit('defengstructures', { dailyLimit: 2, dripIntervalMinutes: 60 });
    assert.equal(rateAfter2.allowed, false);
    assert.match(rateAfter2.reason, /daily_limit/);

    const summary = store.getDailySummary();
    assert.equal(summary.totals.total_published, 2);
    const report = formatDailyReport({ mockMode: true, ...summary });
    assert.match(report.title, /每日自动化战报/);
    assert.match(report.body, /defengstructures/);
  } finally {
    store.close();
  }
});

test('fetchFeaturedImage and submitToIndexNow work cleanly in mock mode', async () => {
  const img = await fetchFeaturedImage({
    keyword: 'prefab steel warehouse',
    site: { name: 'Defeng Steel Structures' },
  });
  assert.ok(img?.url);
  assert.equal(img.mockMode, true);

  const idx = await submitToIndexNow({
    site: { id: 'defengstructures', indexing: { enabled: true } },
    publishedUrl: 'https://defengstructures.com/prefab-steel-warehouse/',
  });
  assert.equal(idx.status, 'mock_submitted');
});

test('buildSiteProfileFromSnapshot and saveExistingLinks support site auto-onboarding', async () => {
  const result = await buildSiteProfileFromSnapshot({
    snapshot: {
      domain: 'https://defengstructures.com',
      title: 'Defeng Steel Structures | Prefab Warehouses',
      description: 'Steel warehouse manufacturer',
      language: 'en',
      is_wordpress: true,
      excerpt: 'Heavy-duty prefabricated steel structures.',
      existing_urls: [
        'https://defengstructures.com/steel-warehouse-solutions/',
        'https://defengstructures.com/metal-factory-cost/',
      ],
    },
  });
  assert.equal(result.site_id, 'defengstructures');
  assert.equal(result.config_block.type, 'webhook');
  assert.equal(result.config_block.style_profile, 'wp-theme');
  assert.equal(
    result.config_block.publish.webhook_url,
    'https://defengstructures.com/wp-json/seo-auto/v1/ingest'
  );
  assert.ok(result.config_block.auto_discovery.seed_keywords.length >= 3);

  const store = createDatabase(':memory:');
  try {
    const imported = store.saveExistingLinks('defengstructures', [
      'https://defengstructures.com/steel-warehouse-solutions/',
      'https://defengstructures.com/metal-factory-cost/',
    ]);
    assert.equal(imported, 2);
    const links = store.getRecentPublishedLinks('defengstructures', 5);
    assert.equal(links.length, 2);

    store.upsertDynamicSite('synthplay', {
      name: 'SynthPlay Games',
      domain: 'https://synthplay.games',
      type: 'webhook',
    });
    const dynamicSites = store.listDynamicSites();
    assert.equal(dynamicSites.synthplay.domain, 'https://synthplay.games');
    assert.equal(store.deleteDynamicSite('synthplay'), true);

    const added = store.upsertPoolKeywords('synthplay', 'browser games', [
      { keyword: 'free 3d browser games', search_volume: 1200, keyword_difficulty: 22, cpc: 0.45, intent: 'commercial' },
      { keyword: 'html5 racing games', search_volume: 880, keyword_difficulty: 18, cpc: 0.3, intent: 'informational' },
    ]);
    assert.equal(added, 2);
    const pool = store.listPoolKeywords({ siteId: 'synthplay' });
    assert.equal(pool.length, 2);
    assert.equal(pool[0].keyword, 'free 3d browser games');
    store.markPoolKeywordsStatus([pool[0].id], 'queued');
    assert.equal(store.deletePoolKeywords([pool[1].id]), 1);

    const asset = store.createMediaAsset({
      mediaType: 'image',
      provider: 'mock',
      prompt: 'steel warehouse',
      assetUrl: 'https://picsum.photos/seed/test/1200/675',
    });
    assert.equal(asset.media_type, 'image');
    assert.equal(store.listMediaAssets().length, 1);

    store.upsertToxicLinks('synthplay', [
      { source_url: 'https://www.spam-site.xyz/page1', source_domain: 'spam-site.xyz', risk_score: 85, risk_level: 'toxic', risk_reasons: ['spam TLD'] },
      { source_url: 'http://spam-site.xyz/page2', source_domain: 'spam-site.xyz', risk_score: 90, risk_level: 'toxic', risk_reasons: ['spam TLD'] },
      { source_url: 'https://clean-blog.org/review', source_domain: 'clean-blog.org', risk_score: 0, risk_level: 'safe', risk_reasons: [] },
    ]);
    const selected = store.listToxicLinks({ siteId: 'synthplay', onlySelected: true });
    assert.equal(selected.length, 2);
    const disavowTxt = generateDisavowTxt({ siteId: 'synthplay', siteDomain: 'https://synthplay.games', links: selected });
    assert.match(disavowTxt, /^# Google Disavow Links File/m);
    assert.match(disavowTxt, /^domain:spam-site\.xyz$/m);
    // Deduplicated to 1 domain entry
    assert.equal((disavowTxt.match(/domain:spam-site\.xyz/g) || []).length, 1);
  } finally {
    store.close();
  }
});

test('global GSC service account and per-site social credentials remain strictly isolated per site', () => {
  const store = createDatabase(':memory:');
  try {
    assert.equal(resolveGscServiceAccount(store).configured, false);

    store.upsertSystemSetting('gsc_service_account', {
      client_email: 'seo-bot@my-agency.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nMOCK\n-----END PRIVATE KEY-----\n',
    });
    const sa = resolveGscServiceAccount(store);
    assert.equal(sa.configured, true);
    assert.equal(sa.email, 'seo-bot@my-agency.iam.gserviceaccount.com');

    store.upsertSiteCredentials('guoyusteelstructure', {
      gsc_property_url: 'sc-domain:guoyusteelstructure.com',
      social_webhook_url: 'https://hook.make.com/client-guoyu',
      linkedin_access_token: 'tok-guoyu-123',
      linkedin_author_urn: 'urn:li:organization:11111',
    });

    store.upsertSiteCredentials('synthplay', {
      x_api_key: 'xk-synth',
      x_access_token: 'xt-synth',
    });

    const guoyuStatus = getPlatformCredentialStatus({ store, siteId: 'guoyusteelstructure' });
    const synthStatus = getPlatformCredentialStatus({ store, siteId: 'synthplay' });

    assert.equal(guoyuStatus.linkedin, true);
    assert.equal(guoyuStatus.social_webhook, true);
    assert.equal(guoyuStatus.x, false);
    assert.equal(synthStatus.x, true);
    assert.equal(synthStatus.social_webhook, false);
    assert.equal(synthStatus.linkedin, false);
    assert.equal(store.getSiteCredentials('guoyusteelstructure').gsc_property_url, 'sc-domain:guoyusteelstructure.com');
    assert.equal(store.getSiteCredentials('synthplay').gsc_property_url, undefined);
  } finally {
    store.close();
  }
});

test('healSingleArticle cures thin orphan article with expanded words, internal links, and higher score', async () => {
  const store = createDatabase(':memory:');
  try {
    const site = {
      id: 'globalfacthub',
      name: 'Global Fact Hub',
      domain: 'https://globalfacthub.com',
      type: 'webhook',
      language: 'en',
      style_profile: 'saas-modern',
      publish: { webhook_url: 'https://globalfacthub.com/api/ingest' },
      indexing: { enabled: false },
    };

    // Seed sibling internal pages on the same site
    store.saveExistingLinks('globalfacthub', [
      'https://globalfacthub.com/guides/aeo-geo-audit-tools',
      'https://globalfacthub.com/guides/geo-audit-toolkit',
      'https://globalfacthub.com/guides/geo-assessment-tool',
    ]);

    const { article } = store.upsertKeyword({
      siteId: 'globalfacthub',
      keyword: 'ai search engine optimization services',
      intent: 'commercial',
      publishStatus: 'publish',
    });

    const thinGen = {
      title: "AI Search Engine Optimization Services: 2025 Buyer's Guide",
      slug: 'ai-search-engine-optimization-services',
      meta_title: 'AI SEO Services 2025 Guide',
      meta_description: 'Compare AI SEO services.',
      focus_keyword: 'ai search engine optimization services',
      summary_bullets: ['Short bullet 1', 'Short bullet 2'],
      content_html: '<h2>Intro</h2><p>' + 'AI search engine optimization helps brands get cited by language models. '.repeat(60) + '</p>',
      faq: [
        { question: 'What is AI SEO?', answer: 'Optimizing for AI search citations.' },
        { question: 'How much does it cost?', answer: 'Depends on scope.' },
      ],
      tags: ['AI SEO'],
    };

    const row = store.updateState(article.id, 'published', {
      generated_json: JSON.stringify(thinGen),
      rendered_html: thinGen.content_html,
      published_url: 'https://globalfacthub.com/guides/ai-search-engine-optimization-services',
      published_at: new Date().toISOString(),
    });

    const beforeAudit = auditArticleHealth({ full: row, site });
    assert.ok(beforeAudit.word_count < 900);
    assert.equal(beforeAudit.internal_links, 0);
    assert.ok(beforeAudit.health_score < 70);

    const res = await healSingleArticle({ store, site, articleId: article.id });
    assert.ok(res.after.word_count > res.before.word_count);
    assert.ok(res.after.internal_links >= 2);
    assert.ok(res.after.health_score > res.before.health_score);

    const updated = store.getArticleById(article.id);
    const updatedGen = JSON.parse(updated.generated_json);
    assert.equal(updatedGen.slug, 'ai-search-engine-optimization-services');
    assert.match(updatedGen.title, /2026/);
  } finally {
    store.close();
  }
});

test('GFH bridge config, First-Party Facts, @graph Schema deduplication, and #4-#20 AI Overview detection work together', () => {
  const store = createDatabase(':memory:');
  try {
    const gfhSite = {
      id: 'globalfacthub',
      name: 'Global Fact Hub',
      domain: 'https://globalfacthub.com',
      style_profile: 'saas-dense',
      publish: {
        webhook_url: 'https://app.globalfacthub.com/api/v1/seo/ingest',
        bearer_token: 'shared-ingest-token-123',
      },
      cta: { heading: 'Run Free Audit', description: '90s check', button_url: 'https://globalfacthub.com', button_text: 'Start' },
    };
    const clientSite = {
      id: 'guoyusteelstructure',
      name: 'Guoyu Steel',
      domain: 'https://guoyusteelstructure.com',
      style_profile: 'b2b-industrial',
      protect_cta_nosnippet: true,
      cta: { heading: 'Get Quote', description: 'Factory direct', button_url: 'https://guoyusteelstructure.com/contact', button_text: 'Quote' },
    };

    // Auto-reuse SEO_INGEST_TOKEN (site.publish.bearer_token) for globalfacthub
    const gfhBridge = resolveGfhBridgeConfig({ store, site: gfhSite });
    assert.equal(gfhBridge.configured, true);
    assert.equal(gfhBridge.token, 'shared-ingest-token-123');
    assert.equal(gfhBridge.tokenSource, 'site_publish_bearer_token');

    // First-party facts formatting & prompt injection
    const savedFacts = saveSiteFirstPartyFacts({
      store,
      siteId: 'globalfacthub',
      patch: {
        manual_facts: ['Live 7+1 AI engines verified daily'],
        ai_citation_index: {
          report_title: 'AI Citation Index Q4 2026',
          report_url: 'https://globalfacthub.com/benchmarks/ai-citation-index',
          leaderboard_summary: { domains_audited: 19, llms_txt_adoption_pct: 52.6, open_ai_crawlers_pct: 94.7, jsonld_adoption_pct: 57.9, avg_readiness_score: 79.9 },
        },
      },
    });
    const factsText = formatFirstPartyFactsForPrompt(savedFacts);
    assert.match(factsText, /52\.6%/);
    assert.match(factsText, /Live 7\+1 AI engines/);

    const { systemPrompt, userPrompt } = buildSeoPrompts({
      site: gfhSite,
      keyword: 'best ai overview tracking tools',
      intent: 'commercial',
      serpData: {},
      firstPartyFactsText: factsText,
    });
    assert.match(systemPrompt, /INFORMATION GAIN/);
    assert.match(systemPrompt, /40–60 word/);
    assert.match(userPrompt, /AI Citation Index Q4 2026/);

    // Schema deduplication: globalfacthub gets FAQPage-only; client site gets full @graph + data-nosnippet
    const sampleArticle = {
      title: 'Test Guide',
      meta_description: 'Test desc',
      summary_bullets: ['Bullet 1'],
      content_html: '<h2>What is this?</h2><p>Answer text.</p>',
      faq: [{ question: 'Q1?', answer: 'A1.' }],
    };
    const gfhHtml = renderArticleHtml({ article: sampleArticle, site: gfhSite });
    assert.match(gfhHtml, /"FAQPage"/);
    assert.doesNotMatch(gfhHtml, /"@graph"/);

    const clientHtml = renderArticleHtml({ article: sampleArticle, site: clientSite });
    assert.match(clientHtml, /"@graph"/);
    assert.match(clientHtml, /"Organization"/);
    assert.match(clientHtml, /"Article"/);
    assert.match(clientHtml, /"FAQPage"/);
    assert.match(clientHtml, /data-nosnippet/);

    // GSC #4-#20 AI Overview striking-distance detection
    const health = auditArticleHealth({
      full: {
        id: 99,
        keyword: 'ai overview tracking',
        published_url: 'https://globalfacthub.com/guides/ai-overview-tracking',
        generated_json: JSON.stringify({
          title: 'AI Overview Tracking',
          content_html: '<h2>Q1</h2><p>' + 'word '.repeat(500) + '</p><h2>Q2</h2><p>' + 'word '.repeat(500) + '</p><h2>Q3</h2><p><a href="https://globalfacthub.com/a">A</a></p>',
          faq: [{ question: 'Q1', answer: 'A1' }, { question: 'Q2', answer: 'A2' }],
        }),
        published_at: new Date().toISOString(),
      },
      site: gfhSite,
      gscMetric: { clicks: 10, impressions: 400, ctr: 0.025, position: 7.2, position_drop: 0 },
    });
    assert.equal(health.recommended_heal, true);
    assert.ok(health.issues.some((i) => i.includes('4-20名AI概览潜力页')));
  } finally {
    store.close();
  }
});

test('extractSiteFactsFromWebsite auto-populates 6 AI-search categories strictly isolated per site', async () => {
  const store = createDatabase(':memory:');
  try {
    const synthSite = {
      id: 'synthplay',
      name: 'SynthPlay Games',
      domain: 'https://synthplay.games',
      style_profile: 'saas-dense',
      auto_discovery: { seed_keywords: ['free browser games', 'html5 arcade'] },
    };
    const steelSite = {
      id: 'guoyusteelstructure',
      name: 'Guoyu Steel',
      domain: 'https://guoyusteelstructure.com',
      style_profile: 'b2b-industrial',
      auto_discovery: { seed_keywords: ['prefab steel warehouse'] },
    };

    const resA = await extractSiteFactsFromWebsite({ store, site: synthSite });
    const resB = await extractSiteFactsFromWebsite({ store, site: steelSite });

    assert.equal(resA.extracted, true);
    assert.ok(resA.total_facts >= 6);
    assert.equal(resB.extracted, true);

    const factsA = formatFirstPartyFactsForPrompt(getSiteFirstPartyFacts({ store, siteId: 'synthplay' }));
    const factsB = formatFirstPartyFactsForPrompt(getSiteFirstPartyFacts({ store, siteId: 'guoyusteelstructure' }));

    assert.match(factsA, /synthplay\.games/);
    assert.doesNotMatch(factsA, /guoyusteelstructure\.com/);
    assert.match(factsB, /guoyusteelstructure\.com/);
    assert.doesNotMatch(factsB, /synthplay\.games/);
  } finally {
    store.close();
  }
});
