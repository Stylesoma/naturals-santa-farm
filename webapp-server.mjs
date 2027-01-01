#!/usr/bin/env node
// Mini App backend — multi-Telegram-user Santa Catch farm controller.
//
// Serves the Telegram Mini App (miniapp/index.html) + JSON API.
// Every request is authenticated by Telegram WebApp initData (HMAC-SHA256 with the bot token).
// Each Telegram user has completely isolated linked Naturals numbers, preferences, farm state
// and a per-user lock/process. Hourly auto-farm runs at :01 IST for every user with linked numbers.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getConfig, tgCall } from './notify.mjs';
import { getPlayState, getHomeState } from './state.mjs';
import * as realAuth from './auth.mjs';
import { pidAlive } from './lock.mjs';
import {
  DIR, DATA_DIR, USERS_DIR, userPaths, listUserIds, loadProfile, saveProfile, touchProfile,
  loadUserAccounts, upsertUserAccount, removeUserAccount, loadUserState, saveUserState,
  ensureUserFiles, ensureDir,
} from './user-store.mjs';

const MINIAPP_DIR = path.join(DIR, 'miniapp');
const PORT = Number(process.env.WEBAPP_PORT || 8787);
const HOST = process.env.WEBAPP_HOST || '127.0.0.1';
const MAX_ACCOUNTS = Number(process.env.WEBAPP_MAX_ACCOUNTS || 10);
const SCHED_TICK_MS = Number(process.env.WEBAPP_SCHEDULER_TICK_MS || 10000);
// OTP/auth module (WEBAPP_AUTH_MODULE lets tests inject a mock; production uses auth.mjs).
const auth = process.env.WEBAPP_AUTH_MODULE
  ? await import(pathToFileURL(path.resolve(process.env.WEBAPP_AUTH_MODULE)).href)
  : realAuth;
const { requestOtp, verifyOtpLogin, normalizeMobile, isValidMobile } = auth;
// Optional hard cutoff; NaN = no fixed cutoff (farming follows the game's live `enabled` flag).
const CAMPAIGN_END = Date.parse(getConfig().campaignEnd || '');
const IST_OFFSET_MS = 5.5 * 3600 * 1000;
const FARM_SCRIPT = path.join(DIR, 'farm.mjs');
const WEBAPP_URL_FILE = path.join(DIR, '.webapp-url');
const LOG_FILE = path.join(DIR, 'webapp.log');
let botUsername = process.env.BOT_USERNAME || 'natural345_bot';

function wlog(...parts) {
  const line = `[${new Date().toISOString()}] [webapp] ${parts.join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch {}
}
const pad2 = (n) => String(n).padStart(2, '0');
function istParts(ts = Date.now()) {
  const d = new Date(ts + IST_OFFSET_MS);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() };
}
function istHourKey(ts = Date.now()) {
  const p = istParts(ts);
  return `${p.y}-${pad2(p.mo)}-${pad2(p.d)}T${pad2(p.h)}`;
}

// ---------------- Telegram initData validation ----------------
export function validateInitData(initData) {
  try {
    if (!initData || typeof initData !== 'string') return null;
    const cfg = getConfig();
    if (!cfg.token) return null;
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');
    const pairs = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(cfg.token).digest();
    const calc = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');
    const a = Buffer.from(calc, 'hex');
    const b = Buffer.from(String(hash), 'hex');
    if (a.length !== b.length || a.length !== 32 || !crypto.timingSafeEqual(a, b)) return null;
    const authDate = Number(params.get('auth_date') || 0);
    if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 7 * 24 * 3600) return null;
    let user = null;
    try { user = JSON.parse(params.get('user') || 'null'); } catch { user = null; }
    if (!user || !user.id) return null;
    return {
      id: String(user.id), first_name: user.first_name || '', last_name: user.last_name || '', username: user.username || '',
      language_code: user.language_code || '', photo_url: user.photo_url || '',
    };
  } catch {
    return null;
  }
}

// ---------------- helpers ----------------
function maskMobile(m) {
  const d = normalizeMobile(m || '');
  if (d.length !== 10) return String(m || '');
  return `+91 ${d.slice(0, 2)}•••••${d.slice(-3)}`;
}
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const txt = Buffer.concat(chunks).toString('utf8');
      if (!txt) return resolve({});
      try { resolve(JSON.parse(txt)); } catch { reject(new Error('invalid JSON body')); }
    });
    req.on('error', reject);
  });
}
function getUserFromReq(req, url) {
  const header = req.headers['x-telegram-init-data'] || '';
  return validateInitData(typeof header === 'string' ? header : '');
}

// ---------------- live status cache ----------------
const liveCache = new Map(); // `${tgId}:${name}` -> {ts, data}
function invalidateLive(tgId) {
  for (const k of [...liveCache.keys()]) if (k.startsWith(`${String(tgId)}:`)) liveCache.delete(k);
}
async function getLiveForAccount(tgId, acct) {
  const key = `${tgId}:${acct.name}`;
  const cached = liveCache.get(key);
  if (cached && Date.now() - cached.ts < 20000) return cached.data;
  try {
    const [ps, hm] = await Promise.all([getPlayState(acct.cookie), getHomeState(acct.cookie)]);
    const sc = ps.santa_catch;
    const data = {
      ok: true,
      signedIn: ps.signedIn !== false && !!sc,
      status: ps.status,
      failure: ps.failure || null,
      wallet: hm?.points || null,
      playsToday: sc?.plays_today ?? null,
      hourly: sc ? { used: sc.hourly_limit?.plays_this_hour ?? null, max: sc.hourly_limit?.max ?? null, left: sc.hourly_limit?.plays_left ?? null, resetsAt: sc.hourly_limit?.resets_at ?? null } : null,
      bestScore: sc?.my_best_score ?? null,
      enabled: sc?.enabled ?? null,
    };
    liveCache.set(key, { ts: Date.now(), data });
    return data;
  } catch (e) {
    return { ok: false, signedIn: null, error: e.message };
  }
}

// ---------------- per-user lock / jobs ----------------
const jobs = new Map(); // tgId -> job
const pendingAutoStart = new Map(); // tgId -> { trigger, at } follow-up run queued when an account is added mid-run

function readUserLock(tgId) {
  try { return JSON.parse(fs.readFileSync(userPaths(tgId).lock, 'utf8')); } catch { return null; }
}
function readActiveLock(tgId) {
  const cur = readUserLock(tgId);
  if (!cur) return null;
  const age = cur.startedAt ? Date.now() - Date.parse(cur.startedAt) : Infinity;
  if (cur.pid && pidAlive(cur.pid) && age < 25 * 60 * 1000) return cur;
  return null;
}
function isJobRunning(tgId) {
  const j = jobs.get(String(tgId));
  if (j && j.child && j.exitCode === null) return true;
  return !!readActiveLock(tgId);
}

function publicJob(tgId, accounts) {
  const job = jobs.get(String(tgId));
  const running = isJobRunning(tgId);
  const baseline = job?.baseline || {};
  const fstate = loadUserState(tgId);
  let okPlays = 0, failPlays = 0, pts = 0;
  for (const a of (accounts || loadUserAccounts(tgId))) {
    const cur = fstate[a.name] || {};
    const base = baseline[a.name] || { successes: 0, failures: 0, points: 0, needsLogin: false };
    okPlays += Math.max(0, (Number(cur.successes) || 0) - (Number(base.successes) || 0));
    failPlays += Math.max(0, (Number(cur.failures) || 0) - (Number(base.failures) || 0));
    if (cur.needsLogin && !base.needsLogin) failPlays += 1;
    pts += Math.max(0, (Number(cur.points) || 0) - (Number(base.points) || 0));
  }
  const accountCount = (accounts || []).length;
  const goalPts = job?.goalPts ?? accountCount * 1000;
  return {
    running,
    trigger: job?.trigger || null,
    startedAt: job?.startedAt || null,
    finishedAt: job?.finishedAt || null,
    exitCode: job?.exitCode ?? null,
    pid: job?.pid || readActiveLock(tgId)?.pid || null,
    goalPts,
    pts,
    okPlays,
    failPlays,
    runningAccounts: running ? Math.min(accountCount, Math.max(0, job?.accounts || accountCount)) : 0,
    accounts: accountCount,
    pct: goalPts > 0 ? Math.min(100, Math.round((pts / goalPts) * 100)) : 0,
  };
}

async function startFarmJob(tgId, { trigger = 'manual', queueIfRunning = false } = {}) {
  const id = String(tgId);
  const p = ensureUserFiles(id);
  const existingJob = jobs.get(id);
  const activeLock = readActiveLock(id);
  if ((existingJob && existingJob.child && existingJob.exitCode === null) || activeLock) {
    if (queueIfRunning) {
      pendingAutoStart.set(id, { trigger, at: Date.now() });
      return { ok: false, code: 'queued', queued: true, message: 'Farm pehle se chal raha hai — naya number current run ke baad turant farm hoga.', job: publicJob(id) };
    }
    return { ok: false, code: 'already_running', message: 'Farm pehle se chal raha hai.', job: publicJob(id) };
  }
  const accounts = loadUserAccounts(id);
  if (!accounts.length) return { ok: false, code: 'no_accounts', message: 'Pehle koi Naturals number link karein.' };
  const profile = loadProfile(id);
  const state = loadUserState(id);
  const baseline = {};
  for (const a of accounts) {
    const s = state[a.name] || {};
    baseline[a.name] = { successes: Number(s.successes) || 0, failures: Number(s.failures) || 0, points: Number(s.points) || 0, needsLogin: !!s.needsLogin };
  }
  // Goal = points still available this hour (100 per remaining play); accounts without live quota info default to 10 plays.
  let goalPts = 0, knownQuota = 0;
  for (const a of accounts) {
    const c = liveCache.get(`${id}:${a.name}`);
    const left = c?.data?.hourly?.left;
    if (typeof left === 'number') { knownQuota++; goalPts += 100 * Math.max(0, Math.min(10, left)); }
    else goalPts += 1000;
  }
  if (knownQuota === accounts.length && goalPts === 0) {
    return { ok: false, code: 'hour_quota_done', message: 'Is ghante ka quota poora ho chuka hai — agla auto-farm next hour :01 IST par hoga.', job: publicJob(id) };
  }
  const alertsOn = profile.prefs?.hourlyAlerts !== false;
  const args = [FARM_SCRIPT, '--drain', '--minutes', '14', '--horizon', '20'];
  args.push(alertsOn ? '--notify-always' : '--no-notify');
  args.push('--notify-chat', id);
  const env = {
    ...process.env,
    ACCOUNTS_FILE: p.accounts,
    FARM_STATE_FILE: p.state,
    FARM_LOG_FILE: p.log,
    LOCK_FILE: p.lock,
    FARM_NOTIFY_CHAT: id,
    FARM_MINIAPP_USER: id,
  };
  // Remove stale lock file if present (dead pid) so the farm process can acquire it cleanly.
  try { if (fs.existsSync(p.lock) && !readActiveLock(id)) fs.unlinkSync(p.lock); } catch {}
  try { fs.appendFileSync(p.log, `[${new Date().toISOString()}] [webapp] starting farm run (trigger=${trigger}, accounts=${accounts.length}, alerts=${alertsOn})\n`); } catch {}
  const child = spawn(process.execPath, args, { cwd: DIR, env, stdio: 'ignore' });
  const job = { tgId: id, trigger, child, pid: child.pid, startedAt: Date.now(), baseline, goalPts, accounts: accounts.length, exitCode: null, finishedAt: null };
  jobs.set(id, job);
  // A drain run covers the current IST hour for all linked numbers — remember it so the hourly
  // scheduler does not launch a duplicate run in the same hour.
  profile.lastAutoHour = istHourKey();
  saveProfile(id, profile);
  child.on('exit', (code) => {
    job.exitCode = code;
    job.finishedAt = Date.now();
    job.child = null;
    try { const lk = readUserLock(id); if (lk && lk.pid === job.pid) fs.unlinkSync(p.lock); } catch {}
    invalidateLive(id);
    wlog(`farm job for ${id} exited code=${code} trigger=${trigger}`);
    flushPendingAuto();
  });
  child.on('error', (e) => {
    job.exitCode = -1;
    job.finishedAt = Date.now();
    job.child = null;
    wlog(`farm job for ${id} spawn error: ${e.message}`);
  });
  wlog(`farm job started for ${id} pid=${child.pid} trigger=${trigger} accounts=${accounts.length}`);
  return { ok: true, job: publicJob(id, accounts) };
}

function stopFarmJob(tgId) {
  const id = String(tgId);
  const job = jobs.get(id);
  const lock = readActiveLock(id);
  const pid = job?.child?.pid || lock?.pid;
  pendingAutoStart.delete(id); // manual stop also cancels any queued follow-up run
  if (!pid) return { ok: false, code: 'not_running', message: 'Koi farm run active nahi hai.' };
  try { process.kill(pid); } catch {}
  try { if (job?.child) job.child.kill(); } catch {}
  try { fs.unlinkSync(userPaths(id).lock); } catch {}
  invalidateLive(id);
  wlog(`farm job stopped for ${id} pid=${pid}`);
  return { ok: true, pid };
}

// ---------------- build /api/me ----------------
async function buildMePayload(tgUser, { forceLive = false } = {}) {
  const tgId = String(tgUser.id);
  const p = ensureUserFiles(tgId);
  // Persist profile (also creates the user dir); only write when new or stale/missing name.
  let profile = loadProfile(tgId);
  const needSaveProfile = !fs.existsSync(p.profile) || !profile.lastSeenAt || (Date.now() - Date.parse(profile.lastSeenAt) > 60000) || (tgUser.first_name && profile.firstName !== tgUser.first_name);
  if (needSaveProfile) profile = touchProfile(tgId, tgUser);
  else profile = loadProfile(tgId, tgUser);
  const accounts = loadUserAccounts(tgId);
  const fstate = loadUserState(tgId);
  const running = isJobRunning(tgId);
  // prune expired pending OTP entries
  let pendingDirty = false;
  for (const [m, pend] of Object.entries(profile.pending || {})) {
    if (!pend || Date.now() - Number(pend.sentAt || 0) > 10 * 60 * 1000) { delete profile.pending[m]; pendingDirty = true; }
  }
  if (pendingDirty) saveProfile(tgId, profile);

  const liveList = running && !forceLive
    ? accounts.map((a) => null)
    : await Promise.all(accounts.map((a) => getLiveForAccount(tgId, a)));

  let totalBalance = 0, anyBalance = false, totalFarmed = 0, best = 0, needLogin = 0;
  const accountViews = accounts.map((a, i) => {
    const st = fstate[a.name] || {};
    const live = liveList[i];
    totalFarmed += Number(st.points) || 0;
    best = Math.max(best, Number(st.bestScore) || 0, Number(live?.bestScore) || 0);
    const wallet = live?.wallet || (st.balance != null ? { balance: st.balance, value_rupees: st.valueRupees } : null);
    if (wallet && typeof wallet.balance === 'number') { totalBalance += wallet.balance; anyBalance = true; }
    const signedIn = live ? live.signedIn : (st.needsLogin ? false : null);
    const needsLogin = live ? (live.signedIn === false || !!st.needsLogin) : !!st.needsLogin;
    if (needsLogin) needLogin++;
    return {
      name: a.name,
      mobile: normalizeMobile(a.mobile || a.name),
      mobileMasked: maskMobile(a.mobile || a.name),
      mobileLast4: normalizeMobile(a.mobile || a.name).slice(-4),
      addedAt: a.addedAt || null,
      lastLoginAt: a.lastLoginAt || null,
      needsLogin,
      signedIn,
      failure: live?.failure || null,
      liveError: live && live.ok === false ? live.error : null,
      wallet,
      playsToday: live?.playsToday ?? null,
      hourly: live?.hourly || null,
      bestScore: Math.max(Number(st.bestScore) || 0, Number(live?.bestScore) || 0) || null,
      state: {
        points: Number(st.points) || 0,
        successes: Number(st.successes) || 0,
        failures: Number(st.failures) || 0,
        lastPlayAt: st.lastPlayAt || null,
        authError: st.authError || null,
        needsLogin: !!st.needsLogin,
      },
    };
  });

  const job = publicJob(tgId, accounts);
  const appUrl = readWebappUrl();
  const pendingList = Object.entries(profile.pending || {}).map(([m, pend]) => ({ mobile: normalizeMobile(m), mobileMasked: maskMobile(m), sentAt: pend?.sentAt || null }));
  // Sort accounts so the most recently linked appear first.
  accountViews.sort((a, b) => String(b.addedAt || '').localeCompare(String(a.addedAt || '')));
  return {
    ok: true,
    user: { id: tgId, firstName: profile.firstName, lastName: profile.lastName, username: profile.username },
    app: { name: 'Santa Catch Farm', botUsername, url: appUrl, maxAccounts: MAX_ACCOUNTS, campaignEnd: Number.isFinite(CAMPAIGN_END) ? new Date(CAMPAIGN_END).toISOString() : null, serverTime: Date.now() },
    prefs: profile.prefs,
    accounts: accountViews,
    pending: pendingList,
    job,
    totals: { wallet: anyBalance ? totalBalance : null, farmed: totalFarmed, best, needLogin },
    referrals: { count: (profile.referrals || []).length, link: `https://t.me/${botUsername}?start=ref_${tgId}`, referredBy: profile.referredBy || null },
  };
}

function readWebappUrl() {
  try { return fs.readFileSync(WEBAPP_URL_FILE, 'utf8').trim(); } catch { return process.env.WEBAPP_URL || ''; }
}

// ---------------- leaderboard ----------------
function buildLeaderboard(meId) {
  const rows = [];
  for (const id of listUserIds()) {
    const profile = loadProfile(id);
    const accounts = loadUserAccounts(id);
    if (!accounts.length) continue;
    const st = loadUserState(id);
    let points = 0, best = 0, balance = 0, anyBal = false;
    for (const k of Object.keys(st)) {
      points += Number(st[k]?.points) || 0;
      best = Math.max(best, Number(st[k]?.bestScore) || 0);
      if (st[k]?.balance != null) { balance += Number(st[k].balance) || 0; anyBal = true; }
    }
    const name = [profile.firstName, profile.lastName].filter(Boolean).join(' ') || (profile.username ? '@' + profile.username : 'Player ' + id.slice(-4));
    rows.push({ tgId: id, name, username: profile.username || '', points, balance: anyBal ? balance : null, accounts: accounts.length, best: best || null, isMe: String(id) === String(meId) });
  }
  rows.sort((a, b) => b.points - a.points || (b.balance || 0) - (a.balance || 0));
  rows.forEach((r, i) => { r.rank = i + 1; });
  return { ok: true, totalUsers: rows.length, rows: rows.slice(0, 20) };
}

// ---------------- hourly scheduler ----------------
// Runs at :01 IST and keeps catching up on every tick until each user's current hour is done
// (so a server restart/downtime during :01 never skips an hour). Each user's drain run farms
// ALL of their linked numbers in parallel; `lastAutoHour` prevents duplicates within an hour.
function flushPendingAuto() {
  for (const [id, pend] of [...pendingAutoStart.entries()]) {
    try {
      if (isJobRunning(id)) continue;
      pendingAutoStart.delete(id);
      if (Date.now() - Number(pend.at || 0) > 60 * 60 * 1000) continue;
      startFarmJob(id, { trigger: pend.trigger })
        .then((r) => wlog(`queued ${pend.trigger} run for ${id}: ${r.ok ? 'started' : 'skipped' + (r.code ? ' ' + r.code : '')}`))
        .catch((e) => wlog(`queued run error ${id}: ${e.message}`));
    } catch (e) {
      wlog(`flushPendingAuto error ${id}: ${e.message}`);
    }
  }
}
const schedAttempt = new Map(); // id -> last attempt ms (throttle retries)
function checkScheduler() {
  try {
    if (Number.isFinite(CAMPAIGN_END) && Date.now() > CAMPAIGN_END) return;
    flushPendingAuto();
    const p = istParts();
    if (p.mi < 1) return; // hourly quota resets at the top of each IST hour; start from :01
    const hk = istHourKey();
    for (const id of listUserIds()) {
      try {
        const profile = loadProfile(id);
        if (profile.autoFarm === false) continue;
        if (String(profile.lastAutoHour || '') >= hk) continue; // this hour already farmed
        const accounts = loadUserAccounts(id);
        if (!accounts.length) continue;
        if (isJobRunning(id)) continue; // a run is active; it covers this hour when it finishes/marks the hour
        if (Date.now() - (schedAttempt.get(id) || 0) < 60000) continue;
        schedAttempt.set(id, Date.now());
        startFarmJob(id, { trigger: 'auto' })
          .then((r) => {
            if (r.ok || r.code === 'queued' || r.code === 'hour_quota_done') {
              if (r.code === 'hour_quota_done') {
                const pr = loadProfile(id);
                pr.lastAutoHour = hk;
                saveProfile(id, pr);
              }
              wlog(`scheduler: ${id} ${r.ok ? 'started' : r.code} (${hk})`);
            } else {
              wlog(`scheduler: ${id} skipped (${hk}) ${r.code || ''}`);
            }
          })
          .catch((e) => wlog(`scheduler error ${id}: ${e.message}`));
      } catch (e) {
        wlog(`scheduler user error ${id}: ${e.message}`);
      }
    }
  } catch (e) {
    wlog('scheduler error:', e.message);
  }
}

// ---------------- API handlers ----------------
async function handleApi(req, res, url) {
  const route = url.pathname;
  const method = req.method || 'GET';
  if (route === '/api/health' && method === 'GET') {
    return sendJson(res, 200, { ok: true, service: 'santa-catch-miniapp', now: Date.now(), users: listUserIds().length, botUsername });
  }
  const tgUser = getUserFromReq(req, url);
  if (!tgUser) {
    return sendJson(res, 401, { ok: false, code: 'unauthorized', message: 'Open this app from inside Telegram via @' + botUsername });
  }
  const tgId = String(tgUser.id);

  if (route === '/api/me' && method === 'GET') {
    const forceLive = url.searchParams.get('live') === '1';
    const payload = await buildMePayload(tgUser, { forceLive });
    return sendJson(res, 200, payload);
  }

  if (route === '/api/leaderboard' && method === 'GET') {
    return sendJson(res, 200, buildLeaderboard(tgId));
  }

  if (method !== 'POST') return sendJson(res, 404, { ok: false, code: 'not_found', message: 'Unknown endpoint' });
  let body;
  try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { ok: false, code: 'bad_body', message: e.message }); }

  if (route === '/api/prefs') {
    const profile = loadProfile(tgId, tgUser);
    const { darkMode, hourlyAlerts, autoFarm, mode } = body || {};
    if (mode === 'fast' || mode === '5x') {
      return sendJson(res, 200, { ok: false, code: 'paid_locked', message: '5x Fast (₹2) paid feature is locked — free 3x Normal mode active.' });
    }
    if (typeof darkMode === 'boolean') profile.prefs.darkMode = darkMode;
    if (typeof hourlyAlerts === 'boolean') profile.prefs.hourlyAlerts = hourlyAlerts;
    if (typeof autoFarm === 'boolean') profile.autoFarm = autoFarm;
    if (mode === 'normal') profile.prefs.mode = 'normal';
    saveProfile(tgId, profile);
    return sendJson(res, 200, { ok: true, prefs: profile.prefs });
  }

  if (route === '/api/login/send') {
    const mobile = normalizeMobile(body?.mobile);
    if (!isValidMobile(mobile)) return sendJson(res, 200, { ok: false, code: 'bad_mobile', message: 'Sahi 10-digit mobile number daalein (jaise 9876543210).' });
    const accounts = loadUserAccounts(tgId);
    const existing = accounts.find((a) => normalizeMobile(a.mobile) === mobile || a.name === mobile);
    if (!existing && accounts.length >= MAX_ACCOUNTS) {
      return sendJson(res, 200, { ok: false, code: 'max_accounts', message: `Ek Telegram user max ${MAX_ACCOUNTS} numbers link kar sakta hai.` });
    }
    const profile = loadProfile(tgId, tgUser);
    const prev = profile.pending?.[mobile];
    if (prev && Date.now() - Number(prev.sentAt || 0) < 20000) {
      const wait = Math.ceil((20000 - (Date.now() - Number(prev.sentAt || 0))) / 1000);
      return sendJson(res, 200, { ok: false, code: 'cooldown', retryAfter: wait, message: `Thoda rukein — ${wait}s baad dobara bhejein.` });
    }
    const device = existing?.device || crypto.randomUUID();
    let r;
    try { r = await requestOtp(mobile, device); }
    catch (e) { return sendJson(res, 200, { ok: false, code: 'network', message: 'Site se connect nahi ho paya: ' + e.message }); }
    if (!r.ok) {
      const err = r.error || {};
      return sendJson(res, 200, { ok: false, code: err.code || r.stage || 'send_failed', message: err.message || 'OTP bhejne mein problem hui.', retryAfter: err.retryAfter || null });
    }
    profile.pending = profile.pending || {};
    profile.pending[mobile] = { device, sentAt: Date.now() };
    saveProfile(tgId, profile);
    wlog(`OTP requested for user ${tgId} mobile ${maskMobile(mobile)} (${existing ? 're-login' : 'new'})`);
    return sendJson(res, 200, { ok: true, mobileMasked: maskMobile(mobile), existing: !!existing, message: 'WhatsApp par 4-digit OTP bhej diya gaya.' });
  }

  if (route === '/api/login/cancel') {
    const mobile = normalizeMobile(body?.mobile);
    const profile = loadProfile(tgId, tgUser);
    if (mobile && profile.pending && profile.pending[mobile]) {
      delete profile.pending[mobile];
      saveProfile(tgId, profile);
    }
    return sendJson(res, 200, { ok: true });
  }

  if (route === '/api/login/verify') {
    const mobile = normalizeMobile(body?.mobile);
    const code = String(body?.code || '').trim();
    if (!isValidMobile(mobile)) return sendJson(res, 200, { ok: false, code: 'bad_mobile', message: 'Mobile number sahi nahi hai.' });
    if (!/^\d{4,8}$/.test(code)) return sendJson(res, 200, { ok: false, code: 'bad_otp', message: '4-digit OTP code daalein.' });
    const profile = loadProfile(tgId, tgUser);
    const pend = profile.pending?.[mobile];
    if (!pend) return sendJson(res, 200, { ok: false, code: 'no_pending', message: 'Pehle "Send WhatsApp OTP" dabayein.' });
    if (Date.now() - Number(pend.sentAt || 0) > 10 * 60 * 1000) {
      delete profile.pending[mobile]; saveProfile(tgId, profile);
      return sendJson(res, 200, { ok: false, code: 'expired', message: 'OTP request expire ho gayi — dobara bhejein.' });
    }
    let r;
    try { r = await verifyOtpLogin({ mobile, otp: code, device: pend.device }); }
    catch (e) { return sendJson(res, 200, { ok: false, code: 'network', message: 'Site se connect nahi ho paya: ' + e.message }); }
    if (!r.ok) {
      const err = r.error || {};
      return sendJson(res, 200, { ok: false, code: err.code || r.stage || 'verify_failed', message: err.message || 'OTP verify nahi hua. Code check karke dobara try karein.' });
    }
    const accKey = mobile;
    upsertUserAccount(tgId, {
      name: accKey, mobile, device: r.device, token: r.token, cookie: r.cookie,
      lastLoginAt: new Date().toISOString(), source: 'mini-app-otp',
    });
    delete profile.pending[mobile];
    saveProfile(tgId, profile);
    const fstate = loadUserState(tgId);
    if (fstate[accKey]) {
      fstate[accKey].needsLogin = false;
      delete fstate[accKey].authError;
      saveUserState(tgId, fstate);
    }
    liveCache.delete(`${tgId}:${accKey}`); // refresh this account's live status; keep others' cached quota for goal calc
    wlog(`login saved for user ${tgId} mobile ${maskMobile(mobile)} signedIn=${r.signedIn}`);
    const wallet = r.home?.points || null;
    // Auto-start farming as soon as a number is linked / re-logged in (queued if a run is already active).
    let autoFarm = null;
    try {
      const ar = await startFarmJob(tgId, { trigger: 'auto-add', queueIfRunning: true });
      autoFarm = { started: !!ar.ok, queued: !!ar.queued, running: isJobRunning(tgId), code: ar.code || null, message: ar.message || null };
    } catch (e) {
      wlog(`auto-start error for ${tgId}: ${e.message}`);
      autoFarm = { started: false, queued: false, running: isJobRunning(tgId), code: 'error', message: null };
    }
    wlog(`auto-start after login for ${tgId}: started=${autoFarm.started} queued=${autoFarm.queued} running=${autoFarm.running}${autoFarm.code ? ' code=' + autoFarm.code : ''}`);
    const message = autoFarm.started || autoFarm.running
      ? 'Number link ho gaya — farming auto-start ho gayi!'
      : autoFarm.queued
        ? 'Number link ho gaya — current run ke baad turant farm hoga.'
        : autoFarm.code === 'hour_quota_done'
          ? 'Number link ho gaya — is ghante ka quota poora, next hour :01 par farm hoga.'
          : 'Number link ho gaya!';
    return sendJson(res, 200, {
      ok: true,
      mobileMasked: maskMobile(mobile),
      signedIn: !!r.signedIn,
      wallet,
      autoFarm,
      message,
    });
  }

  if (route === '/api/accounts/remove') {
    const name = String(body?.name || '');
    if (!name) return sendJson(res, 200, { ok: false, code: 'bad_name', message: 'Account name missing.' });
    if (isJobRunning(tgId)) return sendJson(res, 200, { ok: false, code: 'running', message: 'Pehle run rok dein, phir number remove karein.' });
    const removed = removeUserAccount(tgId, name);
    try {
      const st = loadUserState(tgId);
      if (st[name]) { delete st[name]; saveUserState(tgId, st); }
    } catch {}
    invalidateLive(tgId);
    if (removed) wlog(`user ${tgId} removed account ${name}`);
    return sendJson(res, 200, { ok: removed, code: removed ? undefined : 'not_found', message: removed ? 'Number unlink ho gaya.' : 'Account nahi mila.' });
  }

  if (route === '/api/farm/start') {
    const r = await startFarmJob(tgId, { trigger: 'manual' });
    return sendJson(res, 200, r);
  }

  if (route === '/api/farm/stop') {
    return sendJson(res, 200, { ...stopFarmJob(tgId) });
  }

  return sendJson(res, 404, { ok: false, code: 'not_found', message: 'Unknown endpoint' });
}

// ---------------- static ----------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8' };
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel === '/favicon.ico') { res.writeHead(204); return res.end(); }
  const file = path.normalize(path.join(MINIAPP_DIR, rel));
  if (!file.startsWith(MINIAPP_DIR)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  });
}

// ---------------- http server ----------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url);
    res.writeHead(405); res.end('method not allowed');
  } catch (e) {
    wlog('request error', url.pathname, e.stack || e.message);
    try { sendJson(res, 500, { ok: false, code: 'server_error', message: 'Internal error' }); } catch {}
  }
});

async function main() {
  ensureDir(DATA_DIR);
  ensureDir(USERS_DIR);
  try {
    const me = await tgCall('getMe', {});
    if (me?.ok && me.result?.username) botUsername = me.result.username;
  } catch { /* keep fallback */ }
  try {
    const url = readWebappUrl();
    if (url) {
      const r = await tgCall('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Open App', web_app: { url } } }, { timeoutMs: 10000 });
      wlog('menu button set:', r?.ok ? 'ok' : JSON.stringify(r).slice(0, 160), url);
    }
  } catch (e) { wlog('menu button error:', e.message); }
  server.listen(PORT, HOST, () => {
    wlog(`listening on http://${HOST}:${PORT} (bot @${botUsername}, data ${DATA_DIR})`);
  });
  if (process.env.WEBAPP_DISABLE_SCHEDULER !== '1') {
    setInterval(checkScheduler, Math.max(250, SCHED_TICK_MS));
    checkScheduler();
  }
}

if (process.argv[1]?.endsWith('webapp-server.mjs')) {
  main().catch((e) => { wlog('FATAL', e.stack || e.message); process.exit(1); });
}
