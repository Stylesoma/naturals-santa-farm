// OTP login handling for Naturals Rewards (WhatsApp OTP via server actions).
//
// Captured client behaviour (chunks/3emo2c--rv6b1.js, login page):
//   sendOtp(mobile)                         -> POST /login, Next-Action: ACTION.sendOtp
//   verifyOtp(mobile, otp, agreed, device)  -> POST /login, Next-Action: ACTION.verifyOtp
//     * agreed is the terms checkbox (true), device is the loyalty_device id (localStorage/cookie)
//     * on success the server sets the auth cookie(s) (Set-Cookie: loyalty_token=...)
import crypto from 'node:crypto';
import { ACTION, callAction, parseFirstJson } from './action.mjs';
import { getPlayState, getHomeState } from './state.mjs';
import { buildCookieString, parseCookieString } from './accounts.mjs';

export function normalizeMobile(input) {
  let d = String(input || '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return d;
}

export function isValidMobile(input) {
  return /^[6-9]\d{9}$/.test(normalizeMobile(input));
}

export function newDeviceId() {
  return crypto.randomUUID();
}

export function extractCookiesFromSetCookie(setCookies = []) {
  const out = {};
  for (const sc of setCookies) {
    const first = String(sc).split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) out[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
  }
  return out;
}

// Look for a token-like string anywhere in the action's JSON data (fallback if the
// server returns the token in the body instead of / in addition to Set-Cookie).
function findTokenInData(data) {
  if (!data || typeof data !== 'object') return null;
  for (const k of ['loyalty_token', 'token', 'access_token', 'auth_token', 'session']) {
    if (typeof data[k] === 'string' && data[k].length > 20) return data[k];
  }
  for (const v of Object.values(data)) {
    if (typeof v === 'string' && /^eyJ[A-Za-z0-9_%.-]{15,}$/.test(v)) return v;
  }
  return null;
}

// Step 1: ask the server to send the 4-digit OTP on WhatsApp.
export async function requestOtp(mobile, device = newDeviceId()) {
  const m = normalizeMobile(mobile);
  if (!isValidMobile(m)) return { ok: false, stage: 'validate', error: { code: 'bad_mobile', message: 'Enter a valid 10-digit Indian mobile number.' } };
  const cookie = `loyalty_device=${device}`;
  const r = await callAction(ACTION.sendOtp, [m], { path: '/login', cookie });
  const obj = parseFirstJson(r.text);
  if (!obj) return { ok: false, stage: 'response', status: r.status, raw: r.text.slice(0, 500), device };
  if (!obj.ok) return { ok: false, stage: 'sendOtp', status: r.status, error: obj, device };
  return { ok: true, device, mobile: m, data: obj.data, raw: obj };
}

// Step 2: verify the OTP; harvest cookies and validate the resulting session.
export async function verifyOtpLogin({ mobile, otp, device }) {
  const m = normalizeMobile(mobile);
  const code = String(otp || '').trim();
  if (!isValidMobile(m)) return { ok: false, stage: 'validate', error: { code: 'bad_mobile', message: 'Invalid mobile number.' } };
  if (!/^\d{4,8}$/.test(code)) return { ok: false, stage: 'validate', error: { code: 'bad_otp', message: 'OTP must be a 4-digit code.' } };
  const dev = device || newDeviceId();
  const cookie = `loyalty_device=${dev}`;
  // Args observed in client: (mobile, otp, agreedToTerms=true, deviceId)
  const r = await callAction(ACTION.verifyOtp, [m, code, true, dev], { path: '/login', cookie });
  const obj = parseFirstJson(r.text);
  if (!obj) return { ok: false, stage: 'response', status: r.status, raw: r.text.slice(0, 500) };
  if (!obj.ok) return { ok: false, stage: 'verifyOtp', status: r.status, error: obj, setCookies: r.setCookies };

  const sc = extractCookiesFromSetCookie(r.setCookies || []);
  const data = obj.data && typeof obj.data === 'object' ? obj.data : {};
  // The server may also return cookie pairs in the JSON body (cookies: [{name, value}]).
  const bodyCookies = {};
  if (Array.isArray(data.cookies)) {
    for (const c of data.cookies) if (c && c.name) bodyCookies[c.name] = c.value;
  }
  const token = sc.loyalty_token || bodyCookies.loyalty_token || data.loyalty_token || findTokenInData(data);
  const deviceOut = sc.loyalty_device || bodyCookies.loyalty_device || dev;
  if (!token) {
    return { ok: false, stage: 'no_token', error: { code: 'no_token', message: 'OTP accepted but no loyalty_token cookie was returned.' }, setCookies: r.setCookies, data, raw: r.text.slice(0, 800) };
  }
  const cookieStr = buildCookieString({ device: deviceOut, token });
  const cm = parseCookieString(cookieStr);
  // Validate the session against the real pages.
  let ps = null, home = null;
  try { ps = await getPlayState(cookieStr); } catch (e) { ps = { error: e.message }; }
  try { home = await getHomeState(cookieStr); } catch { home = null; }
  const signedIn = !!ps?.signedIn || !!ps?.santa_catch;
  return {
    ok: true,
    cookie: cookieStr,
    device: cm.loyalty_device,
    token: cm.loyalty_token,
    data,
    playState: ps,
    home,
    signedIn,
    setCookies: r.setCookies,
  };
}

// Re-check whether an account's stored cookie is still authenticated.
export async function checkAccountAuth(cookie) {
  try {
    const ps = await getPlayState(cookie);
    return { signedIn: ps.signedIn !== false && !!ps.santa_catch, santa_catch: ps.santa_catch, failure: ps.failure || null };
  } catch (e) {
    return { signedIn: false, error: e.message };
  }
}
