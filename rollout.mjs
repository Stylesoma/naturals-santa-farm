import { DEFAULT_CONFIG, SantaSim } from './sim.mjs';
import { comboPotential, positionalPotential, reachRange, K, prevX } from './beam.mjs';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export { reachRange, K, prevX };

export function candidates(sim, constrained) {
  const prev = prevX(sim);
  const [lo, hi] = constrained ? reachRange(prev) : [-420, 420];
  const set = new Set();
  const add = (x) => { set.add(clamp(Math.round(x), lo, hi)); };
  add(prev); add(0);
  if (constrained) { add(lo); add(hi); }
  for (const it of sim.items) {
    if (it.y < 400 || it.y > 920) continue;
    add(it.x - 89); add(it.x); add(it.x + 89);
  }
  return [...set];
}

export function evalState(sim, total, { comboW = 1, stackW = 2.5, posW = 1, constrained = true } = {}) {
  const remainingGood = ((total - sim.tick) / sim.tickRate / 0.6) * 0.82;
  return sim.tally.score + comboW * comboPotential(sim.tally.combo, remainingGood)
    + stackW * sim.stacked + posW * positionalPotential(sim, constrained);
}

export function baseChoice(sim, ctx) {
  let bestX = prevX(sim), bestV = -Infinity;
  for (const x of candidates(sim, ctx.constrained)) {
    const c = sim.clone();
    c.step(x);
    const v = evalState(c, ctx.total, ctx);
    if (v > bestV) { bestV = v; bestX = x; }
  }
  return bestX;
}

export function solveRollout(seed, {
  config = DEFAULT_CONFIG, seconds = 30, tickRate = 60,
  constrained = true, horizon = 20,
  comboW = 1, stackW = 2.5, posW = 1, verbose = false,
} = {}) {
  const total = Math.round(seconds * tickRate);
  const sim = new SantaSim({ seed, seconds, tickRate, config });
  const ctx = { constrained, comboW, stackW, posW, total };
  while (!sim.done) {
    const cands = candidates(sim, constrained);
    let bestX = null, bestV = -Infinity;
    for (const x of cands) {
      const c = sim.clone();
      c.step(x);
      const endTick = Math.min(total, c.tick + horizon);
      while (c.tick < endTick) c.step(baseChoice(c, ctx));
      const v = evalState(c, total, ctx);
      if (v > bestV) { bestV = v; bestX = x; }
    }
    sim.step(bestX);
  }
  if (verbose) console.log('rollout', sim.results(), 'moves', sim.moves.length);
  return sim;
}

export function replay(seed, moves, { config = DEFAULT_CONFIG, seconds = 30, tickRate = 60 } = {}) {
  const total = Math.round(seconds * tickRate);
  const sim = new SantaSim({ seed, seconds, tickRate, config });
  const map = new Map(moves.map(([t, x]) => [t, x]));
  let x = 0;
  for (let t = 0; t < total; t++) {
    if (map.has(t)) x = map.get(t);
    sim.step(x);
  }
  return sim;
}

export function checkTrace(moves, total = 1800) {
  let prev = 0, prevTick = -1;
  for (const [t, x] of moves) {
    if (!Number.isInteger(t) || t <= prevTick || t < 0 || t >= total) return { ok: false, why: 'tick', t, x };
    if (!Number.isFinite(x) || Math.abs(x) > 420) return { ok: false, why: 'range', t, x };
    const [lo, hi] = reachRange(prev);
    if (x < lo || x > hi) return { ok: false, why: 'reach', t, x, lo, hi, prev };
    prev = x; prevTick = t;
  }
  return { ok: true };
}

if (process.argv[1]?.endsWith('rollout.mjs')) {
  const seed = Number(process.argv[2] || 186454363);
  for (const constrained of [true, false]) {
    for (const posW of [0.5, 1, 2]) {
      for (const H of [20, 35]) {
        const t0 = performance.now();
        const sim = solveRollout(seed, { constrained, horizon: H, posW });
        const chk = checkTrace(sim.moves);
        console.log(`con=${constrained} posW=${posW} H=${H} score=${sim.tally.score} results=${JSON.stringify(sim.results())} moves=${sim.moves.length} traceValid=${chk.ok} ${chk.ok ? '' : JSON.stringify(chk)} (${Math.round(performance.now() - t0)}ms)`);
      }
    }
  }
}
