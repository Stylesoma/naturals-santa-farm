#!/usr/bin/env node
// Telegram bot app — multi-account Santa Catch farmer + OTP login handler.
//
// Configure TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env (see .env.example), then:
//   node bot.mjs
//
// Only messages from TELEGRAM_CHAT_ID are processed. Requires no npm dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getConfig, sendMessage, getUpdates, tgConfigured, tgCall, answerCallbackQuery, setMyCommands } from './notify.mjs';
import { loadAccounts, upsertAccount, removeAccount, findAccount } from './accounts.mjs';
import { requestOtp, verifyOtpLogin, normalizeMobile, isValidMobile } from './auth.mjs';
import { getPlayState, getHomeState } from './state.mjs';
import { lockIsActive, killLockHolder } from './lock.mjs';
import { loadProfile, saveProfile, touchProfile } from './user-store.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
process.chdir(DIR);
const FARM_SCRIPT = path.join(DIR, 'farm.mjs');
const FARM_STATE_FILE = path.join(DIR, 'farm-state.json');
const FARM_LOG_FILE = path.join(DIR, 'farm.log');
const BOT_STATE_FILE = process.env.BOT_STATE_FILE || path.join(DIR, 'bot-state.json');

function log(...parts) {
  const line = `[${new Date().toISOString()}] [bot] ${parts.join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(path.join(DIR, 'bot.log'), line + '\n'); } catch {}
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
const pad2 = (n) => String(n).padStart(2, '0');

function loadBotState() {
  try { return JSON.parse(fs.readFileSync(BOT_STATE_FILE, 'utf8')); } catch { return { offset: 0, pending: {} }; }
}
function saveBotState() {
  try { fs.writeFileSync(BOT_STATE_FILE, JSON.stringify(botState, null, 2)); } catch {}
}
function loadFarmState() {
  try { return JSON.parse(fs.readFileSync(FARM_STATE_FILE, 'utf8')); } catch { return {}; }
}
function saveFarmState(st) {
  try { fs.writeFileSync(FARM_STATE_FILE, JSON.stringify(st, null, 2)); } catch {}
}

let botState = loadBotState();
botState.pending ||= {};

// ---------- IST time helpers ----------
const IST_OFFSET_MS = 5.5 * 3600 * 1000;
function istParts(ts = Date.now()) {
  const d = new Date(ts + IST_OFFSET_MS);
  return {
    y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(),
    h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds(),
  };
}
function fmtIST(ts = Date.now()) {
  const p = istParts(ts);
  return `${p.y}-${pad2(p.mo)}-${pad2(p.d)} ${pad2(p.h)}:${pad2(p.mi)} IST`;
}
function hourKeyIST(ts = Date.now()) {
  const p = istParts(ts);
  return `${p.y}-${pad2(p.mo)}-${pad2(p.d)}T${pad2(p.h)}`;
}
function hhmmIST(iso) {
  if (!iso) return '?';
  const m = String(iso).match(/T(\d{2}:\d{2})/);
  return m ? m[1] + ' IST' : String(iso);
}
function maskMobile(m) {
  const d = normalizeMobile(m || '');
  if (d.length !== 10) return m || '';
  return `+91 ${d.slice(0, 2)}•••••${d.slice(-3)}`;
}

// ---------- account state helpers ----------
async function fetchAccountSnapshot(acct) {
  const out = { name: acct.name, sc: null, signedIn: null, points: null, failure: null, error: null };
  try {
    const [ps, hm] = await Promise.all([getPlayState(acct.cookie), getHomeState(acct.cookie)]);
    out.sc = ps.santa_catch;
    out.signedIn = ps.signedIn;
    out.failure = ps.failure || null;
    out.points = hm?.points || null;
  } catch (e) { out.error = e.message; }
  return out;
}

function effectiveScheduler() {
  if (botState.scheduler !== undefined) return !!botState.scheduler;
  return getConfig().scheduler;
}

async function buildStatusText() {
  const cfg = getConfig();
  const accounts = loadAccounts();
  const fstate = loadFarmState();
  const lock = lockIsActive();
  const lines = [];
  lines.push('📊 Santa Catch status');
  lines.push(`Time: ${fmtIST()} · ${Number.isFinite(Date.parse(cfg.campaignEnd || '')) ? `campaign ends ${cfg.campaignEnd}` : 'campaign end: follows server (no fixed cutoff)'}`);
  lines.push(`Farm: ${lock ? `running (pid ${lock.pid}, ${lock.mode}, started ${fmtIST(Date.parse(lock.startedAt))})` : 'idle'}`);
  lines.push(`Hourly scheduler: ${effectiveScheduler() ? 'ON' : 'OFF'}${botState.lastScheduledHour ? ` (last: ${botState.lastScheduledHour} IST hour)` : ''}`);
  if (!accounts.length) {
    lines.push('', 'No accounts yet. Add one with /login <name> <10-digit mobile>');
    return lines.join('\n');
  }
  const snaps = await Promise.all(accounts.map((a) => fetchAccountSnapshot(a)));
  let totalBalance = 0, totalFarmed = 0, anyBalance = false, needLogin = 0;
  lines.push('');
  for (const s of snaps) {
    const st = fstate[s.name] || {};
    totalFarmed += Number(st.points || 0);
    const a = accounts.find((x) => x.name === s.name);
    if (s.sc) {
      const hl = s.sc.hourly_limit || {};
      const bal = s.points ? s.points.balance : null;
      if (bal != null) { totalBalance += Number(bal) || 0; anyBalance = true; }
      lines.push(`• ${s.name}: wallet ${bal ?? '?'} pts${s.points ? ` (₹${s.points.value_rupees})` : ''} | today ${s.sc.plays_today} | hour ${hl.plays_this_hour ?? '?'}/${hl.max ?? '?'} left ${hl.plays_left ?? '?'} (resets ${hhmmIST(hl.resets_at)}) | best ${s.sc.my_best_score} | ✅`);
    } else {
      needLogin++;
      const why = s.error ? s.error : (s.failure ? `${s.failure.code}: ${s.failure.message}` : 'not signed in');
      lines.push(`• ${s.name}: ⚠️ login required / unavailable (${why})${st.needsLogin ? ' [flagged]' : ''}`);
      if (a?.mobile) lines.push(`   ↳ re-login: /login ${s.name} ${a.mobile}`);
    }
  }
  lines.push('');
  if (anyBalance) lines.push(`💰 Total wallet: ${totalBalance} pts (₹${(totalBalance / 100).toFixed(2)})`);
  lines.push(`🕹 Farmed via bot: ${totalFarmed} pts across ${accounts.length} account(s)${needLogin ? ` · ${needLogin} need login` : ''}`);
  const p = istParts();
  lines.push(`🔁 Next hourly reset: ${pad2((p.h + 1) % 24)}:00 IST`);
  return lines.join('\n');
}

function buildAccountsText() {
  const accounts = loadAccounts();
  if (!accounts.length) return 'No accounts saved. Add one with /login <name> <10-digit mobile>';
  const fstate = loadFarmState();
  const lines = [`👥 Accounts (${accounts.length})`];
  for (const a of accounts) {
    const st = fstate[a.name] || {};
    lines.push(`• ${a.name}${a.mobile ? ` · ${maskMobile(a.mobile)}` : ''} · device ${String(a.device || '?').slice(0, 8)}… · farmed ${st.points || 0} pts / ${st.successes || 0} plays${st.bestScore ? ` · best ${st.bestScore}` : ''}${st.needsLogin ? ' · ⚠️ needs login' : ''}`);
  }
  return lines.join('\n');
}

function tailLog(n = 12) {
  try {
    const lines = fs.readFileSync(FARM_LOG_FILE, 'utf8').trimEnd().split(/\r?\n/);
    return lines.slice(-Math.max(1, Math.min(n, 40))).join('\n');
  } catch { return '(farm.log is empty)'; }
}

function spawnFarm(extraArgs) {
  const args = [FARM_SCRIPT, ...extraArgs];
  const child = spawn(process.execPath, args, { cwd: DIR, detached: true, stdio: 'ignore', env: process.env });
  child.unref();
  return child;
}

// ---------- command handlers ----------
const MENU_KEYBOARD = {
  inline_keyboard: [
    [{ text: '🔄 Refresh status', callback_data: 'status' }, { text: '🚀 Farm now', callback_data: 'farm' }],
    [{ text: '👥 Accounts', callback_data: 'accounts' }, { text: '📜 Log', callback_data: 'log' }],
    [{ text: '⏱ Scheduler', callback_data: 'scheduler' }, { text: '❓ Help', callback_data: 'help' }],
  ],
};

const BOT_COMMANDS = [
  { command: 'status', description: 'Wallet, limits & farm status' },
  { command: 'farm', description: 'Start farming now (/farm [name])' },
  { command: 'accounts', description: 'List saved accounts' },
  { command: 'login', description: 'Send WhatsApp OTP (/login name mobile)' },
  { command: 'otp', description: 'Verify OTP code (/otp name code)' },
  { command: 'once', description: 'Play one round (/once name)' },
  { command: 'stop', description: 'Stop the running farm' },
  { command: 'log', description: 'Show recent farm log' },
  { command: 'scheduler', description: 'Hourly auto-farm on/off' },
  { command: 'remove', description: 'Remove a saved account' },
  { command: 'help', description: 'Show all commands & buttons' },
];

// Commands shown to every Telegram user (the Mini App itself is free for everyone).
const PUBLIC_COMMANDS = [
  { command: 'start', description: 'Open Santa Catch Farm Mini App' },
  { command: 'app', description: 'Open the Mini App' },
  { command: 'help', description: 'How to use the app' },
];

function getWebappUrl() {
  try {
    const t = fs.readFileSync(path.join(DIR, '.webapp-url'), 'utf8').trim();
    if (t) return t;
  } catch {}
  return process.env.WEBAPP_URL || '';
}

// Track who invited a new Telegram user (/start ref_<tgId>) in their mini-app profiles.
function recordReferral(chatId, from, payload) {
  try {
    const m = /^ref_(\d{1,20})$/.exec(String(payload || ''));
    if (!m) return;
    const refId = m[1];
    if (refId === String(chatId)) return;
    const prof = touchProfile(chatId, { first_name: from?.first_name || '', last_name: from?.last_name || '', username: from?.username || '' });
    if (prof.referredBy) return;
    prof.referredBy = refId;
    saveProfile(chatId, prof);
    const rp = loadProfile(refId);
    rp.referrals = Array.isArray(rp.referrals) ? rp.referrals : [];
    if (!rp.referrals.includes(String(chatId))) {
      rp.referrals.push(String(chatId));
      saveProfile(refId, rp);
    }
  } catch (e) { log('referral error:', e.message); }
}

async function sendPublicWelcome(chatId, from, extra) {
  const url = getWebappUrl();
  const name = from?.first_name ? ` ${from.first_name}` : '';
  const lines = [
    `👋 Hi${name}! Santa Catch Farm — free multi-account Naturals Santa Catch auto-farm.`,
    '',
    'Mini App me apne numbers WhatsApp OTP se link karein aur sabko ek saath parallel farm karein. Auto-farm har ghante :01 IST par free chalta hai.',
  ];
  if (extra) lines.push('', extra);
  const replyMarkup = url ? { inline_keyboard: [[{ text: '🎅 Open Santa Catch Farm App', web_app: { url } }]] } : undefined;
  await sendMessage(lines.join('\n'), { chatId, replyMarkup });
}

const HELP = [
  '🤖 Naturals Santa Catch Bot',
  '',
  'Open the Mini App via the "Open App" menu button (or /app) for the free multi-account UI.',
  'Tap a button below, or use a command:',
  '',
  '/status — wallet, limits, accounts overview',
  '/accounts — list saved accounts',
  '/login <name> <10-digit mobile> — send WhatsApp OTP & add / re-login an account',
  '/otp <name> <4-digit code> — verify OTP and save the session',
  '/farm [name] — start farming now (all accounts or one named account)',
  '/once <name> — play one round for an account',
  '/stop — stop the currently running farm process',
  '/log [n] — last n lines of farm.log',
  '/scheduler [on|off] — hourly auto-farm scheduler (runs at :01 IST every hour)',
  '/remove <name> — remove a saved account',
].join('\n');

function isValidName(name) {
  return /^[A-Za-z0-9_-]{1,24}$/.test(name || '');
}

async function handleLogin(args, say) {
  const [name, mobileRaw] = args;
  if (!isValidName(name) || !mobileRaw) {
    return say('Usage: /login <name> <10-digit mobile>\nExample: /login main 9876543210');
  }
  const mobile = normalizeMobile(mobileRaw);
  if (!isValidMobile(mobile)) return say('❌ Invalid mobile number. Send a 10-digit Indian mobile number (e.g. 9876543210).');
  const existing = findAccount(name);
  const device = existing?.device || (await import('node:crypto')).randomUUID();
  await say(`📨 Requesting WhatsApp OTP for ${maskMobile(mobile)} (account: ${name})…`);
  let res;
  try {
    res = await requestOtp(mobile, device);
  } catch (e) {
    return say(`❌ Network error while requesting OTP: ${e.message}`);
  }
  if (!res.ok) {
    const err = res.error || {};
    return say(`❌ sendOtp failed: ${err.code || res.stage || 'error'}${err.message ? ` — ${err.message}` : ''}${err.retryAfter ? ` (retry after ${err.retryAfter}s)` : ''}`);
  }
  botState.pending[name] = { mobile, device, sentAt: Date.now() };
  saveBotState();
  const extra = res.data ? `\nServer: ${JSON.stringify(res.data).slice(0, 300)}` : '';
  await say(`✅ OTP sent on WhatsApp to ${maskMobile(mobile)} for account “${name}”.\n\nReply with:\n/otp ${name} <4-digit code>\n(or just send the 4-digit code within 10 minutes)${extra}`);
}

async function handleOtp(name, code, say) {
  const p = botState.pending[name];
  if (!p) return say(`No pending login for “${name}”. Start with:\n/login ${name} <10-digit mobile>`);
  if (Date.now() - p.sentAt > 10 * 60 * 1000) {
    delete botState.pending[name]; saveBotState();
    return say(`⌛ OTP request for “${name}” expired. Send /login ${name} ${p.mobile} again.`);
  }
  if (!/^\d{4,8}$/.test(code || '')) return say(`Usage: /otp ${name} <code>`);
  await say(`🔐 Verifying OTP for “${name}” (${maskMobile(p.mobile)})…`);
  let res;
  try {
    res = await verifyOtpLogin({ mobile: p.mobile, otp: code, device: p.device });
  } catch (e) {
    return say(`❌ Network error while verifying OTP: ${e.message}`);
  }
  if (!res.ok) {
    const err = res.error || {};
    log('verify failed', name, JSON.stringify(err), 'stage=', res.stage, 'setCookies=', JSON.stringify(res.setCookies || []));
    return say(`❌ OTP verification failed: ${err.code || res.stage || 'error'}${err.message ? ` — ${err.message}` : ''}\nCheck the code and retry: /otp ${name} ${code || '<code>'}`);
  }
  upsertAccount({
    name, mobile: p.mobile, device: res.device, token: res.token, cookie: res.cookie,
    lastLoginAt: new Date().toISOString(), source: 'otp',
  });
  delete botState.pending[name]; saveBotState();
  const fstate = loadFarmState();
  if (fstate[name]) { fstate[name].needsLogin = false; delete fstate[name].authError; saveFarmState(fstate); }
  const snap = await fetchAccountSnapshot(findAccount(name));
  const lines = [`✅ Login saved for “${name}” (${maskMobile(p.mobile)}).`];
  if (snap.sc) {
    lines.push(`Wallet: ${snap.points?.balance ?? '?'} pts (₹${snap.points?.value_rupees ?? '?'})`);
    lines.push(`Hourly quota: ${snap.sc.hourly_limit?.plays_left ?? '?'}/${snap.sc.hourly_limit?.max ?? '?'} left (resets ${hhmmIST(snap.sc.hourly_limit?.resets_at)}) · best ${snap.sc.my_best_score}`);
    lines.push(`Start farming: /farm ${name}`);
  } else {
    lines.push(`⚠️ Session saved but /play still reports: ${snap.failure ? `${snap.failure.code}: ${snap.failure.message}` : (snap.error || 'not signed in')}`);
  }
  await say(lines.join('\n'));
}

async function handleFarm(args, say) {
  const name = args[0];
  const accounts = loadAccounts();
  if (!accounts.length) return say('No accounts saved. Add one first: /login <name> <10-digit mobile>');
  if (name && !accounts.some((a) => a.name === name)) {
    return say(`Unknown account “${name}”. Saved: ${accounts.map((a) => a.name).join(', ')}`);
  }
  const lock = lockIsActive();
  if (lock) return say(`⏳ A farm run is already active (pid ${lock.pid}, ${lock.mode}, started ${fmtIST(Date.parse(lock.startedAt))}). Wait for it to finish or /stop.`);
  spawnFarm(['--drain', '--minutes', '14', '--notify-always', ...(name ? ['--account', name] : [])]);
  const target = name ? `“${name}”` : `all accounts (${accounts.map((a) => a.name).join(', ')})`;
  await say(`🚀 Farming started for ${target}: up to 10 plays per account (~8 min). I'll send the summary here when done.`);
}

async function handleOnce(args, say) {
  const name = args[0];
  const accounts = loadAccounts();
  if (!name || !accounts.some((a) => a.name === name)) {
    return say(`Usage: /once <name> — saved accounts: ${accounts.map((a) => a.name).join(', ') || '(none)'}`);
  }
  const lock = lockIsActive();
  if (lock) return say(`⏳ A farm run is already active (pid ${lock.pid}). Wait or /stop.`);
  spawnFarm(['--once', '--minutes', '3', '--notify-always', '--account', name]);
  await say(`🚀 Single round started for “${name}” (~45 s). Summary will follow.`);
}

async function handleCallback(cq) {
  const cfg = getConfig();
  const chatId = String(cq?.message?.chat?.id || cq?.from?.id || '');
  if (!chatId || String(cfg.chatId) !== chatId) return; // ignore everyone else
  const data = String(cq.data || '');
  const menuSay = (t) => sendMessage(t, { chatId, replyMarkup: MENU_KEYBOARD });
  await answerCallbackQuery(cq.id, data === 'status' ? 'Refreshing…' : '');
  switch (data) {
    case 'status': return menuSay(await buildStatusText());
    case 'farm': return handleFarm([], menuSay);
    case 'accounts': return menuSay(buildAccountsText());
    case 'log': return menuSay(`📜 farm.log (last 12 lines):\n${tailLog(12).slice(-3800)}`);
    case 'scheduler': {
      const lines = [
        `⏱ Hourly scheduler: ${effectiveScheduler() ? 'ON' : 'OFF'}`,
        `Last scheduled hour: ${botState.lastScheduledHour || '(none)'}`,
        'Runs at minute 1 of every IST hour while this bot process is alive.',
        'Use /scheduler on or /scheduler off to change.',
      ];
      return menuSay(lines.join('\n'));
    }
    case 'help': return menuSay(HELP);
    default: return menuSay(HELP);
  }
}

async function handleUpdate(upd) {
  if (upd.callback_query) return handleCallback(upd.callback_query);
  const msg = upd.message;
  if (!msg || !msg.chat) return;
  const cfg = getConfig();
  const chatId = String(msg.chat.id);
  const text = String(msg.text || '').trim();
  // Any Telegram user can open the Mini App; owner-only commands stay restricted to TELEGRAM_CHAT_ID.
  if (String(cfg.chatId) !== chatId) {
    if (!text) return;
    const p0 = text.split(/\s+/);
    const c0 = text.startsWith('/') ? p0[0].slice(1).replace(/@.*$/, '').toLowerCase() : '';
    if (c0 === 'start' || c0 === 'app') recordReferral(chatId, msg.from, p0[1] || '');
    return sendPublicWelcome(chatId, msg.from);
  }
  if (!text) return;
  const say = (t) => sendMessage(t, { chatId });
  const menuSay = (t) => sendMessage(t, { chatId, replyMarkup: MENU_KEYBOARD });
  const isCmd = text.startsWith('/');
  let cmd = null, args = [];
  if (isCmd) {
    const parts = text.split(/\s+/);
    cmd = parts[0].slice(1).replace(/@.*$/, '').toLowerCase();
    args = parts.slice(1);
  }

  // plain 4-digit code while one login is pending
  if (!isCmd && /^\d{4,8}$/.test(text)) {
    const pendingNames = Object.keys(botState.pending);
    if (pendingNames.length === 1) {
      return handleOtp(pendingNames[0], text, say);
    }
  }

  switch (cmd) {
    case 'start':
    case 'help':
      return menuSay(HELP);
    case 'status':
      return menuSay(await buildStatusText());
    case 'accounts':
      return menuSay(buildAccountsText());
    case 'login':
    case 'add':
      return handleLogin(args, say);
    case 'otp':
      if (!args[0] || !args[1]) return say('Usage: /otp <name> <4-digit code>');
      return handleOtp(args[0], args[1], say);
    case 'farm':
      return handleFarm(args, say);
    case 'once':
      return handleOnce(args, say);
    case 'stop': {
      const cur = lockIsActive();
      if (!cur) return say('Nothing is running right now.');
      killLockHolder();
      log('stopped farm pid', cur.pid, 'on user request');
      return say(`🛑 Stopped farm process (pid ${cur.pid}).`);
    }
    case 'log': {
      const n = Math.min(40, Math.max(1, Number(args[0]) || 12));
      const tail = tailLog(n);
      return say(`📜 farm.log (last ${n} lines):\n${tail.slice(-3800)}`);
    }
    case 'scheduler': {
      const sub = (args[0] || '').toLowerCase();
      if (sub === 'on' || sub === 'off') {
        botState.scheduler = sub === 'on'; saveBotState();
        return say(`⏱ Hourly scheduler ${sub === 'on' ? 'enabled' : 'disabled'} (runs at :01 IST each hour${sub === 'on' ? ' while the bot is running' : ''}).`);
      }
      const next = new Date(); const p = istParts();
      return say(`⏱ Hourly scheduler: ${effectiveScheduler() ? 'ON' : 'OFF'}\nLast scheduled hour: ${botState.lastScheduledHour || '(none)'}\nRuns at minute 1 of every IST hour while this bot process is alive.\nUse /scheduler on|off to change.`);
    }
    case 'remove': {
      const name = args[0];
      if (!name) return say('Usage: /remove <name>');
      if (!findAccount(name)) return say(`Account “${name}” not found.`);
      removeAccount(name);
      const fstate = loadFarmState(); if (fstate[name]) { delete fstate[name]; saveFarmState(fstate); }
      return say(`🗑 Removed account “${name}”.`);
    }
    default: {
      // allow login shortcut: /login name mobile handled above; for unknown commands reply help
      if (isCmd) return say(`Unknown command /${cmd}. Send /help.`);
      return say('Send /help to see available commands.');
    }
  }
}

// ---------- hourly scheduler ----------
let schedulerBusy = false;
async function checkScheduler() {
  if (schedulerBusy) return;
  const cfg = getConfig();
  const campaignEndMs = Date.parse(cfg.campaignEnd || '');
  if (Number.isFinite(campaignEndMs) && Date.now() > campaignEndMs) return;
  if (!effectiveScheduler()) return;
  const p = istParts();
  if (p.mi !== 1) return;
  const hk = hourKeyIST();
  if (botState.lastScheduledHour === hk) return;
  botState.lastScheduledHour = hk; saveBotState();
  if (lockIsActive()) { log('scheduler: farm already running, skipping', hk); return; }
  const accounts = loadAccounts();
  if (!accounts.length) { log('scheduler: no accounts, skipping', hk); return; }
  schedulerBusy = true;
  try {
    spawnFarm(['--drain', '--minutes', '14', '--notify-always']);
    log('scheduler: spawned hourly drain for', accounts.map((a) => a.name).join(','), 'hour', hk);
    await sendMessage(`⏰ Hourly reset — farming started for ${accounts.length} account(s). Summary will follow.`);
  } finally {
    schedulerBusy = false;
  }
}

// ---------- main loop ----------
async function main() {
  const cfg = getConfig();
  if (!tgConfigured()) {
    console.error('Telegram is not configured. Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env (see .env.example) and run: node bot.mjs');
    process.exit(1);
  }
  // sanity check the token
  try {
    const r = await fetch(`${cfg.apiBase}/bot${cfg.token}/getMe`).then((x) => x.json());
    if (!r.ok) { console.error('Telegram getMe failed:', JSON.stringify(r)); process.exit(1); }
    log('bot started as @' + (r.result?.username || '?') + ' for chat', cfg.chatId);
  } catch (e) {
    console.error('Cannot reach Telegram API:', e.message); process.exit(1);
  }
  // Public command menu for everyone; owner gets the full admin menu scoped to their chat.
  try {
    const mc = await setMyCommands(PUBLIC_COMMANDS);
    if (mc?.ok) log('public command menu registered:', PUBLIC_COMMANDS.length, 'commands');
    else log('setMyCommands(public) failed:', JSON.stringify(mc).slice(0, 200));
    const mc2 = await tgCall('setMyCommands', { commands: BOT_COMMANDS, scope: { type: 'chat', chat_id: Number(cfg.chatId) } });
    if (mc2?.ok) log('owner command menu registered:', BOT_COMMANDS.length, 'commands');
    else log('setMyCommands(owner) failed:', JSON.stringify(mc2).slice(0, 200));
  } catch (e) { log('setMyCommands error:', e.message); }
  try {
    await tgCall('setMyDescription', { description: 'Open the Mini App to link your Naturals numbers with WhatsApp OTP and auto-farm Santa Catch — free for everyone, multiple numbers in parallel.' }, { timeoutMs: 10000 });
    await tgCall('setMyShortDescription', { short_description: 'Free multi-account Santa Catch mini app: OTP login & auto-farm.' }, { timeoutMs: 10000 });
  } catch { /* optional */ }
  const accounts = loadAccounts();
  await sendMessage(`✅ Santa Catch bot online.\n${fmtIST()}\nAccounts: ${accounts.map((a) => a.name).join(', ') || '(none)'}\nHourly scheduler: ${effectiveScheduler() ? 'ON' : 'OFF'}\nTap a button or send /help.`, { replyMarkup: MENU_KEYBOARD });

  let offset = Number(botState.offset) || 0;
  setInterval(() => { checkScheduler().catch((e) => log('scheduler error', e.message)); }, 20000);
  checkScheduler().catch((e) => log('scheduler error', e.message));

  while (true) {
    let data = null;
    try {
      data = await getUpdates({ offset, timeoutSec: 50 });
    } catch (e) {
      log('getUpdates network error:', e.message);
      await sleep(3000);
      continue;
    }
    if (!data || !data.ok) {
      log('getUpdates error:', JSON.stringify(data).slice(0, 300));
      await sleep(5000);
      continue;
    }
    const updates = data.result || [];
    if (!updates.length) { await sleep(300); continue; }
    for (const upd of updates) {
      offset = Math.max(offset, Number(upd.update_id) + 1);
      botState.offset = offset; saveBotState();
      try {
        await handleUpdate(upd);
      } catch (e) {
        log('handleUpdate error:', e.stack || e.message);
      }
    }
  }
}

if (process.argv[1]?.endsWith('bot.mjs')) {
  main().catch((e) => { log('FATAL', e.stack || e.message); process.exit(1); });
}
