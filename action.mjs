export const BASE = 'https://rewards.naturalicecreams.in';
export const COOKIE = process.env.COOKIE || '';
export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const ACTION = {
  startSanta: '00fedc5343ae67308eccb67274cdb3581025906338',
  playSanta: '40c446939f8f8f7f1b839e861e9d4af703a1af6bb9',
  playGame: '40d0568b1ab7f40fbac8c84b3a3fc54e78b53b1c32',
  submitQuiz: '60612fe096f86be120d6f9bc98a547173909fe0275',
  sendOtp: '4024330a23d0446df658ea4110c0e09576eb457900',
  verifyOtp: '78f62f260d65ebee7fcdcdf6f2dab8df7887f9996f',
};

export async function callAction(actionId, args = [], { path = '/play/game', cookie = COOKIE } = {}) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: {
      'cookie': cookie,
      'user-agent': UA,
      'next-action': actionId,
      'accept': 'text/x-component',
      'content-type': 'text/plain;charset=UTF-8',
      'origin': BASE,
      'referer': BASE + path,
      'next-router-state-tree': encodeURIComponent('%5B%22%22%2C%7B%22children%22%3A%5B%22__PAGE__%22%2C%7B%7D%2Cnull%2Cnull%2Ctrue%5D%7D%2Cnull%2Cnull%2Ctrue%5D'),
    },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return { status: res.status, headers: Object.fromEntries(res.headers), setCookies, text };
}

// Parse the primary JSON payload of a server-action response ("1:{...}" line).
export function parseFirstJson(text) {
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^1:(.*)$/);
    if (m) { try { return JSON.parse(m[1]); } catch { return { raw: m[1] }; } }
  }
  return null;
}

export function parseFlight(text) {
  // RSC flight lines: "0:{...}", "1:...", etc. Return decoded values keyed by id.
  const out = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^([0-9a-f]+):(.*)$/i);
    if (!m) continue;
    let v = m[2];
    try {
      if (v.startsWith('{') || v.startsWith('[') || v.startsWith('"')) out[m[1]] = JSON.parse(v);
      else out[m[1]] = v;
    } catch { out[m[1]] = v; }
  }
  return out;
}

if (process.argv[1] && process.argv[1].endsWith('action.mjs')) {
  const which = process.argv[2] || 'startSanta';
  const args = process.argv[3] ? JSON.parse(process.argv[3]) : [];
  const r = await callAction(ACTION[which], args);
  console.log('STATUS', r.status);
  console.log('HEADERS', JSON.stringify(r.headers, null, 2));
  console.log('BODY', r.text);
}
