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
  `);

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
          `SELECT MAX(scheduled_publish_at) AS last_slot
           FROM articles
           WHERE site_id = ? AND scheduled_publish_at IS NOT NULL`
        )
        .get(siteId);

      const intervalMs = Math.max(1, dripIntervalMinutes) * 60 * 1000;
      const minSpacingFromDailyMs = Math.ceil((24 * 60 * 60 * 1000) / Math.max(1, dailyLimit));
      const effectiveSpacingMs = Math.max(intervalMs, minSpacingFromDailyMs);

      let nextSlotMs = nowMs;
      if (row?.last_slot) {
        const lastMs = Date.parse(row.last_slot);
        if (!Number.isNaN(lastMs) && lastMs + effectiveSpacingMs > nowMs) {
          nextSlotMs = lastMs + effectiveSpacingMs;
        }
      }

      return {
        delayMs: Math.max(0, nextSlotMs - nowMs),
        scheduledIso: new Date(nextSlotMs).toISOString(),
      };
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

    close() {
      db.close();
    },
  };
}
