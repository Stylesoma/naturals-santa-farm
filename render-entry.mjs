#!/usr/bin/env node
// Render entrypoint: one free Web Service runs BOTH the Mini App server (public HTTPS URL) and
// the Telegram bot (long polling). State lives in Render Postgres (free) because the free web
// service disk is ephemeral; see state-sync.mjs.
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openStateStore } from './state-sync.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
process.chdir(DIR);
const log = (...parts) => console.log(`[${new Date().toISOString()}] [render] ${parts.join(' ')}`);

const PORT = String(process.env.PORT || '10000');
const PUBLIC_URL = (process.env.WEBAPP_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
const BOT_DISABLED = process.env.BOT_DISABLED === '1';

async function main() {
  log(`starting (node ${process.version}, port ${PORT}, public URL ${PUBLIC_URL || '(unset)'})`);

  let store = null;
  if (process.env.DATABASE_URL) {
    try {
      store = await openStateStore({ dir: DIR, databaseUrl: process.env.DATABASE_URL, log });
      store.startAutoSync(Number(process.env.STATE_SYNC_MS || 3000));
    } catch (e) {
      // Without the state database we could still serve, but linked accounts would vanish on the
      // next restart. Fail loudly so Render restarts the service and the error is visible.
      log('FATAL: cannot connect to state database:', e.stack || e.message);
      process.exit(1);
    }
  } else {
    log('DATABASE_URL not set — using local files only (no persistence across restarts)');
  }

  const children = new Map();
  let shuttingDown = false;

  function spawnChild(name, script, extraEnv) {
    if (shuttingDown) return;
    if (name === 'bot' && BOT_DISABLED) { log('bot disabled by BOT_DISABLED=1'); return; }
    const child = spawn(process.execPath, [script], {
      cwd: DIR,
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    children.set(name, child);
    log(`${name} started (pid ${child.pid})`);
    child.on('exit', (code, signal) => {
      children.delete(name);
      log(`${name} exited code=${code} signal=${signal || ''}`);
      if (!shuttingDown) {
        log(`restarting ${name} in 3s`);
        setTimeout(() => spawnChild(name, script, extraEnv), 3000);
      }
    });
    child.on('error', (e) => log(`${name} spawn error: ${e.message}`));
  }

  spawnChild('webapp', 'webapp-server.mjs', {
    PORT,
    WEBAPP_PORT: PORT,
    WEBAPP_HOST: '0.0.0.0',
    WEBAPP_URL: PUBLIC_URL,
    BOT_USERNAME: process.env.BOT_USERNAME || 'natural345_bot',
  });
  spawnChild('bot', 'bot.mjs', { WEBAPP_URL: PUBLIC_URL });

  async function shutdown(sig) {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`received ${sig} — flushing state and stopping children`);
    try { if (store) await store.syncNow({ force: true }); } catch {}
    for (const [, child] of children) { try { child.kill(); } catch {} }
    try { if (store) await store.close(); } catch (e) { log('store close error:', e.message); }
    log('shutdown complete');
    process.exit(0);
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('uncaughtException', (e) => log('uncaughtException:', e.stack || e.message));
  process.on('unhandledRejection', (e) => log('unhandledRejection:', e?.stack || String(e)));
}

main().catch((e) => { log('FATAL', e.stack || e.message); process.exit(1); });
