import axios from 'axios';
import { config } from '../config.js';
import { logger } from '../logger.js';

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Generate a valid RSS 2.0 XML feed of live Tier-1 backlinks for search engine discovery & indexing.
 */
export function buildBacklinkRssFeed({ assets = [], siteId = 'all', feedUrl = '' }) {
  const items = assets
    .filter((a) => a.source_url)
    .slice(0, 100)
    .map((a) => {
      const pubDate = new Date(a.created_at || Date.now()).toUTCString();
      const title = escapeXml(`[${a.channel}] ${a.anchor_text || a.target_url}`);
      const link = escapeXml(a.source_url);
      const desc = escapeXml(`Referenced resource: ${a.target_url} (${a.rel_type || 'link'})`);
      return `    <item>
      <title>${title}</title>
      <link>${link}</link>
      <guid isPermaLink="true">${link}</guid>
      <pubDate>${pubDate}</pubDate>
      <description>${desc}</description>
    </item>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>SEO Matrix Backlink Syndication Feed (${escapeXml(siteId)})</title>
    <link>${escapeXml(feedUrl || 'https://example.com')}</link>
    <description>Automated white-hat syndicated references and technical guides.</description>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
${items}
  </channel>
</rss>`;
}

/**
 * Ping standard public discovery endpoints (Ping-O-Matic & WebSub) to accelerate indexing of newly built backlinks.
 */
export async function pingBacklinkUrls({ title = 'SEO Matrix Update', urls = [], feedUrl = '' }) {
  const cleanUrls = (urls || []).filter((u) => typeof u === 'string' && u.startsWith('http'));
  if (!cleanUrls.length && !feedUrl) {
    return { pinged: 0, results: [] };
  }

  if (config.mockMode) {
    return {
      pinged: cleanUrls.length + (feedUrl ? 1 : 0),
      results: [{ service: 'mock_ping', ok: true, count: cleanUrls.length }],
    };
  }

  const results = [];
  const targets = cleanUrls.slice(0, 8);

  // 1. Ping-O-Matic XML-RPC ping for each newly published Tier-1 backlink URL
  for (const url of targets) {
    try {
      const xmlBody = `<?xml version="1.0"?>
<methodCall>
  <methodName>weblogUpdates.ping</methodName>
  <params>
    <param><value>${escapeXml(title.slice(0, 80))}</value></param>
    <param><value>${escapeXml(url)}</value></param>
  </params>
</methodCall>`;
      const resp = await axios.post('http://rpc.pingomatic.com/', xmlBody, {
        headers: { 'Content-Type': 'text/xml' },
        timeout: 6000,
      });
      results.push({ service: 'pingomatic', url, ok: resp.status < 400 });
    } catch (err) {
      results.push({ service: 'pingomatic', url, ok: false, error: err.message });
    }
  }

  // 2. WebSub / PubSubHubbub ping if feedUrl is publicly reachable
  if (feedUrl && feedUrl.startsWith('http') && !feedUrl.includes('127.0.0.1') && !feedUrl.includes('localhost')) {
    try {
      const params = new URLSearchParams({ 'hub.mode': 'publish', 'hub.url': feedUrl });
      const resp = await axios.post('https://pubsubhubbub.appspot.com/', params.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 6000,
      });
      results.push({ service: 'websub', url: feedUrl, ok: resp.status < 400 });
    } catch (err) {
      results.push({ service: 'websub', url: feedUrl, ok: false, error: err.message });
    }
  }

  const okCount = results.filter((r) => r.ok).length;
  logger.info('Backlink indexing ping completed', { attempted: results.length, okCount });
  return { pinged: okCount, results };
}
