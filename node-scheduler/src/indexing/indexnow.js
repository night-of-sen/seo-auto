import axios from 'axios';
import { config } from '../config.js';
import { logger } from '../logger.js';

const INDEXNOW_ENDPOINT = 'https://api.indexnow.org/indexnow';

/**
 * Submit a freshly published URL to IndexNow (Bing, Yandex, Naver, Seznam, Copilot/ChatGPT search).
 * Non-blocking: returns status string and never fails an already-published article.
 */
export async function submitToIndexNow({ site, publishedUrl }) {
  if (!publishedUrl) return { status: 'skipped', reason: 'no_url' };

  const indexing = site.indexing || {};
  if (indexing.enabled === false) {
    return { status: 'skipped', reason: 'disabled' };
  }

  if (config.mockMode) {
    logger.info('Mock IndexNow submission', { siteId: site.id, publishedUrl });
    return { status: 'mock_submitted', provider: 'indexnow' };
  }

  const key = indexing.indexnow_key;
  if (!key) {
    return { status: 'skipped', reason: 'no_indexnow_key' };
  }

  try {
    const parsed = new URL(publishedUrl);
    const payload = {
      host: parsed.hostname,
      key,
      keyLocation: indexing.indexnow_key_location || `${parsed.origin}/${key}.txt`,
      urlList: [publishedUrl],
    };

    const resp = await axios.post(INDEXNOW_ENDPOINT, payload, {
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      timeout: 10_000,
    });

    if (resp.status >= 200 && resp.status < 300) {
      logger.info('IndexNow submitted successfully', { siteId: site.id, publishedUrl, httpStatus: resp.status });
      return { status: 'submitted', provider: 'indexnow', httpStatus: resp.status };
    }

    return { status: 'failed', reason: `HTTP ${resp.status}` };
  } catch (err) {
    logger.warn('IndexNow submission failed (non-blocking)', {
      siteId: site.id,
      publishedUrl,
      err: err.message,
    });
    return { status: 'failed', reason: err.message };
  }
}
