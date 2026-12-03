import axios from 'axios';
import { config } from '../config.js';

let cachedTelegraphToken = null;

async function ensureTelegraphToken(authorName = 'SEO Matrix') {
  if (config.backlinks.telegraphAccessToken) return config.backlinks.telegraphAccessToken;
  if (cachedTelegraphToken) return cachedTelegraphToken;

  const resp = await axios.post(
    'https://api.telegra.ph/createAccount',
    {
      short_name: String(authorName || 'SEO').slice(0, 32),
      author_name: String(authorName || 'Editorial Team').slice(0, 128),
    },
    { timeout: 12_000 }
  );
  const token = resp.data?.result?.access_token;
  if (!token) throw new Error('Failed to create Telegraph publisher account');
  cachedTelegraphToken = token;
  return token;
}

/**
 * Publish a clean white-hat syndication summary to Telegraph (FREE, zero API key required!).
 */
async function publishToTelegraph({ site, title, summary, targetUrl, anchorText }) {
  if (config.mockMode) {
    return {
      channel: 'telegraph',
      sourceUrl: `https://telegra.ph/mock-${Date.now()}`,
      relType: 'dofollow',
    };
  }

  const token = await ensureTelegraphToken(site.name);
  const paragraphs = String(summary || '')
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const contentNodes = [
    ...paragraphs.map((p) => ({ tag: 'p', children: [p] })),
    {
      tag: 'p',
      children: [
        'Read the full technical guide and specifications here: ',
        {
          tag: 'a',
          attrs: { href: targetUrl },
          children: [anchorText || title],
        },
      ],
    },
  ];

  const resp = await axios.post(
    'https://api.telegra.ph/createPage',
    {
      access_token: token,
      title: String(title).slice(0, 250),
      author_name: site.name || 'Editorial Team',
      author_url: site.domain || targetUrl,
      content: contentNodes,
      return_content: false,
    },
    { timeout: 15_000 }
  );

  if (!resp.data?.ok || !resp.data?.result?.url) {
    throw new Error(`Telegraph publish failed: ${resp.data?.error || 'unknown error'}`);
  }

  return {
    channel: 'telegraph',
    sourceUrl: resp.data.result.url,
    relType: 'nofollow',
  };
}

/**
 * Publish a canonical syndicated article to Dev.to (DR 90+, requires DEVTO_API_KEY in .env).
 */
async function publishToDevto({ site, title, summary, targetUrl, anchorText, tags = [] }) {
  if (config.mockMode) {
    return {
      channel: 'devto',
      sourceUrl: `https://dev.to/mock/article-${Date.now()}`,
      relType: 'dofollow',
    };
  }

  if (!config.backlinks.devtoApiKey) {
    throw new Error('DEVTO_API_KEY is not configured in .env');
  }

  const bodyMarkdown = `${summary}\n\n---\n\n*Originally published with full interactive benchmarks and FAQ at [${anchorText || site.name}](${targetUrl}).*`;
  const cleanTags = tags
    .map((t) => String(t).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20))
    .filter(Boolean)
    .slice(0, 4);

  const resp = await axios.post(
    'https://dev.to/api/articles',
    {
      article: {
        title: String(title).slice(0, 120),
        published: true,
        body_markdown: bodyMarkdown,
        canonical_url: targetUrl,
        tags: cleanTags.length ? cleanTags : ['webdev', 'seo'],
      },
    },
    {
      headers: {
        'api-key': config.backlinks.devtoApiKey,
        'Content-Type': 'application/json',
      },
      timeout: 20_000,
    }
  );

  if (!resp.data?.url) {
    throw new Error('Dev.to API did not return an article URL');
  }
  return {
    channel: 'devto',
    sourceUrl: resp.data.url,
    relType: 'dofollow',
  };
}

/**
 * Publish a canonical syndicated article to Hashnode GraphQL API.
 */
async function publishToHashnode({ site, title, summary, targetUrl, anchorText }) {
  if (config.mockMode) {
    return {
      channel: 'hashnode',
      sourceUrl: `https://hashnode.dev/mock-${Date.now()}`,
      relType: 'dofollow',
    };
  }

  if (!config.backlinks.hashnodeApiKey || !config.backlinks.hashnodePublicationId) {
    throw new Error('HASHNODE_API_KEY and HASHNODE_PUBLICATION_ID must be set in .env');
  }

  const bodyMarkdown = `${summary}\n\n---\n\nRead the complete guide at [${anchorText || site.name}](${targetUrl}).`;
  const mutation = `
    mutation PublishPost($input: PublishPostInput!) {
      publishPost(input: $input) {
        post { id url }
      }
    }
  `;

  const resp = await axios.post(
    'https://gql.hashnode.com',
    {
      query: mutation,
      variables: {
        input: {
          title: String(title).slice(0, 120),
          publicationId: config.backlinks.hashnodePublicationId,
          contentMarkdown: bodyMarkdown,
          originalArticleURL: targetUrl,
        },
      },
    },
    {
      headers: {
        Authorization: config.backlinks.hashnodeApiKey,
        'Content-Type': 'application/json',
      },
      timeout: 20_000,
    }
  );

  const postUrl = resp.data?.data?.publishPost?.post?.url;
  if (!postUrl) {
    const errMsg = resp.data?.errors?.[0]?.message || 'Hashnode publish failed';
    throw new Error(errMsg);
  }
  return {
    channel: 'hashnode',
    sourceUrl: postUrl,
    relType: 'dofollow',
  };
}

export async function syndicateBacklink({ channel = 'telegraph', site, title, summary, targetUrl, anchorText, tags }) {
  switch (channel) {
    case 'telegraph':
      return publishToTelegraph({ site, title, summary, targetUrl, anchorText });
    case 'devto':
      return publishToDevto({ site, title, summary, targetUrl, anchorText, tags });
    case 'hashnode':
      return publishToHashnode({ site, title, summary, targetUrl, anchorText });
    default:
      throw new Error(`Unsupported syndication channel "${channel}"`);
  }
}

export function getSyndicationChannels() {
  return [
    { id: 'telegraph', label: 'Telegraph (免 Key 秒发，立即可用)', configured: true, envHint: '' },
    { id: 'devto', label: 'Dev.to (DR 90+ 技术社区)', configured: Boolean(config.backlinks.devtoApiKey), envHint: 'DEVTO_API_KEY' },
    {
      id: 'hashnode',
      label: 'Hashnode (开发者博客 + 原生 Canonical)',
      configured: Boolean(config.backlinks.hashnodeApiKey && config.backlinks.hashnodePublicationId),
      envHint: 'HASHNODE_API_KEY + HASHNODE_PUBLICATION_ID',
    },
  ];
}
