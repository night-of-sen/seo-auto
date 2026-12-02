import crypto from 'node:crypto';
import axios from 'axios';
import { config } from '../config.js';

export async function publishToWebhook({
  site,
  article,
  renderedHtml,
  publishStatus,
  featuredImage,
}) {
  const pub = site.publish || {};
  const status = publishStatus || pub.default_status || 'publish';

  if (config.mockMode) {
    const mockId = `saas-mock-${Date.now()}`;
    const base = (site.domain || 'https://example.com').replace(/\/$/, '');
    return {
      remotePostId: mockId,
      publishedUrl: `${base}/blog/${article.slug}`,
      status,
      mockMode: true,
    };
  }

  if (!pub.webhook_url) {
    throw new Error(`webhook_url is missing for site "${site.id}"`);
  }

  const payload = {
    site_id: site.id,
    status,
    title: article.title,
    slug: article.slug,
    meta_title: article.meta_title,
    meta_description: article.meta_description,
    focus_keyword: article.focus_keyword,
    featured_image: featuredImage || null,
    summary_bullets: article.summary_bullets,
    content_html: renderedHtml,
    faq: article.faq,
    tags: article.tags,
    published_at: new Date().toISOString(),
  };

  const bodyStr = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json',
  };

  if (pub.bearer_token) {
    headers.Authorization = `Bearer ${pub.bearer_token}`;
  }
  if (pub.hmac_secret) {
    headers['X-SEO-Signature-256'] =
      'sha256=' + crypto.createHmac('sha256', pub.hmac_secret).update(bodyStr).digest('hex');
  }

  const resp = await axios.post(pub.webhook_url, bodyStr, {
    headers,
    timeout: 20_000,
  });

  const base = (site.domain || '').replace(/\/$/, '');
  return {
    remotePostId: String(resp.data?.id || resp.data?.post_id || `wh-${Date.now()}`),
    publishedUrl: resp.data?.url || `${base}/blog/${article.slug}`,
    status: resp.data?.status || status,
    mockMode: false,
  };
}
