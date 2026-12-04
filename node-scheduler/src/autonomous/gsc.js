import crypto from 'node:crypto';
import axios from 'axios';
import { config } from '../config.js';

export function resolveGscServiceAccount(store = null) {
  const saved = store ? store.getSystemSetting('gsc_service_account') : null;
  const email = (saved?.client_email || config.autonomous.gscClientEmail || '').trim();
  const privateKey = (saved?.private_key || config.autonomous.gscPrivateKey || '').trim();
  return { email, privateKey, configured: Boolean(email && privateKey) };
}

export function isGscConfigured(store = null) {
  return resolveGscServiceAccount(store).configured;
}

function base64url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

async function getGoogleAccessToken(store = null) {
  const { email, privateKey: rawKey } = resolveGscServiceAccount(store);
  const privateKey = rawKey.replace(/\\n/g, '\n');
  const now = Math.floor(Date.now() / 1000);

  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(
    JSON.stringify({
      iss: email,
      scope: 'https://www.googleapis.com/auth/webmasters.readonly',
      aud: 'https://oauth2.googleapis.com/token',
      exp: now + 3600,
      iat: now,
    })
  );

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  const signature = signer
    .sign(privateKey, 'base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  const jwt = `${header}.${payload}.${signature}`;
  const resp = await axios.post(
    'https://oauth2.googleapis.com/token',
    new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }).toString(),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 12_000 }
  );
  return resp.data?.access_token;
}

function fmtDate(daysAgo) {
  const d = new Date(Date.now() - daysAgo * 86400_000);
  return d.toISOString().slice(0, 10);
}

async function queryGscPeriod(token, propertyUrl, startDate, endDate) {
  const encodedProp = encodeURIComponent(propertyUrl);
  const resp = await axios.post(
    `https://www.googleapis.com/webmasters/v3/sites/${encodedProp}/searchAnalytics/query`,
    {
      startDate,
      endDate,
      dimensions: ['page'],
      rowLimit: 250,
    },
    {
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      timeout: 15_000,
    }
  );
  const map = new Map();
  for (const r of resp.data?.rows || []) {
    const pageUrl = (r.keys?.[0] || '').replace(/\/+$/, '').toLowerCase();
    if (!pageUrl) continue;
    map.set(pageUrl, {
      clicks: Number(r.clicks || 0),
      impressions: Number(r.impressions || 0),
      ctr: Number(r.ctr || 0),
      position: Number(r.position || 0),
    });
  }
  return map;
}

/**
 * Fetch 14-day vs previous-14-day GSC metrics keyed by normalized URL.
 * Supports UI-saved global Service Account + optional per-site custom property URL (e.g. sc-domain:client.com).
 */
export async function fetchGscPageMetrics(siteDomain, { store = null, siteId = '' } = {}) {
  const sa = resolveGscServiceAccount(store);
  if (!sa.configured) {
    return { configured: false, service_email: '', matched_property: '', metrics: new Map(), error: null };
  }

  try {
    const token = await getGoogleAccessToken(store);
    const siteCreds = store && siteId ? store.getSiteCredentials(siteId) : {};
    const cleanHost = String(siteDomain || '').replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    const propCandidates = [];
    if (siteCreds?.gsc_property_url) {
      propCandidates.push(String(siteCreds.gsc_property_url).trim());
    }
    propCandidates.push(`sc-domain:${cleanHost}`, `https://${cleanHost}/`, `https://www.${cleanHost}/`);

    let recentMap = null;
    let prevMap = null;
    let matchedProp = '';
    let lastErr = null;

    for (const prop of [...new Set(propCandidates)]) {
      try {
        [recentMap, prevMap] = await Promise.all([
          queryGscPeriod(token, prop, fmtDate(16), fmtDate(2)),
          queryGscPeriod(token, prop, fmtDate(30), fmtDate(17)),
        ]);
        matchedProp = prop;
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err.response?.data?.error?.message || err.message;
      }
    }

    if (!recentMap) {
      return {
        configured: true,
        service_email: sa.email,
        matched_property: '',
        metrics: new Map(),
        error: lastErr || `请确认客户已在 GSC 将 ${sa.email} 添加为「受限」用户`,
      };
    }

    const combined = new Map();
    for (const [url, rec] of recentMap.entries()) {
      const prev = prevMap?.get(url) || null;
      const positionDrop = prev ? Number((rec.position - prev.position).toFixed(1)) : 0;
      combined.set(url, {
        ...rec,
        prev_position: prev?.position || null,
        position_drop: positionDrop,
      });
    }
    return {
      configured: true,
      service_email: sa.email,
      matched_property: matchedProp,
      metrics: combined,
      error: null,
    };
  } catch (err) {
    return {
      configured: true,
      service_email: sa.email,
      matched_property: '',
      metrics: new Map(),
      error: err.message,
    };
  }
}
