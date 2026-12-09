#!/usr/bin/env node
/**
 * Deterministic checks for the two indicator modules. No network, no files.
 * Run: node scripts/indicators/selftest.mjs
 */
import { volumeWeightedBands, VWB_DEFAULTS } from './vwb.mjs';
import { ictMarketStructure } from './ict-ms.mjs';

let ok = 0;
function assert(cond, msg) {
  if (!cond) { console.error('FAIL', msg); process.exit(1); }
  ok++; console.log('ok', msg);
}

function candles(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const base = 100 + 8 * Math.sin(i / 5) + i * 0.05;
    const o = base + Math.sin(i) * 0.3;
    const c = base + Math.cos(i * 0.7) * 0.5;
    out.push({
      t: 1_700_000_000_000 + i * 300_000,
      o, h: Math.max(o, c) + 0.4 + (i % 3) * 0.05,
      l: Math.min(o, c) - 0.4 - (i % 2) * 0.05,
      c, v: 1000 + (i % 11) * 250,
    });
  }
  return out;
}

// A hand-built zigzag: low 100, high 110, higher low 105, higher high 120,
// then a fall through 105. That is an up structure followed by a CHoCH down.
function structureCandles() {
  const pts = [[0, 102], [3, 100], [9, 110], [15, 105], [22, 120], [35, 95], [42, 97]];
  const px = [];
  for (let s = 0; s + 1 < pts.length; s++) {
    const [i0, p0] = pts[s], [i1, p1] = pts[s + 1];
    for (let i = i0; i < i1; i++) px[i] = p0 + (p1 - p0) * (i - i0) / (i1 - i0);
  }
  px[pts[pts.length - 1][0]] = pts[pts.length - 1][1];
  return px.map((p, i) => ({ t: 1_700_000_000_000 + i * 300_000, o: i ? px[i - 1] : p, h: p + 0.3, l: p - 0.3, c: p, v: 10 }));
}
const cs = candles(160);
assert(VWB_DEFAULTS.mult === 14 && VWB_DEFAULTS.trendMult === 5, 'VWB ships the requested 14× band default');
const dv = volumeWeightedBands(cs);
const dvLive = dv.filter((r) => r.upper != null);
assert(dvLive.length > 20 && dvLive.every((r) => r.cloudUpper < r.upper && r.cloudLower > r.lower), '14× bands contain the 2/5 cloud');

// Behavioural flip test on the public script's 1× setting.
const v = volumeWeightedBands(cs, { mult: 1, trendMult: 1 });
assert(v.length === cs.length, 'VWB returns one row per candle');
const firstLive = v.findIndex((r) => r.upper != null);
assert(firstLive > VWB_DEFAULTS.length, 'VWB warms up before the first live row');
assert(v.slice(0, firstLive).every((r) => r.upper == null && r.trend === 0), 'VWB warmup rows are empty and flat');
const live = v.filter((r) => r.upper != null);
assert(live.length === cs.length - firstLive, 'VWB live rows count');
assert(live.every((r) => r.upper > r.lower && r.cloudUpper > r.cloudLower), 'VWB upper > lower and cloud ordered');
assert(live.every((r) => r.trend === -1 || r.trend === 0 || r.trend === 1), 'VWB trend is discrete');
const flips = v.filter((r) => r.flip);
assert(flips.length >= 2, 'VWB flips exist on a cyclical series');
assert(v.every((r, i) => !r.flip || r.trend !== v[i - 1].trend), 'every VWB flip changes the trend');

// Hand-checkable flat series: close 100, high 101, low 99 -> ATR 2.
const flat = Array.from({ length: 60 }, (_, i) => ({ t: 1_700_000_000_000 + i * 300_000, o: 100, h: 101, l: 99, c: 100, v: 10 }));
const fl = volumeWeightedBands(flat).at(-1);
assert(Math.abs(fl.baseline - 100) < 1e-9 && Math.abs(fl.atr - 2) < 1e-9, 'VWB baseline/ATR match hand calculation');
assert(Math.abs(fl.upper - 128) < 1e-9 && Math.abs(fl.lower - 72) < 1e-9, 'VWB bands are baseline ± 14 × ATR');
assert(Math.abs(fl.cloudUpper - 110) < 1e-9 && Math.abs(fl.cloudLower - 96) < 1e-9, 'VWB cloud is +5 / −2 × ATR');
assert(volumeWeightedBands([]).length === 0, 'VWB handles an empty series');

const ict = ictMarketStructure(cs, { lookback: 3 });
assert(ict.swings.length > 0 && ict.events.length > 0, 'ICT finds swings and breaks');
assert(ict.swings.every((s) => s.confirmedAt === s.i + 3), 'every swing is confirmed exactly lookback candles later');
assert(ict.swings.every((s) => s.i + 3 <= cs.length - 1), 'no swing is confirmed with missing future candles');
assert(!ict.swings.some((s) => s.i > cs.length - 1 - 3), 'last lookback candles cannot produce a confirmed swing (no repaint)');
assert(ict.swings.every((s) => ['HH', 'HL', 'LH', 'LL'].includes(s.label)), 'swing labels are HH/HL/LH/LL');
assert(ict.events.every((e) => e.type === 'BOS' || e.type === 'CHoCH'), 'events are BOS or CHoCH');
assert(ict.events.every((e) => e.i >= 0 && e.i < cs.length), 'event indexes are in range');
assert(ict.events.every((e, i) => i === 0 || e.i > ict.events[i - 1].i), 'events are chronological, one per candle at most');
const mi = ictMarketStructure(structureCandles(), { lookback: 2 });
assert(mi.events.some((e) => e.type === 'BOS') && mi.events.some((e) => e.type === 'CHoCH'), 'both BOS and CHoCH occur on the structural zigzag');
assert(mi.events.every((e) => {
  const dir = e.dir === 'up' ? 1 : -1;
  return e.type === 'CHoCH' ? e.trendBefore === -dir : (e.trendBefore === dir || e.trendBefore === 0);
}), 'CHoCH is against the prior trend, BOS is with it');

// Non-repainting proof: for every prefix, the prefix output equals the full
// output restricted to candles that had already closed.
for (let cut = 20; cut < cs.length; cut++) {
  const part = ictMarketStructure(cs.slice(0, cut), { lookback: 3 });
  // A later break may not be known yet; strip it rather than treating it as a
  // rewrite of the swing itself.
  const swings = ict.swings
    .filter((s) => s.confirmedAt < cut)
    .map((s) => ({ ...s, brokenAt: s.brokenAt != null && s.brokenAt < cut ? s.brokenAt : null }));
  const events = ict.events.filter((e) => e.i < cut);
  if (JSON.stringify(part.swings) !== JSON.stringify(swings)) {
    console.error('FAIL prefix swings at cut', cut);
    process.exit(1);
  }
  if (JSON.stringify(part.events) !== JSON.stringify(events)) {
    console.error('FAIL prefix events at cut', cut);
    process.exit(1);
  }
}
ok++; console.log('ok prefix runs never rewrite a confirmed swing or event (no repaint)');
assert(ictMarketStructure([], {}).swings.length === 0, 'ICT handles an empty series');

console.log(`\n${ok} ok — INDICATORS SELFTEST PASS`);
