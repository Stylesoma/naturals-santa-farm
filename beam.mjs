import { DEFAULT_CONFIG, SantaSim } from './sim.mjs';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
export const K = 1 - Math.exp(-20 / 60);

export function reachRange(prev) {
  return [prev - Math.round((prev + 420) * K), prev + Math.round((420 - prev) * K)];
}

export function prevX(sim) {
  return sim.moves.length ? sim.moves[sim.moves.length - 1][1] : 0;
}

export function isActive(sim) {
  for (const it of sim.items) if (it.y > 400 && it.y < 900) return true;
  return false;
}

export function candsFor(sim, constrained) {
  const prev = prevX(sim);
  const [lo, hi] = constrained ? reachRange(prev) : [-420, 420];
  const set = new Set();
  const add = (x) => {
    x = clamp(Math.round(x), lo, hi);
    set.add(x);
  };
  add(prev); add(0);
  if (constrained) { add(lo); add(hi); }
  for (const it of sim.items) {
    if (it.y < 400 || it.y > 920) continue;
    add(it.x - 89); add(it.x); add(it.x + 89);
  }
  return [...set];
}

export function comboPotential(combo, remainingGood, cfg = DEFAULT_CONFIG) {
  let extra = 0;
  const R = Math.max(0, Math.round(remainingGood));
  for (let k = 1; k <= R; k++) {
    const m = Math.min(1 + Math.floor((combo + k) / cfg.combo_step), cfg.max_multiplier);
    extra += (m - 1) * 1.3;
  }
  return extra;
}

// how far out of reach are upcoming good items if we keep current stack (approximation) given movement constraints
export function positionalPotential(sim, constrained) {
  const prev = prevX(sim);
  const line = 530 + 85 * sim.stacked;
  let pen = 0;
  for (const it of sim.items) {
    if (it.type === 'coal') continue;
    if (it.y <= line) continue;
    const speed = it.vy / sim.tickRate;
    const tc = (it.y - line) / speed; // ticks until crossing current line
    if (tc <= 0 || tc > 80) continue;
    const ticks = Math.ceil(tc);
    let lo = prev, hi = prev;
    if (constrained) {
      for (let i = 0; i < Math.min(ticks, 12); i++) {
        const r = reachRange(lo); lo = r[0];
        const r2 = reachRange(hi); hi = r2[1];
      }
      // after 12 ticks can reach anywhere [-420,420]
    } else { lo = -420; hi = 420; }
    const deficit = it.x < lo ? lo - it.x : it.x > hi ? it.x - hi : 0;
    const w = 0.02 * Math.exp(-tc / 45);
    pen += deficit * w;
  }
  return -pen;
}

export function solveBeam(seed, {
  config = DEFAULT_CONFIG,
  seconds = 30,
  tickRate = 60,
  B = 120,
  constrained = false,
  comboW = 1.0,
  stackW = 2.5,
  posW = 1.0,
  verbose = false,
} = {}) {
  const total = Math.round(seconds * tickRate);
  const remainingGood = (t) => ((total - t) / tickRate / 0.6) * 0.82;
  let beams = [{ sim: new SantaSim({ seed, seconds, tickRate, config }), value: 0 }];
  while (beams[0].sim.tick < total) {
    const active = constrained || beams.some((b) => isActive(b.sim));
    const next = [];
    for (const b of beams) {
      const sim = b.sim;
      let xs;
      if (active) xs = candsFor(sim, constrained);
      else xs = [prevX(sim)];
      for (const x of xs) {
        const c = sim.clone();
        c.step(x);
        const pot = comboPotential(c.tally.combo, remainingGood(c.tick), config);
        const pp = positionalPotential(c, constrained);
        const value = c.tally.score + comboW * pot + stackW * c.stacked + posW * pp;
        next.push({ sim: c, value });
      }
    }
    next.sort((a, b2) => b2.value - a.value);
    beams = next.slice(0, B);
  }
  beams.sort((a, b) => b.sim.tally.score - a.sim.tally.score || b.value - a.value);
  const best = beams[0].sim;
  if (verbose) console.log('beam best', best.results(), 'moves', best.moves.length);
  return best;
}

if (process.argv[1]?.endsWith('beam.mjs')) {
  const seed = Number(process.argv[2] || 186454363);
  for (const constrained of [true, false]) {
    for (const B of [50, 200, 600]) {
      const t0 = performance.now();
      const sim = solveBeam(seed, { B, constrained });
      console.log(`B=${B} constrained=${constrained} score=${sim.tally.score} results=${JSON.stringify(sim.results())} moves=${sim.moves.length} -> ${Math.round(performance.now() - t0)}ms`);
    }
  }
}
