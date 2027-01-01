// Telegram notifications + config loader (no external dependencies).
// Config resolution order: process.env -> .env file in this folder.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DIR = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.join(DIR, '.env');

export function readDotEnv() {
  const out = {};
  try {
    const txt = fs.readFileSync(ENV_FILE, 'utf8');
    for (const line of txt.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      out[m[1]] = v;
    }
  } catch { /* no .env */ }
  return out;
}

export function getConfig() {
  const env = readDotEnv();
  const pick = (k, def = '') => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : (env[k] ?? def));
  return {
    token: pick('TELEGRAM_BOT_TOKEN', ''),
    chatId: String(pick('TELEGRAM_CHAT_ID', '')),
    apiBase: pick('TELEGRAM_API_BASE', 'https://api.telegram.org').replace(/\/+$/, ''),
    scheduler: pick('TELEGRAM_SCHEDULER', 'on').toLowerCase() !== 'off',
    // Optional hard cutoff (ISO date). Empty/invalid = no fixed cutoff: the game's own `santa_catch.enabled`
    // flag decides (the campaign stayed playable past the advertised 1 Jan 2027 end).
    campaignEnd: pick('CAMPAIGN_END', ''),
  };
}

export function tgConfigured() {
  const c = getConfig();
  return !!(c.token && c.chatId);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export async function tgCall(method, params = {}, { timeoutMs = 65000 } = {}) {
  const { token, apiBase } = getConfig();
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN not configured');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`${apiBase}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal: ac.signal,
    });
    const txt = await res.text();
    try { return JSON.parse(txt); } catch { return { ok: false, description: `HTTP ${res.status}: ${txt.slice(0, 200)}` }; }
  } finally {
    clearTimeout(timer);
  }
}

export function splitMessage(text, limit = 3900) {
  const s = String(text ?? '');
  if (s.length <= limit) return [s];
  const parts = [];
  let rest = s;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = limit;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest) parts.push(rest);
  return parts;
}

export async function sendMessage(text, { chatId, replyMarkup } = {}) {
  const cfg = getConfig();
  const target = chatId || cfg.chatId;
  if (!cfg.token || !target) return { ok: false, skipped: true, description: 'telegram not configured' };
  const parts = splitMessage(text);
  let last = null;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    // Attach the inline keyboard to the last chunk only.
    const markup = i === parts.length - 1 ? replyMarkup : undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const params = { chat_id: target, text: part, disable_web_page_preview: true };
        if (markup) params.reply_markup = markup;
        last = await tgCall('sendMessage', params, { timeoutMs: 15000 });
      } catch (e) {
        last = { ok: false, description: e.message };
      }
      if (last?.ok) break;
      const retryAfter = Number(last?.parameters?.retry_after || 0);
      await sleep(retryAfter > 0 ? retryAfter * 1000 : 1500 * (attempt + 1));
    }
  }
  return last || { ok: false };
}

export function getUpdates({ offset = 0, timeoutSec = 50 } = {}) {
  return tgCall('getUpdates', { offset, timeout: timeoutSec, allowed_updates: ['message', 'callback_query'] }, { timeoutMs: (timeoutSec + 15) * 1000 });
}

export function answerCallbackQuery(callbackQueryId, text = '') {
  const params = { callback_query_id: callbackQueryId };
  if (text) params.text = text;
  return tgCall('answerCallbackQuery', params, { timeoutMs: 10000 });
}

export function setMyCommands(commands) {
  return tgCall('setMyCommands', { commands }, { timeoutMs: 15000 });
}
