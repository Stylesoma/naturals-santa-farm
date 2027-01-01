#!/usr/bin/env node
// Naturals Rewards — Santa Catch auto-player / coin farmer (multi-account)
//
// Usage:
//   node farm.mjs --once                     play a single round (all accounts) and exit
//   node farm.mjs --drain                    play until the current hourly quota is used up, then exit
//   node farm.mjs                            run forever (sleeps through hourly resets, exits at campaign end)
//   node farm.mjs --drain --account main     only run the named account (comma separated list allowed)
// Options: --horizon 20  --min-score 110  --max N  --minutes N  --no-notify  --notify-always
//          --end 2027-01-01T23:59:59+05:30
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTION, callAction } from './action.mjs';
import { normCfg, DEFAULT_CONFIG } from './sim.mjs';
import { solveRollout, checkTrace } from './rollout.mjs';
import { getPlayState, getHomeState, DEFAULT_COOKIE } from './state.mjs';
import { loadAccounts } from './accounts.mjs';
import { acquireLock, releaseLock } from './lock.mjs';
import { sendMessage, tgConfigured } from './notify.mjs';

// Always operate relative to this script's directory (state/log/accounts files live here),
// so the farmer can be launched from any working directory (e.g. by a scheduler).
process.chdir(path.dirname(fileURLToPath(import.meta.url)));

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : def; };

const ONCE = flag('--once');
const DRAIN = flag('--drain');
const MAX_PLAYS = Number(opt('--max', '0')); // 0 = unlimited
const HORIZON = Number(opt('--horizon', '20'));
const MIN_SCORE = Number(opt('--min-score', '110'));
const MAX_MINUTES = Number(opt('--minutes', '0')); // hard cap per invocation (0 = unlimited)
// Optional hard cutoff (--end / CAMPAIGN_END). Unset or invalid = no cutoff (Infinity); the game's
// own `santa_catch.enabled` flag / program_not_live errors decide when farming stops.
const CAMPAIGN_END = (() => {
  const raw = opt('--end', process.env.CAMPAIGN_END || '');
  const t = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(t) ? t : Infinity;
})();
const ACCOUNT_FILTER = opt('--account', '').split(',').map((s) => s.trim()).filter(Boolean);
const NOTIFY_ALWAYS = flag('--notify-always');
const NO_NOTIFY = flag('--no-notify');
const STATE_FILE = process.env.FARM_STATE_FILE || 'farm-state.json';
const LOG_FILE = process.env.FARM_LOG_FILE || 'farm.log';
const NOTIFY_CHAT = opt('--notify-chat', process.env.FARM_NOTIFY_CHAT || '');
const BASE_DIR = path.dirname(fileURLToPath(import.meta.url));
// Set by the Mini App server for per-user runs. Unset = global run (bot / automation / CLI).
const IS_MINIAPP_RUN = !!process.env.FARM_MINIAPP_USER;

// Loyalty member id (decoded from the loyalty_token JWT payload: {"m": <memberId>, ...}).
function memberIdOf(cookie) {
  try {
    const m = /loyalty_token=([^;]+)/.exec(cookie || '');
    if (!m) return null;
    const raw = decodeURIComponent(m[1]);
    const payload = raw.split(':')[0].replace(/-/g, '+').replace(/_/g, '/');
    const dec = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
    return dec && dec.m != null ? String(dec.m) : null;
  } catch { return null; }
}

// Loyalty members managed inside the Mini App (any data/users/<tgId>/accounts.json).
// Global runs skip these so the same loyalty account is never farmed by two processes at once.
function loadMiniappManagedIds() {
  const ids = new Set();
  const base = process.env.WEBAPP_DATA_DIR ? path.resolve(process.env.WEBAPP_DATA_DIR) : path.join(BASE_DIR, 'data');
  const usersDir = path.join(base, 'users');
  try {
    for (const uid of fs.readdirSync(usersDir)) {
      if (!/^\d{1,20}$/.test(uid)) continue;
      let arr = [];
      try { arr = JSON.parse(fs.readFileSync(path.join(usersDir, uid, 'accounts.json'), 'utf8')); } catch { continue; }
      if (!Array.isArray(arr)) continue;
      for (const a of arr) {
        const mid = memberIdOf(a && a.cookie);
        if (mid) ids.add(mid);
      }
    }
  } catch {}
  return ids;
}

const RESULT_LABEL = {
  'hour-limit': 'hourly limit reached (no plays left this hour)',
  'daily-limit': 'daily limit reached',
  auth: 'login required',
  closed: 'game/program not open right now',
  disabled: 'game disabled',
  'play-gap': 'play gap cooldown active',
  'start-limit': 'start rate limit reached',
  'time-cap': 'run time cap reached',
  max: 'max plays reached',
  ended: 'campaign ended',
  once: 'played once',
  'hour-limit-final': 'hourly limit reached',
  ok: 'ok',
};

function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch {}
}

function sleep(ms) { return new Promise((r) => setTimeout(r, Math.max(0, ms))); }

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
function saveState(st) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2)); } catch {}
}

export function parseFirstJson(text) {
  for (const line of text.split('\n')) {
    const m = line.match(/^1:(.*)$/);
    if (m) { try { return JSON.parse(m[1]); } catch { return { raw: m[1] }; } }
  }
  return null;
}

async function startSession(cookie) {
  const r = await callAction(ACTION.startSanta, [], { path: '/play/game', cookie });
  const obj = parseFirstJson(r.text);
  if (!obj) return { ok: false, error: { code: 'bad_response', message: r.text.slice(0, 300) }, status: r.status };
  if (!obj.ok) return { ok: false, error: obj, status: r.status };
  return { ok: true, data: obj.data };
}

async function submitPlay(cookie, payload) {
  const r = await callAction(ACTION.playSanta, [payload], { path: '/play/game', cookie });
  const obj = parseFirstJson(r.text);
  if (!obj) return { ok: false, error: { code: 'bad_response', message: r.text.slice(0, 300) }, status: r.status };
  return { ok: !!obj.ok, data: obj.data, error: obj.ok ? null : obj, status: r.status };
}

function nextHourIST(now = Date.now()) {
  // resets at the top of each IST clock hour; add 4s buffer
  const IST = 5.5 * 3600 * 1000;
  const shifted = now + IST;
  const hourMs = 3600 * 1000;
  const next = Math.floor(shifted / hourMs) * hourMs + hourMs;
  return next - IST + 4000;
}

function fmtMs(ms) {
  const s = Math.ceil(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return `${h}h${String(m).padStart(2, '0')}m${String(ss).padStart(2, '0')}s`;
}

async function refreshWallet(name, cookie, state, st) {
  try {
    const home = await getHomeState(cookie);
    if (home.points && typeof home.points === 'object') {
      st.balance = home.points.balance;
      st.valueRupees = home.points.value_rupees;
      saveState(state);
      log(name, `wallet balance=${home.points.balance} pts (Rs ${home.points.value_rupees})`);
    }
  } catch (e) { log(name, 'wallet refresh failed:', e.message); }
}

function markNeedsLogin(name, st, state, run, reason) {
  if (!st.needsLogin) {
    st.needsLogin = true;
    st.authError = reason || 'session invalid';
    st.authFailedAt = new Date().toISOString();
    saveState(state);
    run.alerts.push(`${name}: login required (${reason || 'session invalid'}) - re-login this number in the Mini App (Add Number → WhatsApp OTP)`);
  }
}

async function farmAccount(acct, state, run) {
  const name = acct.name || 'account';
  const cookie = acct.cookie;
  const st = state[name] ||= { plays: 0, successes: 0, failures: 0, invalid: 0, points: 0, startedAt: new Date().toISOString() };
  const runEntry = run.accounts[name] ||= { name, played: 0, points: 0, bestScore: 0 };
  let consecutiveErrors = 0;
  const runStart = Date.now();
  const timeLeft = () => (MAX_MINUTES > 0 ? MAX_MINUTES * 60 * 1000 - (Date.now() - runStart) : Infinity);
  const timedOut = () => timeLeft() <= 0;
  const finish = (result) => { runEntry.result = result; return result; };

  await refreshWallet(name, cookie, state, st);

  while (true) {
    if (Date.now() > CAMPAIGN_END) { log(name, 'campaign end reached; stopping'); return finish('ended'); }
    if (MAX_PLAYS > 0 && st.successes >= MAX_PLAYS) { log(name, `max plays ${MAX_PLAYS} reached; stopping`); return finish('max'); }
    if (timedOut()) {
      if (runEntry.played) await refreshWallet(name, cookie, state, st);
      log(name, `run time cap (${MAX_MINUTES}m) reached; exiting`); return finish('time-cap');
    }

    // 1) check state
    let ps = null;
    try {
      ps = await getPlayState(cookie);
    } catch (e) {
      log(name, 'state fetch error:', e.message, '- retrying in 15s');
      await sleep(15000);
      continue;
    }
    const sc = ps.santa_catch;
    if (!sc) {
      const failCode = ps.failure?.code || '';
      const AUTH_CODES = ['token_invalid', 'member_blocked', 'device_reused', 'session_invalid', 'unauthorized', 'not_signed_in'];
      if (ps.signedIn === false || AUTH_CODES.includes(failCode)) {
        log(name, `not signed in (${failCode || 'signedIn=false'}) status=${ps.status} - stopping account`);
        markNeedsLogin(name, st, state, run, failCode || 'not signed in');
        return finish('auth');
      }
      // Transient server-side render failure (e.g. {code:"server"}) — retry shortly.
      log(name, 'santa_catch state unavailable (transient?):', JSON.stringify(ps.failure || null), 'status=', ps.status, '- retry in 10s');
      await sleep(10000);
      continue;
    }
    // session is valid again
    if (st.needsLogin) {
      st.needsLogin = false; delete st.authError; saveState(state);
      log(name, 'session is valid again; clearing needsLogin flag');
    }

    if (!sc.enabled) {
      if (DRAIN || ONCE) { log(name, 'game disabled (feature off)'); return finish('disabled'); }
      log(name, 'game disabled (feature off). Sleeping 5m'); await sleep(5 * 60 * 1000); continue;
    }
    if (sc.played_today) {
      if (DRAIN || ONCE) { log(name, 'played_today=true (daily cap reached)'); return finish('daily-limit'); }
      log(name, 'played_today=true (daily cap reached). Sleeping 10m'); await sleep(10 * 60 * 1000); continue;
    }
    const hl = sc.hourly_limit;
    if (hl?.enabled && hl.plays_left <= 0) {
      if (DRAIN || ONCE) {
        if (runEntry.played) await refreshWallet(name, cookie, state, st);
        log(name, `hourly limit reached (${hl.plays_this_hour}/${hl.max}); resets at ${hl.resets_at}; exiting drain run`);
        return finish('hour-limit');
      }
      const resetAt = hl.resets_at ? Date.parse(hl.resets_at) + 4000 : nextHourIST();
      const waitMs = Math.min(resetAt - Date.now(), CAMPAIGN_END - Date.now());
      if (waitMs <= 0) { await sleep(1000); continue; }
      log(name, `hourly limit reached (${hl.plays_this_hour}/${hl.max}). Next reset ${hl.resets_at}; sleeping ${fmtMs(waitMs)}`);
      await sleep(waitMs);
      continue;
    }
    if (sc.play_gap?.enabled && sc.play_gap.next_play_at) {
      const waitMs = Date.parse(sc.play_gap.next_play_at) - Date.now() + 2000;
      if (waitMs > 0) {
        if (DRAIN || ONCE) { log(name, `play gap active until ${sc.play_gap.next_play_at}; exiting drain run`); return finish('play-gap'); }
        log(name, `play gap active; sleeping ${fmtMs(waitMs)}`); await sleep(waitMs); continue;
      }
    }

    // 2) start a session
    const t0 = Date.now();
    let started;
    try {
      started = await startSession(cookie);
    } catch (e) {
      log(name, 'startSanta network error:', e.message, '- retry 10s');
      await sleep(10000);
      continue;
    }
    if (!started.ok) {
      const err = started.error || {};
      log(name, 'startSanta failed:', JSON.stringify(err));
      if (err.code === 'token_invalid' || err.code === 'device_reused' || err.code === 'member_blocked') {
        markNeedsLogin(name, st, state, run, err.code);
        return finish('auth');
      }
      if (err.code === 'too_many_starts') {
        const ra = Number(err.retryAfter) || 0;
        const waitMs = ra > 0 ? ra * 1000 + 3000 : Math.max(15000, nextHourIST() - Date.now());
        if (DRAIN || ONCE) { log(name, `too_many_starts (retryAfter=${ra}); exiting drain run`); return finish('start-limit'); }
        log(name, `too_many_starts; sleeping ${fmtMs(waitMs)}`);
        await sleep(waitMs);
        continue;
      }
      if (err.code === 'hourly_limit_reached') {
        if (DRAIN || ONCE) { if (runEntry.played) await refreshWallet(name, cookie, state, st); log(name, 'hourly_limit_reached at start; exiting drain run'); return finish('hour-limit'); }
        await sleep(5000); continue;
      }
      if (['feature_off', 'program_not_live', 'no_open_draw', 'draw_closed'].includes(err.code)) {
        if (DRAIN || ONCE) { log(name, `${err.code}; exiting drain run`); return finish('closed'); }
        log(name, `${err.code}; sleeping 5m`); await sleep(5 * 60 * 1000); continue;
      }
      const waitMs = Math.min(60000, 5000 * Math.pow(2, Math.min(consecutiveErrors++, 4)));
      log(name, `start error; backoff ${waitMs}ms`);
      await sleep(waitMs);
      continue;
    }

    // 3) simulate
    const d = started.data;
    const cfg = normCfg(d.config || DEFAULT_CONFIG);
    const sim = solveRollout(d.seed, { config: cfg, seconds: d.seconds, tickRate: d.tick_rate, constrained: true, horizon: HORIZON });
    const res = sim.results();
    const chk = checkTrace(sim.moves, Math.round(d.seconds * d.tick_rate));
    if (!chk.ok) { log(name, 'internal trace check failed:', JSON.stringify(chk)); st.failures++; saveState(state); await sleep(3000); continue; }
    if (res.score < MIN_SCORE) {
      // skip weak seed (do not submit); start a new session. These are rare (<1%).
      log(name, `weak seed ${d.seed} score=${res.score} < ${MIN_SCORE}; skipping session`);
      st.skipped = (st.skipped || 0) + 1; saveState(state);
      await sleep(2500);
      continue;
    }

    const payload = {
      score: res.score, scoops: res.scoops, golds: res.golds, coal_hits: res.coal_hits,
      serves: res.serves, top_streak: res.top_streak, misses: res.misses,
      session: d.session, game_version: 2, trace: { v: 1, moves: sim.moves },
    };

    // 4) wait like a real 30s game (server rejects "too_fast" otherwise)
    const targetElapsed = 38500 + Math.floor(Math.random() * 3500); // 38.5-42s
    let elapsed = Date.now() - t0;
    if (elapsed < targetElapsed) await sleep(targetElapsed - elapsed);

    // 5) submit (retry once on too_fast after extra wait)
    let sub = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        sub = await submitPlay(cookie, payload);
      } catch (e) {
        log(name, 'submit network error:', e.message);
        sub = null;
        await sleep(8000);
        continue;
      }
      if (sub.ok || sub.error?.code !== 'too_fast') break;
      log(name, 'too_fast; waiting 8s and retrying same session');
      await sleep(8000);
    }
    if (!sub) { await sleep(10000); continue; }

    if (sub.ok) {
      consecutiveErrors = 0;
      const pts = Number(sub.data?.points || 0);
      st.plays++;
      st.successes++;
      st.points += pts;
      st.needsLogin = false;
      st.lastPlayAt = new Date().toISOString();
      st.bestScore = Math.max(st.bestScore || 0, res.score);
      st.last = { score: res.score, points: sub.data?.points, entry_id: sub.data?.entry_id, entries: sub.data?.entries, my_best_score: sub.data?.my_best_score };
      run.played++;
      run.points += pts;
      runEntry.played++;
      runEntry.points += pts;
      runEntry.bestScore = Math.max(runEntry.bestScore, res.score);
      saveState(state);
      log(name, `PLAY OK #${st.successes} (today ${sc.plays_today + 1}, hour ${(sc.hourly_limit?.plays_this_hour ?? 0) + 1}/${sc.hourly_limit?.max}) score=${res.score} +${sub.data?.points ?? '?'} pts | total farmed=${st.points} | entry=${sub.data?.entry_id} entries=${sub.data?.entries} best=${sub.data?.my_best_score}`);
      if (st.successes % 5 === 0 || ONCE) await refreshWallet(name, cookie, state, st);
      if (ONCE) return finish('once');
      // small pause before next round
      await sleep(1500 + Math.floor(Math.random() * 2500));
      continue;
    }

    // handle errors
    const err = sub.error || {};
    log(name, 'playSanta failed:', JSON.stringify(err));
    if (err.code === 'hourly_limit_reached' || err.code === 'too_many_starts') {
      if (DRAIN || ONCE) {
        if (runEntry.played) await refreshWallet(name, cookie, state, st);
        log(name, `${err.code}; exiting drain run`); return finish('hour-limit');
      }
      const ra = Number(err.retryAfter) || 0;
      const waitMs = ra > 0 ? ra * 1000 + 3000 : Math.max(20000, nextHourIST() - Date.now());
      log(name, `${err.code}; sleeping ${fmtMs(waitMs)} until next window`);
      await sleep(waitMs);
      continue;
    }
    if (err.code === 'already_played') {
      if (DRAIN || ONCE) { log(name, 'already_played (daily cap)'); return finish('daily-limit'); }
      await sleep(10 * 60 * 1000); continue;
    }
    if (err.code === 'play_too_soon') {
      const ra = Number(err.retryAfter) || 60;
      if ((DRAIN || ONCE) && ra > 120) { log(name, `play_too_soon retryAfter=${ra}s; exiting drain run`); return finish('play-gap'); }
      await sleep(ra * 1000 + 3000); continue;
    }
    if (err.code === 'session_invalid') { await sleep(1500); continue; }
    if (err.code === 'token_invalid' || err.code === 'member_blocked' || err.code === 'device_reused') {
      log(name, `account auth/block issue (${err.code}); stopping account`);
      markNeedsLogin(name, st, state, run, err.code);
      return finish('auth');
    }
    if (['feature_off', 'program_not_live', 'no_open_draw', 'draw_closed', 'wrong_entry_mode'].includes(err.code)) {
      if (DRAIN || ONCE) { log(name, `${err.code}; exiting drain run`); return finish('closed'); }
      await sleep(5 * 60 * 1000); continue;
    }
    // Unknown / validation related errors
    st.failures++;
    if (/invalid|mismatch|cheat|tamper/i.test(err.code || '')) {
      st.invalid++;
      saveState(state);
      log(name, `WARNING validation error ${err.code} (${st.invalid}); pausing 60s to avoid triggering anti-abuse`);
      await sleep(60000);
      if (st.invalid >= 3) { log(name, 'too many validation errors; stopping account'); return finish('invalid'); }
      continue;
    }
    saveState(state);
    consecutiveErrors++;
    const waitMs = Math.min(120000, 10000 * Math.pow(2, Math.min(consecutiveErrors - 1, 3)));
    log(name, `unknown error; backoff ${fmtMs(waitMs)}`);
    await sleep(waitMs);
  }
}

async function notifySummary(run, state, accounts) {
  if (NO_NOTIFY || !tgConfigured()) return;
  if (run.played === 0 && run.alerts.length === 0 && !NOTIFY_ALWAYS) return;
  const lines = [];
  lines.push(`🎅 Santa Catch farm — ${run.mode}`);
  lines.push(`Played ${run.played} round(s), +${run.points} pts in ${fmtMs(Date.now() - run.startedAt)}`);
  const resultByName = Object.fromEntries((run.results || []).map((r) => [r.name, r.result]));
  for (const a of accounts) {
    const s = run.accounts[a.name] || {};
    const st = state[a.name] || {};
    if (s.played) {
      const bal = st.balance != null ? ` | wallet ${st.balance} pts (₹${st.valueRupees ?? '?'})` : '';
      lines.push(`• ${a.name}: ${s.played} play(s), +${s.points} pts, best score ${s.bestScore}${bal}`);
    } else if (NOTIFY_ALWAYS) {
      const label = RESULT_LABEL[resultByName[a.name]] || resultByName[a.name] || 'no plays';
      const bal = st.balance != null ? ` | wallet ${st.balance} pts` : '';
      lines.push(`• ${a.name}: ${label}${bal}`);
    }
  }
  if (run.alerts.length) {
    lines.push('⚠️ Alerts:');
    for (const al of run.alerts) lines.push(`• ${al}`);
  }
  try { await sendMessage(lines.join('\n'), NOTIFY_CHAT ? { chatId: NOTIFY_CHAT } : {}); } catch (e) { log('telegram notify failed:', e.message); }
}

async function main() {
  const all = loadAccounts();
  if (!all.length && !ACCOUNT_FILTER.length) {
    // fallback to the originally supplied cookie so the farmer works with a bare setup
    all.push({ name: 'main', cookie: process.env.COOKIE || DEFAULT_COOKIE });
  }
  let accounts = ACCOUNT_FILTER.length ? all.filter((a) => ACCOUNT_FILTER.includes(a.name)) : all;
  // Global runs (bot / automation / CLI) skip loyalty accounts that are linked in the Mini App:
  // the Mini App server farms all of a user's linked numbers every hour at :01 IST.
  if (!IS_MINIAPP_RUN) {
    const managed = loadMiniappManagedIds();
    if (managed.size) {
      const skipped = [];
      accounts = accounts.filter((a) => {
        const mid = memberIdOf(a.cookie);
        if (mid && managed.has(mid)) { skipped.push(a.name); return false; }
        return true;
      });
      if (skipped.length) log('managed in Mini App (app auto-farms them hourly); skipping in global run:', skipped.join(', '));
    }
  }
  if (!accounts.length) {
    log(ACCOUNT_FILTER.length ? `no accounts matching: ${ACCOUNT_FILTER.join(', ')}` : 'no accounts to farm');
    return;
  }
  const mode = ONCE ? 'once' : DRAIN ? 'drain' : 'loop';
  if (!acquireLock(mode)) {
    log('another farm run is already active; exiting');
    return;
  }
  const state = loadState();
  const run = { startedAt: Date.now(), mode, played: 0, points: 0, accounts: {}, alerts: [], results: [] };
  log('=== FARM START ===', `mode=${mode}`, 'accounts:', accounts.map((a) => a.name).join(','), 'horizon:', HORIZON, 'max:', MAX_PLAYS || 'unlimited', 'end:', Number.isFinite(CAMPAIGN_END) ? new Date(CAMPAIGN_END).toISOString() : 'none');
  try {
    const settled = await Promise.allSettled(accounts.map((a) => farmAccount(a, state, run)));
    run.results = settled.map((r, i) => ({ name: accounts[i].name, result: r.status === 'fulfilled' ? r.value : String(r.reason?.message || r.reason) }));
    log('=== FARM STOP ===', JSON.stringify(run.results));
  } finally {
    saveState(state);
    releaseLock();
  }
  await notifySummary(run, state, accounts);
}

if (process.argv[1]?.endsWith('farm.mjs')) {
  main().catch((e) => { log('FATAL', e.stack || e.message); releaseLock(); process.exit(1); });
}
