// Exact replica of the Santa Catch deterministic simulation (class aC in chunk 083m9g46vyqzk.js)

export const DEFAULT_CONFIG = {
  version: 0,
  points: { scoop: 1, gold: 2, coal: -1.5, serve: 10 },
  combo_step: 4,
  max_multiplier: 5,
  max_stack: 4,
  coal_floors_at_zero: true,
  spawn: { coal_chance: 0.15, coal_from_s: 3, gold_chance: 0.1, gold_from_s: 5, gold_speed_mult: 1.25 },
  rank_thresholds: [20, 45, 80],
};

export function normCfg(e) {
  return {
    ...DEFAULT_CONFIG,
    ...e,
    points: { ...DEFAULT_CONFIG.points, ...e?.points },
    spawn: { ...DEFAULT_CONFIG.spawn, ...e?.spawn },
    rank_thresholds: Array.isArray(e?.rank_thresholds) && e.rank_thresholds.length ? e.rank_thresholds : DEFAULT_CONFIG.rank_thresholds,
  };
}

export function mulberry32(a) {
  return function () {
    a |= 0;
    let e = Math.imul((a = (a + 0x6d2b79f5) | 0) ^ (a >>> 15), 1 | a);
    return (((e = (e + Math.imul(e ^ (e >>> 7), 61 | e)) ^ e) ^ (e >>> 14)) >>> 0) / 4294967296;
  };
}

export function mulberryState(nextState) {
  let a = nextState | 0;
  return function () {
    let e = Math.imul((a = (a + 0x6d2b79f5) | 0) ^ (a >>> 15), 1 | a);
    return (((e = (e + Math.imul(e ^ (e >>> 7), 61 | e)) ^ e) ^ (e >>> 14)) >>> 0) / 4294967296;
  };
}

const round2 = (e) => Math.round(100 * e) / 100;
const clamp = (e, lo, hi) => Math.max(lo, Math.min(hi, e));
const lerp = (a, b, t) => a + (b - a) * t;

export function newTally() {
  return { score: 0, combo: 0, topStreak: 0, serves: 0, catches: 0, scoops: 0, golds: 0, coalHits: 0, misses: 0 };
}

export function multiplier(combo, cfg) {
  return Math.min(1 + Math.floor(combo / cfg.combo_step), cfg.max_multiplier);
}

export class SantaSim {
  constructor({ seed, seconds = 30, tickRate = 60, config = DEFAULT_CONFIG, demo = false }) {
    this.rngState = seed | 0;
    this.dt = 1 / tickRate;
    this.tickRate = tickRate;
    this.total = demo ? Infinity : Math.round(seconds * tickRate);
    this.cfg = config;
    this.demo = demo;
    this.moves = [];
    this.items = [];
    this.tick = 0;
    this.stacked = 0;
    this.tally = newTally();
    this.spawnT = Math.round((demo ? 0.5 : 1.2) * tickRate);
    this.nextId = 0;
  }

  rand() {
    let a = this.rngState;
    let e = Math.imul((a = (a + 0x6d2b79f5) | 0) ^ (a >>> 15), 1 | a);
    this.rngState = a;
    return (((e = (e + Math.imul(e ^ (e >>> 7), 61 | e)) ^ e) ^ (e >>> 14)) >>> 0) / 4294967296;
  }

  clone() {
    const s = Object.create(SantaSim.prototype);
    s.rngState = this.rngState;
    s.dt = this.dt;
    s.tickRate = this.tickRate;
    s.total = this.total;
    s.cfg = this.cfg;
    s.demo = this.demo;
    s.moves = this.moves.map((m) => [m[0], m[1]]);
    s.items = this.items.map((it) => ({ ...it }));
    s.tick = this.tick;
    s.stacked = this.stacked;
    s.tally = { ...this.tally };
    s.spawnT = this.spawnT;
    s.nextId = this.nextId;
    return s;
  }

  get done() {
    return this.tick >= this.total;
  }

  results() {
    const e = this.tally;
    return {
      score: e.score,
      scoops: e.scoops,
      golds: e.golds,
      coal_hits: e.coalHits,
      serves: e.serves,
      top_streak: e.topStreak,
      misses: e.misses,
    };
  }

  step(e) {
    const t = [];
    const i = !this.done;
    const n = i && !this.demo;
    if (i) {
      if (!this.demo && e !== this.moves.at(-1)?.[1]) this.moves.push([this.tick, e]);
      this.spawnDue(e, t);
    }
    for (let k = this.items.length - 1; k >= 0; k--) {
      const r = this.items[k];
      const prevY = r.y;
      r.y -= this.fallen(r.vy, r.age + 1) - this.fallen(r.vy, r.age);
      r.age++;
      const a = 530 + 85 * this.stacked;
      if (prevY > a && r.y <= a && 90 > Math.abs(r.x - e)) {
        this.items.splice(k, 1);
        this.catchItem(r, n, t);
      } else if (r.y < 45) {
        this.items.splice(k, 1);
        if (n && r.type !== 'coal') this.tally = miss(this.tally);
        t.push({ kind: 'miss', item: r });
      }
    }
    if (i) this.tick++;
    return t;
  }

  catchItem(e, t, events) {
    let n = 0;
    if (e.type === 'coal') {
      if (t) {
        this.tally = coalScore(this.tally, this.cfg);
        this.stacked = Math.max(0, this.stacked - 1);
      }
    } else {
      if (t) {
        const r = addCatch(this.tally, e.type, this.cfg);
        this.tally = r.tally;
        n = r.points;
      }
      this.stacked++;
    }
    events.push({ kind: 'catch', item: e, points: n });
    if (this.stacked >= this.cfg.max_stack) {
      this.stacked = 0;
      if (t) this.tally = addServe(this.tally, this.cfg);
      events.push({ kind: 'serve' });
    }
  }

  fallen(vy, age) {
    return Math.floor((vy * age) / this.tickRate);
  }

  spawnDue(e, events) {
    if (--this.spawnT > 0) return;
    const i = this.tick + 1;
    const n = this.demo ? 0.3 : i / this.total;
    const r = this.rand();
    const s = this.rand();
    const a = [0, 1, 2].map(() => [this.rand(), this.rand(), this.rand(), this.rand(), this.rand()]);
    this.spawnT = Math.round(lerp(0.85, 0.36, n) * (0.8 + 0.4 * r) * (this.demo ? 1.5 : 1) * this.tickRate);
    const o = !this.demo && i > 10 * this.tickRate && s < 0.18 ? 3 : 1;
    for (const item of a.slice(0, o)) this.spawn(e, i, item, events);
  }

  spawn(e, t, [i, n, r, s, a], events) {
    const l = this.cfg.spawn;
    const h = this.tickRate;
    let c = 'scoop';
    if (!this.demo && t > l.coal_from_s * h && i < l.coal_chance) c = 'coal';
    else if (!this.demo && t > l.gold_from_s * h && i > 1 - l.gold_chance) c = 'gold';
    const u = this.demo ? 0.27 : t / this.total;
    const d = {
      id: this.nextId++,
      type: c,
      x: n < 0.4 ? Math.max(-430, Math.min(430, e + Math.round(600 * r) - 300)) : Math.round(860 * r) - 430,
      y: 1840,
      vy: Math.round(lerp(540, 900, u) * (0.9 + 0.25 * s) * (c === 'gold' ? l.gold_speed_mult : 1)),
      ph: 6 * a,
      age: 0,
    };
    this.items.push(d);
    events.push({ kind: 'spawn', item: d });
  }
}

export function miss(e) {
  return { ...e, combo: 0, misses: e.misses + 1 };
}
export function coalScore(e, t) {
  let i = round2(e.score + t.points.coal);
  if (t.coal_floors_at_zero && i < 0) i = 0;
  return { ...e, combo: 0, score: i, coalHits: e.coalHits + 1 };
}
export function addCatch(e, type, cfg) {
  const n = e.combo + 1;
  const pts = round2(cfg.points[type] * multiplier(n, cfg));
  return {
    points: pts,
    tally: {
      ...e,
      combo: n,
      topStreak: Math.max(e.topStreak, n),
      score: round2(e.score + pts),
      catches: e.catches + 1,
      scoops: e.scoops + +(type === 'scoop'),
      golds: e.golds + +(type === 'gold'),
    },
  };
}
export function addServe(e, cfg) {
  return { ...e, serves: e.serves + 1, score: round2(e.score + cfg.points.serve) };
}

// ---- helpers ----
export function runPolicy({ seed, seconds, tickRate, config, chooseX, maxTicks }) {
  const sim = new SantaSim({ seed, seconds, tickRate, config });
  // chooseX(sim, tick) -> x
  while (!sim.done) {
    const x = chooseX(sim, sim.tick);
    sim.step(x);
    if (maxTicks && sim.tick >= maxTicks) break;
  }
  return sim;
}

// simple policy: go to nearest falling good item that is closest to the catch line
export function greedyNearest(seed, cfg = DEFAULT_CONFIG, { seconds = 30, tickRate = 60 } = {}) {
  const sim = new SantaSim({ seed, seconds, tickRate, config: cfg });
  while (!sim.done) {
    const line = 530 + 85 * sim.stacked;
    let target = 0;
    let bestD = Infinity;
    for (const it of sim.items) {
      if (it.type === 'coal') continue;
      const d = Math.abs(it.y - line);
      if (d < bestD) { bestD = d; target = it.x; }
    }
    sim.step(clamp(target, -420, 420));
  }
  return sim;
}
