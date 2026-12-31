// Persistent state for Render deployments (free web services have an ephemeral disk).
//
// Snapshots the runtime JSON state (linked accounts, farm state, bot offset, per-user mini-app
// state) to a Render Postgres table and restores it on boot. Logs and lock files are NOT synced.
// Only active when DATABASE_URL is set; local/cloudflared runs keep using plain files.
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';

const TOP_FILES = ['accounts.json', 'farm-state.json', 'bot-state.json'];
const USER_FILES = ['profile.json', 'accounts.json', 'farm-state.json'];
const USER_RE = /^data\/users\/\d{1,20}\/(profile|accounts|farm-state)\.json$/;

export function isAllowedRel(rel) {
  const r = String(rel || '').replace(/\\/g, '/');
  return TOP_FILES.includes(r) || USER_RE.test(r);
}

function absOf(dir, rel) {
  return path.join(dir, ...String(rel).replace(/\\/g, '/').split('/'));
}

// Read all allowed state files that currently contain valid JSON.
export function collectState(dir) {
  const out = {};
  const add = (rel) => {
    try {
      const txt = fs.readFileSync(absOf(dir, rel), 'utf8');
      if (!txt.trim()) return;
      JSON.parse(txt); // skip partially-written / corrupt files; retry on the next tick
      out[rel] = txt;
    } catch { /* missing or invalid */ }
  };
  for (const f of TOP_FILES) add(f);
  const usersDir = path.join(dir, 'data', 'users');
  try {
    for (const uid of fs.readdirSync(usersDir)) {
      if (!/^\d{1,20}$/.test(uid)) continue;
      try { if (!fs.statSync(path.join(usersDir, uid)).isDirectory()) continue; } catch { continue; }
      for (const f of USER_FILES) add(`data/users/${uid}/${f}`);
    }
  } catch { /* no users yet */ }
  return out;
}

// Write a state map to local disk. Returns the number of files written.
export function applyState(dir, map) {
  let n = 0;
  for (const [rel, txt] of Object.entries(map || {})) {
    if (!isAllowedRel(rel) || typeof txt !== 'string') continue;
    const abs = absOf(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = abs + '.restore.tmp';
    fs.writeFileSync(tmp, txt);
    fs.renameSync(tmp, abs);
    n++;
  }
  return n;
}

export function encodeBootstrap(map) {
  return gzipSync(Buffer.from(JSON.stringify(map || {}), 'utf8')).toString('base64url');
}

export function decodeBootstrap(str) {
  const s = String(str || '').trim();
  if (!s) return {};
  const buf = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const obj = JSON.parse(gunzipSync(buf).toString('utf8'));
  const out = {};
  for (const [rel, txt] of Object.entries(obj || {})) {
    if (isAllowedRel(rel) && typeof txt === 'string') out[rel] = txt;
  }
  return out;
}

export class StateStore {
  constructor({ dir, pool, log = console.log }) {
    this.dir = dir;
    this.pool = pool;
    this.log = log;
    this.lastJson = null;
    this.lastOwnWriteAt = null; // Postgres updated_at of the last row version written/loaded by this process
    this.timer = null;
    this.busy = false;
    this.failLoggedAt = 0;
  }

  async ensureTable() {
    await this.pool.query(
      'CREATE TABLE IF NOT EXISTS app_state (id integer PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())'
    );
  }

  async save(map) {
    const json = JSON.stringify(map);
    const r = await this.pool.query(
      'INSERT INTO app_state (id, data, updated_at) VALUES (1, $1::jsonb, now()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now() RETURNING updated_at',
      [json]
    );
    this.lastJson = json;
    this.lastOwnWriteAt = r.rows?.[0]?.updated_at || null;
    return this.lastOwnWriteAt;
  }

  // Restore from Postgres if a snapshot exists; otherwise seed it from BOOTSTRAP_STATE_B64 (first deploy).
  async init({ bootstrapB64 = '' } = {}) {
    await this.ensureTable();
    const r = await this.pool.query('SELECT data, updated_at FROM app_state WHERE id = 1');
    if (r.rows.length) {
      const map = r.rows[0].data && typeof r.rows[0].data === 'object' ? r.rows[0].data : {};
      const n = applyState(this.dir, map);
      this.lastJson = JSON.stringify(map);
      this.lastOwnWriteAt = r.rows[0].updated_at || null;
      this.log(`state restored from Postgres (${n} files)`);
      return { source: 'postgres', files: n };
    }
    let map = {};
    let source = 'empty';
    if (bootstrapB64) {
      try {
        map = decodeBootstrap(bootstrapB64);
        source = 'bootstrap';
      } catch (e) {
        this.log('bootstrap decode failed:', e.message);
      }
    }
    if (Object.keys(map).length) {
      const n = applyState(this.dir, map);
      await this.save(map);
      this.log(`state initialized from bootstrap (${n} files)`);
      return { source, files: n };
    }
    this.log('no persisted state yet (fresh start)');
    return { source: 'empty', files: 0 };
  }

  async syncNow({ force = false } = {}) {
    if (this.busy) return { skipped: true };
    this.busy = true;
    try {
      const map = collectState(this.dir);
      const json = JSON.stringify(map);
      const files = Object.keys(map).length;
      // Nothing different from the version this process already wrote/loaded: never rewrite the row.
      // In particular an old instance's SIGTERM flush must not overwrite a newer database snapshot.
      if (json === this.lastJson) return { changed: false, files };
      // A fresh, still-empty instance has nothing worth persisting (keeps bootstrap applicable).
      if (!files && this.lastJson === null) return { changed: false, files };
      if (force && this.lastOwnWriteAt) {
        // Before a shutdown flush, make sure no other writer (new deployment / manual seed) moved the row ahead.
        const cur = await this.pool.query('SELECT updated_at FROM app_state WHERE id = 1');
        const dbAt = cur.rows?.[0]?.updated_at ? new Date(cur.rows[0].updated_at) : null;
        const ownAt = new Date(this.lastOwnWriteAt);
        if (dbAt && dbAt.getTime() > ownAt.getTime() + 500) {
          this.log('shutdown flush skipped: database has newer state');
          return { changed: false, files, skipped: 'newer-db' };
        }
      }
      await this.save(map);
      return { changed: true, files };
    } catch (e) {
      const now = Date.now();
      if (now - this.failLoggedAt > 30000) {
        this.failLoggedAt = now;
        this.log('state sync error:', e.message);
      }
      return { error: e.message };
    } finally {
      this.busy = false;
    }
  }

  startAutoSync(intervalMs = 3000) {
    if (this.timer) return this.timer;
    this.timer = setInterval(() => { this.syncNow().catch(() => {}); }, Math.max(500, intervalMs));
    return this.timer;
  }

  async close() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    await this.syncNow({ force: true }).catch(() => {});
    await this.pool.end().catch(() => {});
  }
}

function sslFor(databaseUrl) {
  try {
    const u = new URL(databaseUrl);
    // External URLs (…render.com / sslmode=require) need TLS; Render internal URLs do not.
    if (/sslmode=(require|verify-ca|verify-full)/i.test(u.search) || /\.render\.com$/i.test(u.hostname)) {
      return { rejectUnauthorized: false };
    }
  } catch { /* ignore */ }
  return undefined;
}

export async function openStateStore({ dir, databaseUrl, log = console.log } = {}) {
  if (!databaseUrl) return null;
  const mod = await import('pg');
  const Pool = mod.Pool || mod.default?.Pool;
  if (!Pool) throw new Error('pg module not available (run npm install)');
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: sslFor(databaseUrl),
    max: 2,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 15000,
  });
  pool.on('error', (e) => log('state-sync pg pool error:', e.message));
  const store = new StateStore({ dir, pool, log });
  await store.init({ bootstrapB64: process.env.BOOTSTRAP_STATE_B64 || '' });
  return store;
}
