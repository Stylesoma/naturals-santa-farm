// Per-Telegram-user storage for the mini app.
// Each Telegram user gets an isolated folder:
//   data/users/<tgId>/profile.json    preferences, pending OTPs, referrals
//   data/users/<tgId>/accounts.json   linked Naturals numbers (cookies etc.)
//   data/users/<tgId>/farm-state.json farmer stats per number
//   data/users/<tgId>/farm.log        farmer log
//   data/users/<tgId>/lock            per-user farm lock
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeAccount } from './accounts.mjs';

export const DIR = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.WEBAPP_DATA_DIR ? path.resolve(process.env.WEBAPP_DATA_DIR) : path.join(DIR, 'data');
export const USERS_DIR = path.join(DATA_DIR, 'users');

export function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}

export function sanitizeTgId(tgId) {
  const s = String(tgId ?? '').trim();
  return /^\d{1,20}$/.test(s) ? s : null;
}

export function userDir(tgId) {
  const id = sanitizeTgId(tgId);
  if (!id) throw new Error('invalid tg id');
  return path.join(USERS_DIR, id);
}

export function userPaths(tgId) {
  const dir = userDir(tgId);
  return {
    dir,
    profile: path.join(dir, 'profile.json'),
    accounts: path.join(dir, 'accounts.json'),
    state: path.join(dir, 'farm-state.json'),
    log: path.join(dir, 'farm.log'),
    lock: path.join(dir, 'lock'),
  };
}

export function listUserIds() {
  try {
    return fs.readdirSync(USERS_DIR).filter((n) => /^\d{1,20}$/.test(n) && fs.statSync(path.join(USERS_DIR, n)).isDirectory());
  } catch {
    return [];
  }
}

function defaultProfile(tgId) {
  return {
    tgId: String(tgId),
    firstName: '',
    lastName: '',
    username: '',
    prefs: { darkMode: false, hourlyAlerts: true, mode: 'normal' },
    pending: {},
    referrals: [],
    referredBy: null,
    lastAutoHour: null,
    createdAt: new Date().toISOString(),
    lastSeenAt: null,
  };
}

export function loadProfile(tgId, tgInfo = null, { touch = false } = {}) {
  const p = userPaths(tgId);
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(p.profile, 'utf8')) || {}; } catch {}
  const base = defaultProfile(tgId);
  const prof = {
    ...base,
    ...raw,
    tgId: String(tgId),
    prefs: { ...base.prefs, ...(raw.prefs || {}) },
    pending: raw.pending && typeof raw.pending === 'object' ? raw.pending : {},
    referrals: Array.isArray(raw.referrals) ? raw.referrals : [],
  };
  if (tgInfo) {
    if (tgInfo.first_name) prof.firstName = String(tgInfo.first_name).slice(0, 64);
    if (tgInfo.last_name) prof.lastName = String(tgInfo.last_name).slice(0, 64);
    if (tgInfo.username) prof.username = String(tgInfo.username).slice(0, 64);
  }
  if (touch) prof.lastSeenAt = new Date().toISOString();
  return prof;
}

export function saveProfile(tgId, profile) {
  const p = userPaths(tgId);
  ensureDir(p.dir);
  const tmp = p.profile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(profile, null, 2));
  fs.renameSync(tmp, p.profile);
  return profile;
}

export function touchProfile(tgId, tgInfo = null) {
  const prof = loadProfile(tgId, tgInfo, { touch: true });
  ensureDir(userPaths(tgId).dir);
  saveProfile(tgId, prof);
  return prof;
}

// ---------- accounts ----------
export function loadUserAccounts(tgId) {
  const p = userPaths(tgId);
  try {
    const data = JSON.parse(fs.readFileSync(p.accounts, 'utf8'));
    const arr = Array.isArray(data) ? data : Array.isArray(data?.accounts) ? data.accounts : [];
    return arr.map(normalizeAccount).filter((a) => a.cookie);
  } catch {
    return [];
  }
}

export function saveUserAccounts(tgId, accounts) {
  const p = userPaths(tgId);
  ensureDir(p.dir);
  const clean = accounts.map((a) => {
    const n = normalizeAccount(a);
    return {
      name: n.name,
      mobile: n.mobile,
      device: n.device,
      token: n.token,
      cookie: n.cookie,
      addedAt: n.addedAt || new Date().toISOString(),
      lastLoginAt: n.lastLoginAt || null,
      source: n.source || 'mini-app-otp',
    };
  });
  const tmp = p.accounts + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2));
  fs.renameSync(tmp, p.accounts);
  return clean;
}

export function upsertUserAccount(tgId, acc) {
  const accounts = loadUserAccounts(tgId);
  const n = normalizeAccount(acc);
  const i = accounts.findIndex((a) => a.name === n.name);
  if (i >= 0) {
    const prev = accounts[i];
    accounts[i] = {
      ...prev,
      ...n,
      addedAt: prev.addedAt || n.addedAt || new Date().toISOString(),
      lastLoginAt: n.lastLoginAt || prev.lastLoginAt || null,
      source: n.source || prev.source || 'mini-app-otp',
    };
  } else {
    accounts.push({ addedAt: new Date().toISOString(), ...n, source: n.source || 'mini-app-otp' });
  }
  return saveUserAccounts(tgId, accounts);
}

export function removeUserAccount(tgId, name) {
  const accounts = loadUserAccounts(tgId);
  const next = accounts.filter((a) => a.name !== name);
  saveUserAccounts(tgId, next);
  return accounts.length !== next.length;
}

// ---------- farm state ----------
export function loadUserState(tgId) {
  const p = userPaths(tgId);
  try {
    const data = JSON.parse(fs.readFileSync(p.state, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

export function saveUserState(tgId, state) {
  const p = userPaths(tgId);
  ensureDir(p.dir);
  const tmp = p.state + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, p.state);
  return state;
}

export function readUserLogTail(tgId, n = 20) {
  const p = userPaths(tgId);
  try {
    const lines = fs.readFileSync(p.log, 'utf8').trimEnd().split(/\r?\n/);
    return lines.slice(-n).join('\n');
  } catch {
    return '';
  }
}

export function ensureUserFiles(tgId) {
  const p = userPaths(tgId);
  ensureDir(p.dir);
  if (!fs.existsSync(p.state)) saveUserState(tgId, {});
  return p;
}
