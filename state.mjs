// Fetch account/page state from the Next.js RSC pages and extract relevant bits.
export const BASE = 'https://rewards.naturalicecreams.in';
export const DEFAULT_COOKIE = '';
export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export async function fetchPage(path, cookie = DEFAULT_COOKIE, extraHeaders = {}) {
  const res = await fetch(BASE + path, {
    headers: { cookie, 'user-agent': UA, accept: 'text/html,application/xhtml+xml', ...extraHeaders },
    redirect: 'manual',
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

// Extract the concatenated RSC flight text from Next.js HTML (self.__next_f.push([1,"..."]))
export function extractFlight(html) {
  const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
  let out = '';
  for (const m of html.matchAll(re)) {
    try { out += JSON.parse(m[1]); } catch { /* ignore malformed */ }
  }
  return out;
}

export function findJsonForKey(flight, key) {
  // find "key":{ or "key":[ and return parsed JSON via brace matching
  const marker = `"${key}":`;
  const idx = flight.indexOf(marker);
  if (idx < 0) return null;
  let start = idx + marker.length;
  while (start < flight.length && /\s/.test(flight[start])) start++;
  const open = flight[start];
  if (open !== '{' && open !== '[') return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < flight.length; i++) {
    const ch = flight[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') { depth--; if (depth === 0) { try { return JSON.parse(flight.slice(start, i + 1)); } catch { return null; } } }
  }
  return null;
}

export async function getPlayState(cookie = DEFAULT_COOKIE) {
  const { status, text } = await fetchPage('/play', cookie);
  const flight = extractFlight(text);
  const sc = findJsonForKey(flight, 'santa_catch');
  const signedIn = /"signedIn":true/.test(flight);
  const failure = findJsonForKey(flight, 'failure');
  return { status, santa_catch: sc, signedIn, failure, flight };
}

export async function getHomeState(cookie = DEFAULT_COOKIE) {
  const { status, text } = await fetchPage('/home', cookie);
  const flight = extractFlight(text);
  const keys = ['santa_catch', 'wallet', 'member', 'profile', 'points', 'rewards', 'summary', 'tier', 'balances', 'offers', 'transactions', 'lucky_draws', 'plays_ready', 'quiz'];
  const out = { status };
  for (const k of keys) {
    const v = findJsonForKey(flight, k);
    if (v !== null) out[k] = v;
  }
  return { ...out, flight };
}

export async function getLeaderboard(period = 'all', cookie = DEFAULT_COOKIE) {
  const { text } = await fetchPage(`/play/leaderboard?period=${period}`, cookie);
  const flight = extractFlight(text);
  // find the JSON with "entries"
  const idx = flight.indexOf('"entries":');
  if (idx < 0) return null;
  const start = flight.lastIndexOf('{', idx);
  // try parse from start
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < flight.length; i++) {
    const ch = flight[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; }
    else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { try { return JSON.parse(flight.slice(start, i + 1)); } catch { return null; } } }
  }
  return null;
}

if (process.argv[1]?.endsWith('state.mjs')) {
  const st = await getPlayState();
  console.log('santa_catch:', JSON.stringify(st.santa_catch, null, 2));
  const home = await getHomeState();
  const { flight, ...rest } = home;
  console.log('HOME KEYS:', Object.keys(rest));
  console.log(JSON.stringify(rest, null, 2).slice(0, 4000));
}
