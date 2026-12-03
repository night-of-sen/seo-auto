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

/**
 * Publish a public technical Markdown Gist to GitHub (DR 96, requires GITHUB_GIST_TOKEN with gist scope).
 */
async function publishToGithubGist({ site, title, summary, targetUrl, anchorText }) {
  if (config.mockMode) {
    return {
      channel: 'github_gist',
      sourceUrl: `https://gist.github.com/mock/gist-${Date.now()}`,
      relType: 'nofollow',
    };
  }

  if (!config.backlinks.githubGistToken) {
    throw new Error('GITHUB_GIST_TOKEN is not configured in .env');
  }

  const slug = String(title || 'guide')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  const filename = `${slug || 'seo-guide'}.md`;
  const md = `# ${title}\n\n${summary}\n\n---\n\n**Full Technical Guide & Reference:** [${anchorText || title}](${targetUrl}) — published by [${site.name}](${site.domain})\n`;

  const resp = await axios.post(
    'https://api.github.com/gists',
    {
      description: `${title} — ${site.name}`,
      public: true,
      files: {
        [filename]: { content: md },
      },
    },
    {
      headers: {
        Authorization: `Bearer ${config.backlinks.githubGistToken}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      timeout: 20_000,
    }
  );

  if (!resp.data?.html_url) {
    throw new Error('GitHub Gist API did not return html_url');
  }
  return {
    channel: 'github_gist',
    sourceUrl: resp.data.html_url,
    relType: 'nofollow',
  };
}

/**
 * Publish a clean white-hat summary to Write.as (DR 76, FREE, zero API key required!).
 */
async function publishToWriteAs({ site, title, summary, targetUrl, anchorText }) {
  if (config.mockMode) {
    return {
      channel: 'writeas',
      sourceUrl: `https://write.as/mock-${Date.now()}`,
      relType: 'dofollow',
    };
  }

  const body = `# ${title}\n\n${summary}\n\n---\n\nFull technical reference: [${anchorText || title}](${targetUrl}) — via [${site.name}](${site.domain})`;
  const resp = await axios.post(
    'https://write.as/api/posts',
    {
      title: String(title).slice(0, 140),
      body,
      font: 'sans',
    },
    {
      headers: { 'Content-Type': 'application/json' },
      timeout: 15_000,
    }
  );

  const postId = resp.data?.data?.id;
  if (!postId) {
    throw new Error(`Write.as publish failed: ${resp.data?.error_msg || 'no post id returned'}`);
  }
  return {
    channel: 'writeas',
    sourceUrl: `https://write.as/${postId}`,
    relType: 'nofollow',
  };
}

/**
 * Publish a canonical syndicated article to Medium (DR 95, requires MEDIUM_INTEGRATION_TOKEN).
 */
async function publishToMedium({ site, title, summary, targetUrl, anchorText, tags = [] }) {
  if (config.mockMode) {
    return {
      channel: 'medium',
      sourceUrl: `https://medium.com/@mock/${Date.now()}`,
      relType: 'nofollow',
    };
  }

  if (!config.backlinks.mediumToken) {
    throw new Error('MEDIUM_INTEGRATION_TOKEN is not configured in .env');
  }

  const headers = {
    Authorization: `Bearer ${config.backlinks.mediumToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  const meResp = await axios.get('https://api.medium.com/v1/me', { headers, timeout: 12_000 });
  const authorId = meResp.data?.data?.id;
  if (!authorId) throw new Error('Failed to fetch Medium author ID');

  const content = `# ${title}\n\n${summary}\n\n---\n\n*Originally published at [${anchorText || site.name}](${targetUrl}).*`;
  const postResp = await axios.post(
    `https://api.medium.com/v1/users/${authorId}/posts`,
    {
      title: String(title).slice(0, 100),
      contentFormat: 'markdown',
      content,
      canonicalUrl: targetUrl,
      tags: tags.slice(0, 5),
      publishStatus: 'public',
    },
    { headers, timeout: 20_000 }
  );

  const url = postResp.data?.data?.url;
  if (!url) throw new Error('Medium API did not return post URL');
  return { channel: 'medium', sourceUrl: url, relType: 'nofollow' };
}

/**
 * Publish a syndicated summary to WordPress.com REST API (DR 94, requires WPCOM_ACCESS_TOKEN + WPCOM_SITE_DOMAIN).
 */
async function publishToWpCom({ site, title, summary, targetUrl, anchorText, tags = [] }) {
  if (config.mockMode) {
    return {
      channel: 'wordpress_com',
      sourceUrl: `https://mock.wordpress.com/${Date.now()}/`,
      relType: 'dofollow',
    };
  }

  if (!config.backlinks.wpcomAccessToken || !config.backlinks.wpcomSiteDomain) {
    throw new Error('WPCOM_ACCESS_TOKEN and WPCOM_SITE_DOMAIN must be set in .env');
  }

  const html = `<p>${String(summary || '').replace(/\n+/g, '</p><p>')}</p><p>Read the complete guide: <a href="${targetUrl}">${anchorText || title}</a> (${site.name}).</p>`;
  const resp = await axios.post(
    `https://public-api.wordpress.com/rest/v1.1/sites/${encodeURIComponent(config.backlinks.wpcomSiteDomain)}/posts/new`,
    {
      title: String(title).slice(0, 140),
      content: html,
      status: 'publish',
      tags: tags.slice(0, 6).join(','),
    },
    {
      headers: { Authorization: `Bearer ${config.backlinks.wpcomAccessToken}` },
      timeout: 20_000,
    }
  );

  const url = resp.data?.URL;
  if (!url) throw new Error('WordPress.com API did not return URL');
  return { channel: 'wordpress_com', sourceUrl: url, relType: 'dofollow' };
}

/**
 * Publish a syndicated summary to Google Blogger API v3 (DR 99, requires BLOGGER_ACCESS_TOKEN + BLOGGER_BLOG_ID).
 */
async function publishToBlogger({ site, title, summary, targetUrl, anchorText, tags = [] }) {
  if (config.mockMode) {
    return {
      channel: 'blogger',
      sourceUrl: `https://mock.blogspot.com/2026/${Date.now()}.html`,
      relType: 'dofollow',
    };
  }

  if (!config.backlinks.bloggerAccessToken || !config.backlinks.bloggerBlogId) {
    throw new Error('BLOGGER_ACCESS_TOKEN and BLOGGER_BLOG_ID must be set in .env');
  }

  const html = `<p>${String(summary || '').replace(/\n+/g, '</p><p>')}</p><p>Full guide & specifications: <a href="${targetUrl}">${anchorText || title}</a>.</p>`;
  const resp = await axios.post(
    `https://www.googleapis.com/blogger/v3/blogs/${encodeURIComponent(config.backlinks.bloggerBlogId)}/posts/`,
    {
      kind: 'blogger#post',
      title: String(title).slice(0, 140),
      content: html,
      labels: tags.slice(0, 5),
    },
    {
      headers: {
        Authorization: `Bearer ${config.backlinks.bloggerAccessToken}`,
        'Content-Type': 'application/json',
      },
      timeout: 20_000,
    }
  );

  const url = resp.data?.url;
  if (!url) throw new Error('Blogger API did not return post URL');
  return { channel: 'blogger', sourceUrl: url, relType: 'dofollow' };
}

export async function syndicateBacklink({ channel = 'telegraph', site, title, summary, targetUrl, anchorText, tags }) {
  switch (channel) {
    case 'telegraph':
      return publishToTelegraph({ site, title, summary, targetUrl, anchorText });
    case 'writeas':
      return publishToWriteAs({ site, title, summary, targetUrl, anchorText });
    case 'github_gist':
      return publishToGithubGist({ site, title, summary, targetUrl, anchorText });
    case 'devto':
      return publishToDevto({ site, title, summary, targetUrl, anchorText, tags });
    case 'hashnode':
      return publishToHashnode({ site, title, summary, targetUrl, anchorText });
    case 'medium':
      return publishToMedium({ site, title, summary, targetUrl, anchorText, tags });
    case 'wordpress_com':
      return publishToWpCom({ site, title, summary, targetUrl, anchorText, tags });
    case 'blogger':
      return publishToBlogger({ site, title, summary, targetUrl, anchorText, tags });
    default:
      throw new Error(`Unsupported syndication channel "${channel}"`);
  }
}

export function getSyndicationChannels() {
  return [
    { id: 'telegraph', label: 'Telegraph (DR 84 · 免 Key 秒发)', configured: true, envHint: '' },
    { id: 'writeas', label: 'Write.as (DR 76 · 免 Key 秒发)', configured: true, envHint: '' },
    { id: 'github_gist', label: 'GitHub Gist (DR 96 · 开发者生态)', configured: Boolean(config.backlinks.githubGistToken), envHint: 'GITHUB_GIST_TOKEN' },
    { id: 'devto', label: 'Dev.to (DR 91 · 原生 Canonical)', configured: Boolean(config.backlinks.devtoApiKey), envHint: 'DEVTO_API_KEY' },
    {
      id: 'hashnode',
      label: 'Hashnode (DR 82 · 原生 Canonical)',
      configured: Boolean(config.backlinks.hashnodeApiKey && config.backlinks.hashnodePublicationId),
      envHint: 'HASHNODE_API_KEY + HASHNODE_PUBLICATION_ID',
    },
    { id: 'medium', label: 'Medium (DR 95 · 原生 Canonical)', configured: Boolean(config.backlinks.mediumToken), envHint: 'MEDIUM_INTEGRATION_TOKEN' },
    {
      id: 'wordpress_com',
      label: 'WordPress.com (DR 94 · Dofollow 博客)',
      configured: Boolean(config.backlinks.wpcomAccessToken && config.backlinks.wpcomSiteDomain),
      envHint: 'WPCOM_ACCESS_TOKEN + WPCOM_SITE_DOMAIN',
    },
    {
      id: 'blogger',
      label: 'Google Blogger (DR 99 · 谷歌亲儿子博客)',
      configured: Boolean(config.backlinks.bloggerAccessToken && config.backlinks.bloggerBlogId),
      envHint: 'BLOGGER_ACCESS_TOKEN + BLOGGER_BLOG_ID',
    },
  ];
}

/**
 * Broadcast an article to ALL configured syndication channels, persist to backlink_assets,
 * and ping public indexing services automatically.
 */
export async function autoSyndicateArticle({
  store,
  site,
  articleId = null,
  title,
  summary,
  targetUrl,
  anchorText,
  tags = [],
  pingFn = null,
}) {
  const configuredChannels = getSyndicationChannels().filter((c) => c.configured);
  const results = [];
  const createdUrls = [];

  for (const ch of configuredChannels) {
    try {
      const published = await syndicateBacklink({
        channel: ch.id,
        site,
        title,
        summary,
        targetUrl,
        anchorText,
        tags,
      });
      const asset = store.upsertBacklinkAsset({
        siteId: site.id,
        articleId: articleId ? Number(articleId) : null,
        channel: published.channel,
        sourceUrl: published.sourceUrl,
        targetUrl,
        anchorText,
        relType: published.relType,
        httpStatus: 200,
        isLive: 1,
      });
      createdUrls.push(published.sourceUrl);
      results.push({ channel: ch.id, ok: true, source_url: published.sourceUrl, asset });
    } catch (err) {
      results.push({ channel: ch.id, ok: false, error: err.response?.data?.error || err.message });
    }
  }

  let pingResult = { pinged: 0 };
  if (pingFn && createdUrls.length > 0) {
    pingResult = await pingFn({ title, urls: createdUrls }).catch(() => ({ pinged: 0 }));
  }

  return {
    site_id: site.id,
    attempted: configuredChannels.length,
    succeeded: results.filter((r) => r.ok).length,
    pinged: pingResult.pinged || 0,
    results,
  };
}
