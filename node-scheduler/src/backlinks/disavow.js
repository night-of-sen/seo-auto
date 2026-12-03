/**
 * Google Search Console standard Disavow Links generator.
 * - UTF-8 (no BOM) plain text
 * - Automatically strips http://, https://, www., and paths for domain-level disavow
 * - Deduplicates entries cleanly and prepends audit metadata comments (#)
 */

export function normalizeDomainForDisavow(raw) {
  let s = String(raw || '').trim().toLowerCase();
  s = s.replace(/^domain:/i, '');
  if (s.startsWith('http://') || s.startsWith('https://')) {
    try {
      s = new URL(s).hostname.toLowerCase();
    } catch {
      s = s.replace(/^https?:\/\//, '').split('/')[0];
    }
  } else {
    s = s.split('/')[0];
  }
  s = s.replace(/^www\./, '').replace(/:\d+$/, '').trim();
  return s;
}

export function generateDisavowTxt({ siteId, siteDomain = '', links = [] }) {
  const seen = new Set();
  const entries = [];

  for (const item of links) {
    const scope = item.disavow_scope === 'url' ? 'url' : 'domain';
    if (scope === 'url' && item.source_url) {
      const cleanUrl = String(item.source_url).trim();
      if (cleanUrl && !seen.has(cleanUrl)) {
        seen.add(cleanUrl);
        entries.push(cleanUrl);
      }
    } else {
      const dom = normalizeDomainForDisavow(item.source_domain || item.source_url);
      if (!dom) continue;
      const line = `domain:${dom}`;
      if (!seen.has(line)) {
        seen.add(line);
        entries.push(line);
      }
    }
  }

  entries.sort();

  const header = [
    `# Google Disavow Links File`,
    `# Target Site: ${siteDomain || siteId}`,
    `# Generated At: ${new Date().toISOString()}`,
    `# Total Disavowed Entries: ${entries.length}`,
    `# Upload via: https://search.google.com/search-console/disavow-links`,
    ``,
  ];

  return header.join('\n') + entries.join('\n') + (entries.length ? '\n' : '');
}
