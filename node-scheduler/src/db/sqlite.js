import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function normalizeKeyword(keyword) {
  return String(keyword || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function makeIdempotencyKey(siteId, keyword) {
  const norm = `${siteId}::${normalizeKeyword(keyword)}`;
  return crypto.createHash('sha256').update(norm).digest('hex');
}

export function createDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS articles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      idempotency_key TEXT NOT NULL UNIQUE,
      site_id TEXT NOT NULL,
      keyword TEXT NOT NULL,
      intent TEXT DEFAULT 'informational',
      publish_status TEXT DEFAULT 'publish',
      state TEXT NOT NULL DEFAULT 'queued_scrape',
      serp_json TEXT,
      generated_json TEXT,
      rendered_html TEXT,
      remote_post_id TEXT,
      published_url TEXT,
      scheduled_publish_at TEXT,
      published_at TEXT,
      error_message TEXT,
      scrape_cost_usd REAL DEFAULT 0,
      llm_tokens_used INTEGER DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_articles_site_state ON articles(site_id, state);
    CREATE INDEX IF NOT EXISTS idx_articles_site_scheduled ON articles(site_id, scheduled_publish_at);
  `);

  // Safe idempotent schema migrations for existing KVM2 SQLite volumes
  const existingCols = new Set(
    db.prepare(`PRAGMA table_info(articles)`).all().map((c) => c.name)
  );
  const migrations = [
    ['featured_image_url', 'TEXT'],
    ['indexed_status', 'TEXT'],
    ['indexed_at', 'TEXT'],
  ];
  for (const [col, colType] of migrations) {
    if (!existingCols.has(col)) {
      db.exec(`ALTER TABLE articles ADD COLUMN ${col} ${colType};`);
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS existing_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT NOT NULL,
      url TEXT NOT NULL,
      title TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(site_id, url)
    );
    CREATE INDEX IF NOT EXISTS idx_existing_links_site ON existing_links(site_id);

    CREATE TABLE IF NOT EXISTS sites (
      site_id TEXT PRIMARY KEY,
      config_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS keyword_pool (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT NOT NULL,
      seed_keyword TEXT DEFAULT '',
      keyword TEXT NOT NULL,
      search_volume INTEGER DEFAULT 0,
      keyword_difficulty INTEGER DEFAULT 0,
      cpc REAL DEFAULT 0,
      intent TEXT DEFAULT 'informational',
      status TEXT NOT NULL DEFAULT 'new',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(site_id, keyword)
    );
    CREATE INDEX IF NOT EXISTS idx_kw_pool_site_status ON keyword_pool(site_id, status);

    CREATE TABLE IF NOT EXISTS media_assets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT DEFAULT '',
      media_type TEXT NOT NULL,
      provider TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'completed',
      asset_url TEXT DEFAULT '',
      external_job_id TEXT DEFAULT '',
      error_message TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS backlink_prospects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT NOT NULL,
      source_url TEXT NOT NULL,
      source_domain TEXT NOT NULL,
      discovery_type TEXT DEFAULT 'guest_post',
      cms_fingerprint TEXT DEFAULT 'unknown',
      contact_email TEXT DEFAULT '',
      page_title TEXT DEFAULT '',
      page_excerpt TEXT DEFAULT '',
      relevance_score INTEGER DEFAULT 0,
      status TEXT DEFAULT 'new',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(site_id, source_url)
    );
    CREATE INDEX IF NOT EXISTS idx_bl_prospects_site ON backlink_prospects(site_id, status);

    CREATE TABLE IF NOT EXISTS backlink_assets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT NOT NULL,
      article_id INTEGER,
      channel TEXT NOT NULL,
      source_url TEXT NOT NULL,
      target_url TEXT NOT NULL,
      anchor_text TEXT DEFAULT '',
      rel_type TEXT DEFAULT 'unknown',
      http_status INTEGER DEFAULT 0,
      is_live INTEGER DEFAULT 1,
      last_checked_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(site_id, source_url, target_url)
    );
    CREATE INDEX IF NOT EXISTS idx_bl_assets_site ON backlink_assets(site_id);

    CREATE TABLE IF NOT EXISTS toxic_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT NOT NULL,
      source_url TEXT NOT NULL,
      source_domain TEXT NOT NULL,
      target_url TEXT DEFAULT '',
      anchor_text TEXT DEFAULT '',
      risk_score INTEGER DEFAULT 0,
      risk_reasons TEXT DEFAULT '[]',
      risk_level TEXT DEFAULT 'safe',
      disavow_selected INTEGER DEFAULT 0,
      disavow_scope TEXT DEFAULT 'domain',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(site_id, source_url)
    );
    CREATE INDEX IF NOT EXISTS idx_toxic_site_level ON toxic_links(site_id, risk_level);

    CREATE TABLE IF NOT EXISTS outreach_drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT NOT NULL,
      prospect_id INTEGER,
      draft_type TEXT DEFAULT 'outreach_email',
      subject TEXT DEFAULT '',
      body TEXT NOT NULL,
      target_url TEXT DEFAULT '',
      status TEXT DEFAULT 'draft',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS social_fissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT NOT NULL,
      article_id INTEGER,
      platform TEXT NOT NULL,
      title TEXT DEFAULT '',
      content TEXT NOT NULL,
      target_url TEXT DEFAULT '',
      status TEXT DEFAULT 'draft',
      published_url TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_fissions_site ON social_fissions(site_id, platform);

    CREATE TABLE IF NOT EXISTS community_leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT NOT NULL,
      platform TEXT DEFAULT 'reddit',
      post_url TEXT NOT NULL,
      title TEXT NOT NULL,
      snippet TEXT DEFAULT '',
      subreddit TEXT DEFAULT '',
      intent_score INTEGER DEFAULT 0,
      suggested_reply TEXT DEFAULT '',
      status TEXT DEFAULT 'new',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(site_id, post_url)
    );
    CREATE INDEX IF NOT EXISTS idx_leads_site_score ON community_leads(site_id, intent_score);

    CREATE TABLE IF NOT EXISTS seo_heal_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT NOT NULL,
      article_id INTEGER,
      action_type TEXT NOT NULL,
      target_url TEXT DEFAULT '',
      summary TEXT DEFAULT '',
      status TEXT DEFAULT 'done',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_heal_logs_site ON seo_heal_logs(site_id, action_type);

    CREATE TABLE IF NOT EXISTS site_policies (
      site_id TEXT PRIMARY KEY,
      policy_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS broken_link_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT NOT NULL,
      source_page TEXT NOT NULL,
      broken_url TEXT NOT NULL,
      anchor_text TEXT DEFAULT '',
      contact_email TEXT DEFAULT '',
      article_id INTEGER,
      email_subject TEXT DEFAULT '',
      email_body TEXT DEFAULT '',
      status TEXT DEFAULT 'awaiting_article',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_broken_tasks_article ON broken_link_tasks(article_id);
    CREATE INDEX IF NOT EXISTS idx_broken_tasks_site ON broken_link_tasks(site_id, status);

    CREATE TABLE IF NOT EXISTS system_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS site_credentials (
      site_id TEXT PRIMARY KEY,
      creds_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // Safe schema migration for existing SQLite databases
  try {
    db.exec(`ALTER TABLE community_leads ADD COLUMN linked_article_id INTEGER`);
  } catch {
    // Column already exists
  }

  const insertStmt = db.prepare(`
    INSERT INTO articles (idempotency_key, site_id, keyword, intent, publish_status, state)
    VALUES (?, ?, ?, ?, ?, 'queued_scrape')
  `);

  const findByKeyStmt = db.prepare(`SELECT * FROM articles WHERE idempotency_key = ?`);
  const findByIdStmt = db.prepare(`SELECT * FROM articles WHERE id = ?`);

  return {
    db,

    upsertKeyword({ siteId, keyword, intent = 'informational', publishStatus = 'publish' }) {
      const cleaned = normalizeKeyword(keyword);
      const key = makeIdempotencyKey(siteId, cleaned);
      const existing = findByKeyStmt.get(key);
      if (existing) {
        return { created: false, article: existing };
      }
      const info = insertStmt.run(key, siteId, cleaned, intent, publishStatus);
      return { created: true, article: findByIdStmt.get(Number(info.lastInsertRowid)) };
    },

    getArticleById(id) {
      return findByIdStmt.get(id);
    },

    updateState(id, state, extra = {}) {
      const fields = ['state = ?', "updated_at = datetime('now')"];
      const values = [state];

      const allowed = [
        'serp_json',
        'generated_json',
        'rendered_html',
        'remote_post_id',
        'published_url',
        'scheduled_publish_at',
        'published_at',
        'error_message',
        'scrape_cost_usd',
        'llm_tokens_used',
        'featured_image_url',
        'indexed_status',
        'indexed_at',
      ];

      for (const col of allowed) {
        if (extra[col] !== undefined) {
          fields.push(`${col} = ?`);
          values.push(extra[col]);
        }
      }

      values.push(id);
      db.prepare(`UPDATE articles SET ${fields.join(', ')} WHERE id = ?`).run(...values);
      return findByIdStmt.get(id);
    },

    /**
     * Compute the next drip-feed publish slot for a site so articles never burst
     * faster than dripIntervalMinutes or exceed dailyLimit per 24h window.
     */
    reserveDripPublishDelayMs(siteId, { dailyLimit = 10, dripIntervalMinutes = 60 } = {}) {
      const nowMs = Date.now();
      const row = db
        .prepare(
          `SELECT MAX(scheduled_publish_at) AS last_scheduled,
                  MAX(published_at) AS last_published
           FROM articles
           WHERE site_id = ?`
        )
        .get(siteId);

      const intervalMs = Math.max(1, dripIntervalMinutes) * 60 * 1000;
      const minSpacingFromDailyMs = Math.ceil((24 * 60 * 60 * 1000) / Math.max(1, dailyLimit));
      const effectiveSpacingMs = Math.max(intervalMs, minSpacingFromDailyMs);

      const candidates = [row?.last_scheduled, row?.last_published]
        .map((v) => (v ? Date.parse(v) : NaN))
        .filter((t) => !Number.isNaN(t));
      const lastMs = candidates.length ? Math.max(...candidates) : NaN;

      let nextSlotMs = nowMs;
      if (!Number.isNaN(lastMs) && lastMs + effectiveSpacingMs > nowMs) {
        nextSlotMs = lastMs + effectiveSpacingMs;
      }

      return {
        delayMs: Math.max(0, nextSlotMs - nowMs),
        scheduledIso: new Date(nextSlotMs).toISOString(),
      };
    },

    /**
     * Hard publish-time rate-limit check enforced by publishWorker right before publishing.
     * Guarantees a site NEVER exceeds dailyLimit in any rolling 24h window or bursts within effectiveSpacingMs,
     * even if dailyLimit was lowered after jobs were already queued or containers restarted.
     */
    checkPublishRateLimit(siteId, { dailyLimit = 10, dripIntervalMinutes = 60 } = {}) {
      const nowMs = Date.now();
      const window24hIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
      const recent = db
        .prepare(
          `SELECT published_at FROM articles
           WHERE site_id = ? AND state = 'published' AND published_at IS NOT NULL AND published_at >= ?
           ORDER BY published_at ASC`
        )
        .all(siteId, window24hIso);

      const effectiveLimit = Math.max(1, Number(dailyLimit) || 1);
      const intervalMs = Math.max(1, Number(dripIntervalMinutes) || 60) * 60 * 1000;
      const minSpacingFromDailyMs = Math.ceil((24 * 60 * 60 * 1000) / effectiveLimit);
      const effectiveSpacingMs = Math.max(intervalMs, minSpacingFromDailyMs);

      if (recent.length >= effectiveLimit) {
        const oldestMs = Date.parse(recent[0].published_at);
        const nextAllowedMs = Number.isNaN(oldestMs)
          ? nowMs + effectiveSpacingMs
          : Math.max(nowMs + 60_000, oldestMs + 24 * 60 * 60 * 1000 + 60_000);
        return {
          allowed: false,
          reason: `daily_limit (${recent.length}/${effectiveLimit} in last 24h)`,
          waitMs: nextAllowedMs - nowMs,
          nextSlotIso: new Date(nextAllowedMs).toISOString(),
        };
      }

      if (recent.length > 0) {
        const latestMs = Date.parse(recent[recent.length - 1].published_at);
        if (!Number.isNaN(latestMs) && latestMs + effectiveSpacingMs > nowMs) {
          const nextAllowedMs = latestMs + effectiveSpacingMs + 30_000;
          return {
            allowed: false,
            reason: `drip_interval (${Math.round(effectiveSpacingMs / 60000)}m spacing)`,
            waitMs: nextAllowedMs - nowMs,
            nextSlotIso: new Date(nextAllowedMs).toISOString(),
          };
        }
      }

      return { allowed: true, reason: 'ok', waitMs: 0, nextSlotIso: new Date(nowMs).toISOString() };
    },

    saveExistingLinks(siteId, urls = []) {
      const stmt = db.prepare(`
        INSERT OR IGNORE INTO existing_links (site_id, url, title)
        VALUES (?, ?, ?)
      `);
      let inserted = 0;
      for (const rawUrl of urls) {
        if (!rawUrl || typeof rawUrl !== 'string') continue;
        // Derive a readable anchor hint from the URL slug
        const slug = rawUrl.replace(/\/+$/, '').split('/').pop() || rawUrl;
        const title = slug.replace(/[-_]+/g, ' ').trim();
        const info = stmt.run(siteId, rawUrl, title);
        if (info.changes > 0) inserted += 1;
      }
      return inserted;
    },

    getRecentPublishedLinks(siteId, limit = 8) {
      const published = db
        .prepare(
          `SELECT keyword, published_url,
                  json_extract(generated_json, '$.title') AS title
           FROM articles
           WHERE site_id = ? AND state = 'published' AND published_url IS NOT NULL
           ORDER BY id DESC
           LIMIT ?`
        )
        .all(siteId, limit);

      if (published.length >= limit) return published;

      const remaining = limit - published.length;
      const existing = db
        .prepare(
          `SELECT title AS keyword, url AS published_url, title
           FROM existing_links
           WHERE site_id = ?
           ORDER BY id DESC
           LIMIT ?`
        )
        .all(siteId, remaining);

      return [...published, ...existing];
    },

    listArticles({ siteId, state, limit = 50, offset = 0 } = {}) {
      const where = [];
      const params = [];
      if (siteId) {
        where.push('site_id = ?');
        params.push(siteId);
      }
      if (state) {
        where.push('state = ?');
        params.push(state);
      }
      const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
      return db
        .prepare(
          `SELECT id, site_id, keyword, intent, publish_status, state,
                  remote_post_id, published_url, featured_image_url, indexed_status,
                  scheduled_publish_at, published_at,
                  scrape_cost_usd, llm_tokens_used, error_message, created_at, updated_at
           FROM articles ${clause}
           ORDER BY id DESC
           LIMIT ? OFFSET ?`
        )
        .all(...params, limit, offset);
    },

    getStats() {
      const byState = db
        .prepare(`SELECT site_id, state, COUNT(*) AS count FROM articles GROUP BY site_id, state`)
        .all();
      const totals = db
        .prepare(
          `SELECT COUNT(*) AS total_articles,
                  SUM(CASE WHEN state = 'published' THEN 1 ELSE 0 END) AS total_published,
                  COALESCE(SUM(scrape_cost_usd), 0) AS total_scrape_cost_usd,
                  COALESCE(SUM(llm_tokens_used), 0) AS total_llm_tokens
           FROM articles`
        )
        .get();
      return { totals, byState };
    },

    getDailySummary() {
      const last24hBySite = db
        .prepare(
          `SELECT site_id,
                  SUM(CASE WHEN state = 'published' THEN 1 ELSE 0 END) AS published,
                  SUM(CASE WHEN state LIKE 'failed_%' THEN 1 ELSE 0 END) AS failed,
                  SUM(CASE WHEN state NOT IN ('published') AND state NOT LIKE 'failed_%' THEN 1 ELSE 0 END) AS pending
           FROM articles
           WHERE updated_at >= datetime('now', '-1 day')
           GROUP BY site_id`
        )
        .all();
      const totals = db
        .prepare(
          `SELECT COUNT(*) AS total_articles,
                  COALESCE(SUM(CASE WHEN state = 'published' THEN 1 ELSE 0 END), 0) AS total_published,
                  COALESCE(SUM(scrape_cost_usd), 0) AS total_scrape_cost_usd,
                  COALESCE(SUM(llm_tokens_used), 0) AS total_llm_tokens
           FROM articles`
        )
        .get();
      return { totals, last24hBySite };
    },

    listDynamicSites() {
      const rows = db.prepare(`SELECT site_id, config_json, updated_at FROM sites ORDER BY site_id ASC`).all();
      const map = {};
      for (const r of rows) {
        try {
          map[r.site_id] = JSON.parse(r.config_json);
        } catch {
          // ignore malformed row
        }
      }
      return map;
    },

    upsertDynamicSite(siteId, configObj) {
      db.prepare(`
        INSERT INTO sites (site_id, config_json, updated_at)
        VALUES (?, ?, datetime('now'))
        ON CONFLICT(site_id) DO UPDATE SET
          config_json = excluded.config_json,
          updated_at = datetime('now')
      `).run(siteId, JSON.stringify(configObj));
      return { site_id: siteId, ...configObj };
    },

    deleteDynamicSite(siteId) {
      const info = db.prepare(`DELETE FROM sites WHERE site_id = ?`).run(siteId);
      return info.changes > 0;
    },

    upsertPoolKeywords(siteId, seedKeyword, ideas = []) {
      const existsInArticlesStmt = db.prepare(
        `SELECT 1 FROM articles WHERE site_id = ? AND keyword = ? LIMIT 1`
      );
      const stmt = db.prepare(`
        INSERT INTO keyword_pool (site_id, seed_keyword, keyword, search_volume, keyword_difficulty, cpc, intent, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'new')
        ON CONFLICT(site_id, keyword) DO UPDATE SET
          search_volume = MAX(keyword_pool.search_volume, excluded.search_volume),
          keyword_difficulty = CASE WHEN excluded.keyword_difficulty > 0 THEN excluded.keyword_difficulty ELSE keyword_pool.keyword_difficulty END,
          cpc = CASE WHEN excluded.cpc > 0 THEN excluded.cpc ELSE keyword_pool.cpc END
      `);
      let added = 0;
      for (const idea of ideas) {
        const kw = normalizeKeyword(idea.keyword);
        if (!kw || kw.length < 2) continue;
        // Never pollute keyword pool with keywords already published or queued in articles
        if (existsInArticlesStmt.get(siteId, kw)) continue;
        const info = stmt.run(
          siteId,
          seedKeyword || '',
          kw,
          Number(idea.search_volume || 0),
          Number(idea.keyword_difficulty || 0),
          Number(idea.cpc || 0),
          idea.intent || 'informational'
        );
        if (info.changes > 0) added += 1;
      }
      return added;
    },

    listPoolKeywords({ siteId, status, limit = 100 } = {}) {
      const where = [
        `NOT EXISTS (SELECT 1 FROM articles a WHERE a.site_id = keyword_pool.site_id AND a.keyword = keyword_pool.keyword)`,
      ];
      const params = [];
      if (siteId) {
        where.push('keyword_pool.site_id = ?');
        params.push(siteId);
      }
      if (status) {
        where.push('keyword_pool.status = ?');
        params.push(status);
      }
      const clause = `WHERE ${where.join(' AND ')}`;
      return db
        .prepare(
          `SELECT id, site_id, seed_keyword, keyword, search_volume, keyword_difficulty, cpc, intent, status, created_at
           FROM keyword_pool ${clause}
           ORDER BY search_volume DESC, id DESC
           LIMIT ?`
        )
        .all(...params, limit);
    },

    getPoolKeywordsByIds(ids = []) {
      if (!ids.length) return [];
      const placeholders = ids.map(() => '?').join(',');
      return db
        .prepare(`SELECT * FROM keyword_pool WHERE id IN (${placeholders})`)
        .all(...ids);
    },

    markPoolKeywordsStatus(ids = [], status = 'queued') {
      if (!ids.length) return 0;
      const placeholders = ids.map(() => '?').join(',');
      const info = db
        .prepare(`UPDATE keyword_pool SET status = ? WHERE id IN (${placeholders})`)
        .run(status, ...ids);
      return info.changes;
    },

    deletePoolKeywords(ids = []) {
      if (!ids.length) return 0;
      const placeholders = ids.map(() => '?').join(',');
      const info = db
        .prepare(`DELETE FROM keyword_pool WHERE id IN (${placeholders})`)
        .run(...ids);
      return info.changes;
    },

    createMediaAsset({ siteId = '', mediaType, provider, prompt, status = 'completed', assetUrl = '', externalJobId = '', errorMessage = '' }) {
      const info = db
        .prepare(
          `INSERT INTO media_assets (site_id, media_type, provider, prompt, status, asset_url, external_job_id, error_message)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(siteId, mediaType, provider, prompt, status, assetUrl, externalJobId, errorMessage);
      return db.prepare(`SELECT * FROM media_assets WHERE id = ?`).get(Number(info.lastInsertRowid));
    },

    listMediaAssets({ mediaType, limit = 30 } = {}) {
      if (mediaType) {
        return db
          .prepare(`SELECT * FROM media_assets WHERE media_type = ? ORDER BY id DESC LIMIT ?`)
          .all(mediaType, limit);
      }
      return db.prepare(`SELECT * FROM media_assets ORDER BY id DESC LIMIT ?`).all(limit);
    },

    // --- Backlink Engine CRUD ---
    upsertBacklinkProspects(siteId, prospects = []) {
      const stmt = db.prepare(`
        INSERT INTO backlink_prospects
          (site_id, source_url, source_domain, discovery_type, cms_fingerprint, contact_email, page_title, page_excerpt, relevance_score, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new')
        ON CONFLICT(site_id, source_url) DO UPDATE SET
          cms_fingerprint = excluded.cms_fingerprint,
          contact_email = CASE WHEN excluded.contact_email != '' THEN excluded.contact_email ELSE backlink_prospects.contact_email END,
          relevance_score = MAX(backlink_prospects.relevance_score, excluded.relevance_score)
      `);
      let count = 0;
      for (const p of prospects) {
        if (!p.source_url) continue;
        const info = stmt.run(
          siteId,
          p.source_url,
          p.source_domain || '',
          p.discovery_type || 'guest_post',
          p.cms_fingerprint || 'unknown',
          p.contact_email || '',
          p.page_title || '',
          p.page_excerpt || '',
          Number(p.relevance_score || 60)
        );
        if (info.changes > 0) count += 1;
      }
      return count;
    },

    listBacklinkProspects({ siteId, limit = 80 } = {}) {
      if (siteId) {
        return db
          .prepare(`SELECT * FROM backlink_prospects WHERE site_id = ? ORDER BY relevance_score DESC, id DESC LIMIT ?`)
          .all(siteId, limit);
      }
      return db
        .prepare(`SELECT * FROM backlink_prospects ORDER BY relevance_score DESC, id DESC LIMIT ?`)
        .all(limit);
    },

    getBacklinkProspectById(id) {
      return db.prepare(`SELECT * FROM backlink_prospects WHERE id = ?`).get(id);
    },

    updateBacklinkProspectStatus(id, status) {
      db.prepare(`UPDATE backlink_prospects SET status = ? WHERE id = ?`).run(status, id);
    },

    createOutreachDraft({ siteId, prospectId = null, draftType = 'outreach_email', subject = '', body, targetUrl = '' }) {
      const info = db
        .prepare(
          `INSERT INTO outreach_drafts (site_id, prospect_id, draft_type, subject, body, target_url, status)
           VALUES (?, ?, ?, ?, ?, ?, 'draft')`
        )
        .run(siteId, prospectId, draftType, subject, body, targetUrl);
      return db.prepare(`SELECT * FROM outreach_drafts WHERE id = ?`).get(Number(info.lastInsertRowid));
    },

    listOutreachDrafts({ siteId, limit = 40 } = {}) {
      if (siteId) {
        return db
          .prepare(`SELECT * FROM outreach_drafts WHERE site_id = ? ORDER BY id DESC LIMIT ?`)
          .all(siteId, limit);
      }
      return db.prepare(`SELECT * FROM outreach_drafts ORDER BY id DESC LIMIT ?`).all(limit);
    },

    upsertBacklinkAsset({ siteId, articleId = null, channel, sourceUrl, targetUrl, anchorText = '', relType = 'unknown', httpStatus = 200, isLive = 1 }) {
      db.prepare(`
        INSERT INTO backlink_assets
          (site_id, article_id, channel, source_url, target_url, anchor_text, rel_type, http_status, is_live, last_checked_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(site_id, source_url, target_url) DO UPDATE SET
          rel_type = excluded.rel_type,
          http_status = excluded.http_status,
          is_live = excluded.is_live,
          last_checked_at = datetime('now')
      `).run(siteId, articleId, channel, sourceUrl, targetUrl, anchorText, relType, httpStatus, isLive ? 1 : 0);
      return db
        .prepare(`SELECT * FROM backlink_assets WHERE site_id = ? AND source_url = ? AND target_url = ?`)
        .get(siteId, sourceUrl, targetUrl);
    },

    listBacklinkAssets({ siteId, limit = 100 } = {}) {
      if (siteId) {
        return db
          .prepare(`SELECT * FROM backlink_assets WHERE site_id = ? ORDER BY id DESC LIMIT ?`)
          .all(siteId, limit);
      }
      return db.prepare(`SELECT * FROM backlink_assets ORDER BY id DESC LIMIT ?`).all(limit);
    },

    getBacklinkAssetById(id) {
      return db.prepare(`SELECT * FROM backlink_assets WHERE id = ?`).get(id);
    },

    updateBacklinkAssetVerification(id, { httpStatus, isLive, relType }) {
      db.prepare(
        `UPDATE backlink_assets SET http_status = ?, is_live = ?, rel_type = ?, last_checked_at = datetime('now') WHERE id = ?`
      ).run(httpStatus, isLive ? 1 : 0, relType, id);
      return db.prepare(`SELECT * FROM backlink_assets WHERE id = ?`).get(id);
    },

    upsertToxicLinks(siteId, results = []) {
      const stmt = db.prepare(`
        INSERT INTO toxic_links
          (site_id, source_url, source_domain, target_url, anchor_text, risk_score, risk_reasons, risk_level, disavow_selected, disavow_scope)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'domain')
        ON CONFLICT(site_id, source_url) DO UPDATE SET
          risk_score = excluded.risk_score,
          risk_reasons = excluded.risk_reasons,
          risk_level = excluded.risk_level
      `);
      let saved = 0;
      for (const r of results) {
        const autoSelect = r.risk_level === 'toxic' ? 1 : 0;
        const info = stmt.run(
          siteId,
          r.source_url,
          r.source_domain || '',
          r.target_url || '',
          r.anchor_text || '',
          Number(r.risk_score || 0),
          JSON.stringify(r.risk_reasons || []),
          r.risk_level || 'safe',
          autoSelect
        );
        if (info.changes > 0) saved += 1;
      }
      return saved;
    },

    listToxicLinks({ siteId, riskLevel, onlySelected = false, limit = 200 } = {}) {
      const where = [];
      const params = [];
      if (siteId) {
        where.push('site_id = ?');
        params.push(siteId);
      }
      if (riskLevel) {
        where.push('risk_level = ?');
        params.push(riskLevel);
      }
      if (onlySelected) {
        where.push('disavow_selected = 1');
      }
      const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
      return db
        .prepare(`SELECT * FROM toxic_links ${clause} ORDER BY risk_score DESC, id DESC LIMIT ?`)
        .all(...params, limit);
    },

    updateToxicLinkSelection(id, { disavowSelected, disavowScope }) {
      const fields = [];
      const vals = [];
      if (disavowSelected !== undefined) {
        fields.push('disavow_selected = ?');
        vals.push(disavowSelected ? 1 : 0);
      }
      if (disavowScope === 'domain' || disavowScope === 'url') {
        fields.push('disavow_scope = ?');
        vals.push(disavowScope);
      }
      if (!fields.length) return null;
      vals.push(id);
      db.prepare(`UPDATE toxic_links SET ${fields.join(', ')} WHERE id = ?`).run(...vals);
      return db.prepare(`SELECT * FROM toxic_links WHERE id = ?`).get(id);
    },

    // --- Autonomous Engine: Social Fissions, Community Radar & Self-Healing SEO ---
    createSocialFission({ siteId, articleId = null, platform, title = '', content, targetUrl = '', status = 'draft', publishedUrl = '' }) {
      const info = db
        .prepare(
          `INSERT INTO social_fissions (site_id, article_id, platform, title, content, target_url, status, published_url)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(siteId, articleId, platform, title, content, targetUrl, status, publishedUrl);
      return db.prepare(`SELECT * FROM social_fissions WHERE id = ?`).get(Number(info.lastInsertRowid));
    },

    listSocialFissions({ siteId, platform, limit = 60 } = {}) {
      const where = [];
      const params = [];
      if (siteId) { where.push('site_id = ?'); params.push(siteId); }
      if (platform) { where.push('platform = ?'); params.push(platform); }
      const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
      return db.prepare(`SELECT * FROM social_fissions ${clause} ORDER BY id DESC LIMIT ?`).all(...params, limit);
    },

    getSocialFissionById(id) {
      return db.prepare(`SELECT * FROM social_fissions WHERE id = ?`).get(id);
    },

    updateSocialFissionResult(id, { status, publishedUrl }) {
      db.prepare(`UPDATE social_fissions SET status = ?, published_url = ? WHERE id = ?`).run(status, publishedUrl || '', id);
      return db.prepare(`SELECT * FROM social_fissions WHERE id = ?`).get(id);
    },

    upsertCommunityLead({ siteId, platform = 'reddit', postUrl, title, snippet = '', subreddit = '', intentScore = 0, suggestedReply = '', status = 'new' }) {
      const existing = db.prepare(`SELECT id FROM community_leads WHERE site_id = ? AND post_url = ?`).get(siteId, postUrl);
      if (existing) {
        return { created: false, lead: db.prepare(`SELECT * FROM community_leads WHERE id = ?`).get(existing.id) };
      }
      const info = db
        .prepare(
          `INSERT INTO community_leads (site_id, platform, post_url, title, snippet, subreddit, intent_score, suggested_reply, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(siteId, platform, postUrl, title, snippet, subreddit, intentScore, suggestedReply, status);
      return {
        created: true,
        lead: db.prepare(`SELECT * FROM community_leads WHERE id = ?`).get(Number(info.lastInsertRowid)),
      };
    },

    listCommunityLeads({ siteId, limit = 60 } = {}) {
      if (siteId) {
        return db
          .prepare(`SELECT * FROM community_leads WHERE site_id = ? ORDER BY intent_score DESC, id DESC LIMIT ?`)
          .all(siteId, limit);
      }
      return db
        .prepare(`SELECT * FROM community_leads ORDER BY intent_score DESC, id DESC LIMIT ?`)
        .all(limit);
    },

    updateCommunityLeadStatus(id, status) {
      db.prepare(`UPDATE community_leads SET status = ? WHERE id = ?`).run(status, id);
      return db.prepare(`SELECT * FROM community_leads WHERE id = ?`).get(id);
    },

    createHealLog({ siteId, articleId = null, actionType, targetUrl = '', summary = '', status = 'done' }) {
      const info = db
        .prepare(
          `INSERT INTO seo_heal_logs (site_id, article_id, action_type, target_url, summary, status)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(siteId, articleId, actionType, targetUrl, summary, status);
      return db.prepare(`SELECT * FROM seo_heal_logs WHERE id = ?`).get(Number(info.lastInsertRowid));
    },

    listHealLogs({ siteId, limit = 60 } = {}) {
      if (siteId) {
        return db.prepare(`SELECT * FROM seo_heal_logs WHERE site_id = ? ORDER BY id DESC LIMIT ?`).all(siteId, limit);
      }
      return db.prepare(`SELECT * FROM seo_heal_logs ORDER BY id DESC LIMIT ?`).all(limit);
    },

    getAutonomousOverview() {
      const totalFissions = db.prepare(`SELECT COUNT(*) AS c FROM social_fissions`).get()?.c || 0;
      const totalLeads = db.prepare(`SELECT COUNT(*) AS c FROM community_leads`).get()?.c || 0;
      const totalSilo = db.prepare(`SELECT COUNT(*) AS c FROM seo_heal_logs WHERE action_type = 'auto_silo'`).get()?.c || 0;
      const totalHealed = db.prepare(`SELECT COUNT(*) AS c FROM seo_heal_logs WHERE action_type = 'gsc_heal'`).get()?.c || 0;
      const totalBacklinks = db.prepare(`SELECT COUNT(*) AS c FROM backlink_assets WHERE is_live = 1`).get()?.c || 0;
      const toxicBlocked = db.prepare(`SELECT COUNT(*) AS c FROM toxic_links WHERE disavow_selected = 1`).get()?.c || 0;
      return { totalFissions, totalLeads, totalSilo, totalHealed, totalBacklinks, toxicBlocked };
    },

    // --- Per-Site Policies ---
    getSitePolicy(siteId) {
      const row = db.prepare(`SELECT policy_json FROM site_policies WHERE site_id = ?`).get(siteId);
      if (!row?.policy_json) return null;
      try { return JSON.parse(row.policy_json); } catch { return null; }
    },

    upsertSitePolicy(siteId, policyObj) {
      db.prepare(`
        INSERT INTO site_policies (site_id, policy_json, updated_at)
        VALUES (?, ?, datetime('now'))
        ON CONFLICT(site_id) DO UPDATE SET
          policy_json = excluded.policy_json,
          updated_at = datetime('now')
      `).run(siteId, JSON.stringify(policyObj));
      return policyObj;
    },

    // --- Broken-Link Replacement Tasks (Cross-module Chain #2) ---
    createBrokenLinkTask({ siteId, sourcePage, brokenUrl, anchorText = '', contactEmail = '', articleId = null }) {
      const info = db
        .prepare(
          `INSERT INTO broken_link_tasks (site_id, source_page, broken_url, anchor_text, contact_email, article_id, status)
           VALUES (?, ?, ?, ?, ?, ?, 'awaiting_article')`
        )
        .run(siteId, sourcePage || '', brokenUrl || '', anchorText, contactEmail, articleId);
      return db.prepare(`SELECT * FROM broken_link_tasks WHERE id = ?`).get(Number(info.lastInsertRowid));
    },

    listBrokenLinkTasks({ siteId, limit = 40 } = {}) {
      if (siteId) {
        return db.prepare(`SELECT * FROM broken_link_tasks WHERE site_id = ? ORDER BY id DESC LIMIT ?`).all(siteId, limit);
      }
      return db.prepare(`SELECT * FROM broken_link_tasks ORDER BY id DESC LIMIT ?`).all(limit);
    },

    getBrokenLinkTaskById(id) {
      return db.prepare(`SELECT * FROM broken_link_tasks WHERE id = ?`).get(id);
    },

    getBrokenLinkTasksByArticleId(articleId) {
      return db.prepare(`SELECT * FROM broken_link_tasks WHERE article_id = ?`).all(articleId);
    },

    updateBrokenLinkTask(id, { emailSubject, emailBody, status }) {
      db.prepare(
        `UPDATE broken_link_tasks SET email_subject = COALESCE(?, email_subject), email_body = COALESCE(?, email_body), status = COALESCE(?, status) WHERE id = ?`
      ).run(emailSubject ?? null, emailBody ?? null, status ?? null, id);
      return db.prepare(`SELECT * FROM broken_link_tasks WHERE id = ?`).get(id);
    },

    // --- Community Lead <-> Article Linking (Cross-module Chain #1) ---
    getCommunityLeadById(id) {
      return db.prepare(`SELECT * FROM community_leads WHERE id = ?`).get(id);
    },

    linkLeadToArticle(leadId, articleId) {
      db.prepare(`UPDATE community_leads SET linked_article_id = ?, status = 'article_queued' WHERE id = ?`).run(articleId, leadId);
      return db.prepare(`SELECT * FROM community_leads WHERE id = ?`).get(leadId);
    },

    getLeadsByArticleId(articleId) {
      return db.prepare(`SELECT * FROM community_leads WHERE linked_article_id = ?`).all(articleId);
    },

    updateLeadReply(leadId, suggestedReply, status = 'ready_with_article') {
      db.prepare(`UPDATE community_leads SET suggested_reply = ?, status = ? WHERE id = ?`).run(suggestedReply, status, leadId);
      return db.prepare(`SELECT * FROM community_leads WHERE id = ?`).get(leadId);
    },

    // --- Single-Article Full Lifecycle Timeline (Cross-module Chain #6) ---
    getArticleLifecycle(articleId) {
      const article = findByIdStmt.get(Number(articleId));
      if (!article) return null;
      const backlinks = db.prepare(`SELECT * FROM backlink_assets WHERE article_id = ? ORDER BY id DESC`).all(article.id);
      const fissions = db.prepare(`SELECT * FROM social_fissions WHERE article_id = ? ORDER BY id DESC`).all(article.id);
      const healLogs = db.prepare(`SELECT * FROM seo_heal_logs WHERE article_id = ? OR summary LIKE ? ORDER BY id DESC LIMIT 20`).all(article.id, `%#${article.id}%`);
      const brokenTasks = db.prepare(`SELECT * FROM broken_link_tasks WHERE article_id = ? ORDER BY id DESC`).all(article.id);
      const linkedLeads = db.prepare(`SELECT * FROM community_leads WHERE linked_article_id = ? ORDER BY id DESC`).all(article.id);
      return {
        article: {
          id: article.id,
          site_id: article.site_id,
          keyword: article.keyword,
          state: article.state,
          published_url: article.published_url,
          featured_image_url: article.featured_image_url,
          indexed_status: article.indexed_status,
          published_at: article.published_at,
          created_at: article.created_at,
        },
        backlinks,
        fissions,
        heal_logs: healLogs,
        broken_tasks: brokenTasks,
        linked_leads: linkedLeads,
      };
    },

    // --- System Settings & Per-Site Isolated Credentials ---
    getSystemSetting(key) {
      const row = db.prepare(`SELECT value_json FROM system_settings WHERE key = ?`).get(key);
      if (!row?.value_json) return null;
      try { return JSON.parse(row.value_json); } catch { return null; }
    },

    upsertSystemSetting(key, valueObj) {
      db.prepare(`
        INSERT INTO system_settings (key, value_json, updated_at)
        VALUES (?, ?, datetime('now'))
        ON CONFLICT(key) DO UPDATE SET
          value_json = excluded.value_json,
          updated_at = datetime('now')
      `).run(key, JSON.stringify(valueObj));
      return valueObj;
    },

    getSiteCredentials(siteId) {
      const row = db.prepare(`SELECT creds_json FROM site_credentials WHERE site_id = ?`).get(siteId);
      if (!row?.creds_json) return {};
      try { return JSON.parse(row.creds_json); } catch { return {}; }
    },

    upsertSiteCredentials(siteId, credsObj) {
      db.prepare(`
        INSERT INTO site_credentials (site_id, creds_json, updated_at)
        VALUES (?, ?, datetime('now'))
        ON CONFLICT(site_id) DO UPDATE SET
          creds_json = excluded.creds_json,
          updated_at = datetime('now')
      `).run(siteId, JSON.stringify(credsObj));
      return credsObj;
    },

    close() {
      db.close();
    },
  };
}
