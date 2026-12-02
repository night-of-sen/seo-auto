import axios from 'axios';
import { config } from '../config.js';
import { uploadImageToWordPress } from '../media/images.js';

function buildSeoMeta(article, seoPlugin = 'rankmath') {
  if (seoPlugin === 'yoast') {
    return {
      _yoast_wpseo_title: article.meta_title,
      _yoast_wpseo_metadesc: article.meta_description,
      _yoast_wpseo_focuskw: article.focus_keyword,
    };
  }
  return {
    rank_math_title: article.meta_title,
    rank_math_description: article.meta_description,
    rank_math_focus_keyword: article.focus_keyword,
  };
}

export async function publishToWordPress({
  site,
  article,
  renderedHtml,
  publishStatus,
  featuredImage,
}) {
  const pub = site.publish || {};
  const status = publishStatus || pub.default_status || 'publish';

  if (config.mockMode) {
    const mockId = `wp-mock-${Date.now()}`;
    const base = (site.domain || 'https://example.com').replace(/\/$/, '');
    return {
      remotePostId: mockId,
      publishedUrl: `${base}/${article.slug}/`,
      status,
      featuredMediaId: featuredImage ? 'mock-media-1' : null,
      mockMode: true,
    };
  }

  if (!pub.wp_api_base || !pub.wp_username || !pub.wp_app_password) {
    throw new Error(`WordPress credentials incomplete for site "${site.id}"`);
  }

  const authHeader =
    'Basic ' + Buffer.from(`${pub.wp_username}:${pub.wp_app_password}`).toString('base64');

  const featuredMediaId = featuredImage
    ? await uploadImageToWordPress({
        wpApiBase: pub.wp_api_base,
        authHeader,
        image: featuredImage,
        slug: article.slug,
      })
    : null;

  const payload = {
    title: article.title,
    slug: article.slug,
    content: renderedHtml,
    status,
    excerpt: article.meta_description,
    categories: pub.default_category_ids || [1],
    author: pub.author_id || 1,
    meta: buildSeoMeta(article, pub.seo_plugin),
  };

  if (featuredMediaId) {
    payload.featured_media = featuredMediaId;
  }

  const url = `${pub.wp_api_base.replace(/\/$/, '')}/posts`;
  const resp = await axios.post(url, payload, {
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/json',
    },
    timeout: 20_000,
  });

  return {
    remotePostId: String(resp.data?.id || ''),
    publishedUrl: resp.data?.link || `${site.domain}/${article.slug}/`,
    status: resp.data?.status || status,
    featuredMediaId,
    mockMode: false,
  };
}
