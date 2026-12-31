// Simple cross-process file lock so only one farm run executes at a time
// (hourly automation, Telegram bot scheduler and manual /farm all compete).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
// LOCK_FILE can be overridden per process (mini-app server gives each Telegram user their own lock).
export const LOCK_FILE = process.env.LOCK_FILE || path.join(DIR, 'farm.lock');
const STALE_MS = 25 * 60 * 1000;

export function readLock() {
  try { return JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')); } catch { return null; }
}

export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

export function lockIsActive() {
  const cur = readLock();
  if (!cur) return null;
  const age = cur.startedAt ? Date.now() - Date.parse(cur.startedAt) : Infinity;
  if (pidAlive(cur.pid) && age < STALE_MS) return cur;
  return null;
}

export function acquireLock(mode = '') {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), mode }));
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (lockIsActive()) return false;
      // stale lock from a dead process or an abandoned run — remove and retry
      try { fs.unlinkSync(LOCK_FILE); } catch {}
    }
  }
  return false;
}

export function releaseLock() {
  try {
    const cur = readLock();
    if (cur && cur.pid === process.pid) fs.unlinkSync(LOCK_FILE);
  } catch {}
}

export function killLockHolder() {
  const cur = lockIsActive();
  if (!cur) return null;
  try { process.kill(cur.pid); } catch {}
  try { fs.unlinkSync(LOCK_FILE); } catch {}
  return cur;
}
