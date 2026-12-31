// Account store: accounts.json holds one entry per Naturals Rewards account.
// Backwards compatible with the legacy format [{ name, cookie }].
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DIR = path.dirname(fileURLToPath(import.meta.url));
// ACCOUNTS_FILE can be overridden per process (used by the mini-app server to keep
// each Telegram user's linked numbers in their own file).
export const ACCOUNTS_FILE = process.env.ACCOUNTS_FILE || path.join(DIR, 'accounts.json');

export function parseCookieString(cookie = '') {
  const out = {};
  for (const part of String(cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export function buildCookieString({ device, token }) {
  const parts = [];
  if (device) parts.push(`loyalty_device=${device}`);
  if (token) parts.push(`loyalty_token=${token}`);
  return parts.join('; ');
}

export function normalizeAccount(raw = {}) {
  const cookieMap = parseCookieString(raw.cookie);
  const device = raw.device || cookieMap.loyalty_device || null;
  const token = raw.token || cookieMap.loyalty_token || null;
  const cookie = raw.cookie || buildCookieString({ device, token });
  return {
    ...raw,
    name: String(raw.name || '').trim() || 'account',
    mobile: raw.mobile || null,
    device,
    token,
    cookie,
  };
}

export function loadAccounts() {
  if (!fs.existsSync(ACCOUNTS_FILE)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
    const arr = Array.isArray(data) ? data : Array.isArray(data?.accounts) ? data.accounts : [];
    return arr.map(normalizeAccount).filter((a) => a.cookie);
  } catch {
    return [];
  }
}

export function saveAccounts(accounts) {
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
      source: n.source || 'cookie',
    };
  });
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(clean, null, 2));
  return clean;
}

export function upsertAccount(acc) {
  const accounts = loadAccounts();
  const n = normalizeAccount(acc);
  const i = accounts.findIndex((a) => a.name === n.name);
  if (i >= 0) {
    const prev = accounts[i];
    accounts[i] = {
      ...prev,
      ...n,
      addedAt: prev.addedAt || n.addedAt || new Date().toISOString(),
      lastLoginAt: n.lastLoginAt || prev.lastLoginAt || null,
      source: n.source || prev.source,
    };
  } else {
    accounts.push({ addedAt: new Date().toISOString(), ...n });
  }
  return saveAccounts(accounts);
}

export function removeAccount(name) {
  const accounts = loadAccounts();
  const next = accounts.filter((a) => a.name !== name);
  saveAccounts(next);
  return accounts.length !== next.length;
}

export function findAccount(name) {
  return loadAccounts().find((a) => a.name === name) || null;
}
