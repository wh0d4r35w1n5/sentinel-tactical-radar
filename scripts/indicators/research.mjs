#!/usr/bin/env node
/**
 * Research harness for the two overlay signals.
 *
 * Reads the operator's stored ETHUSDT / BTCUSDT candles (state/klines-*.json),
 * optionally supplements them with public venue history, runs both signals, and
 * reports hit rate, average move after the signal, and net result after the
 * 0.17% round-trip fee. Net is in A$ on a fixed A$1,000 notional per signal, so
 * no USD figure leaks into the verdict.
 *
 * It never places, cancels or modifies an order. Fetch (optional) is public
 * market data only.
 *
 * Usage:
 *   node scripts/indicators/research.mjs [--root /opt/sentinel] [--fetch] [--json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { volumeWeightedBands } from './vwb.mjs';
import { ictMarketStructure } from './ict-ms.mjs';

const FEE_PCT = 0.17;             // round trip, same model as edge attribution
const NOTIONAL_AUD = 1000;        // per signal
const HORIZON = 12;               // bars after an ICT break
const MIN_N = 30;
const args = process.argv.slice(2);
const ROOT = (() => { const i = args.indexOf('--root'); return i >= 0 ? args[i + 1] : (process.env.SENTINEL_ROOT || '/opt/sentinel'); })();
const DO_FETCH = args.includes('--fetch');
const AS_JSON = args.includes('--json');

function readJson(rel) {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')); } catch { return null; }
}
function normRows(rows) {
  if (!Array.isArray(rows)) return [];
  const map = new Map();
  for (const r of rows) {
    if (!r || !(+r.t > 0)) continue;
    map.set(+r.t, { t: +r.t, o: +r.o, h: +r.h, l: +r.l, c: +r.c, v: +(r.qv ?? r.v ?? 0) });
  }
  return [...map.values()].sort((a, b) => a.t - b.t);
}
function seriesFrom(file, sym) {
  const d = readJson('state/' + file);
  const v = d?.[sym];
  if (!v) return [];
  if (Array.isArray(v.rows)) return normRows(v.rows);
  if (Array.isArray(v.payload?.candles)) return normRows(v.payload.candles);
  return [];
}
function label(tf, rows, source) {
  const a = new Date(rows[0].t).toISOString().slice(0, 10);
  const b = new Date(rows[rows.length - 1].t).toISOString().slice(0, 10);
  return `${tf} ${source} (${rows.length} bars, ${a}→${b})`;
}

// Public Bitget history, newest first, paginated. Market data only.
async function fetchPublic(sym, gran, pages = 3) {
  const out = new Map();
  let end = null;
  for (let p = 0; p < pages; p++) {
    let u = `https://api.bitget.com/api/v2/mix/market/candles?symbol=${sym}&productType=USDT-FUTURES&granularity=${gran}&limit=1000`;
    if (end != null) u += `&endTime=${end}`;
    const r = await fetch(u, { signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    const data = j?.data || [];
    if (!data.length) break;
    for (const a of data) out.set(+a[0], { t: +a[0], o: +a[1], h: +a[2], l: +a[3], c: +a[4], v: +(a[6] ?? a[5] ?? 0) });
    const times = data.map((a) => +a[0]);
    const min = Math.min(...times);
    if (min === end) break;
    end = min - 1;
    if (data.length < 1000) break;
  }
  return [...out.values()].sort((x, y) => x.t - y.t);
}

function stats(trades) {
  const n = trades.length;
  if (!n) return { n: 0, hit: 0, hitPct: null, avgGrossPct: null, avgNetPct: null, netAud: 0, perTradeAud: null, profitFactor: null, avgWinPct: null, avgLossPct: null };
  const wins = trades.filter((t) => t.netPct > 0);
  const losses = trades.filter((t) => t.netPct <= 0);
  const sum = (a) => a.reduce((s, x) => s + x, 0);
  const gw = sum(wins.map((t) => t.netPct));
  const gl = sum(losses.map((t) => t.netPct));
  const netPct = sum(trades.map((t) => t.netPct));
  return {
    n,
    hit: wins.length,
    hitPct: +(100 * wins.length / n).toFixed(1),
    avgGrossPct: +(sum(trades.map((t) => t.grossPct)) / n).toFixed(3),
    avgNetPct: +(netPct / n).toFixed(3),
    netAud: +(netPct / 100 * NOTIONAL_AUD).toFixed(2),
    perTradeAud: +(netPct / n / 100 * NOTIONAL_AUD).toFixed(2),
    profitFactor: gl ? +(gw / Math.abs(gl)).toFixed(2) : null,
    avgWinPct: wins.length ? +(gw / wins.length).toFixed(3) : null,
    avgLossPct: losses.length ? +(gl / losses.length).toFixed(3) : null,
  };
}

function vwbTrades(rows, sym, tf, opts, kind) {
  const v = volumeWeightedBands(rows, opts);
  const flips = [];
  for (let i = 0; i < v.length; i++) if (v[i].flip && v[i].trend) flips.push(i);
  const out = [];
  for (let k = 0; k + 1 < flips.length; k++) {
    const i = flips[k], j = flips[k + 1];
    const dir = v[i].trend;
    const entry = rows[i].c, exit = rows[j].c;
    const grossPct = dir * (exit / entry - 1) * 100;
    out.push({ sym, tf, kind, dir: dir > 0 ? 'LONG' : 'SHORT', entryT: rows[i].t, exitT: rows[j].t, grossPct, netPct: grossPct - FEE_PCT });
  }
  return out;
}
function ictTrades(rows, sym, tf) {
  const { events } = ictMarketStructure(rows, { lookback: 5 });
  const out = [];
  for (const e of events) {
    const j = e.i + HORIZON;
    if (j >= rows.length) continue;
    const dir = e.dir === 'up' ? 1 : -1;
    const entry = rows[e.i].c, exit = rows[j].c;
    const grossPct = dir * (exit / entry - 1) * 100;
    out.push({ sym, tf, kind: e.type, dir: dir > 0 ? 'LONG' : 'SHORT', entryT: rows[e.i].t, exitT: rows[j].t, grossPct, netPct: grossPct - FEE_PCT });
  }
  return out;
}
function verdict(s) {
  if (s.n < MIN_N) return `INSUFFICIENT SAMPLE (n=${s.n} < ${MIN_N})`;
  if (s.netAud <= 0) return 'NO EDGE AFTER 0.17% ROUND-TRIP FEE';
  const perTrade = s.netAud / s.n;
  // A positive number is not an edge. A$0.50 per A$1,000 ticket is the floor
  // before this even deserves an out-of-sample run.
  if (perTrade < 0.5) return `NO ECONOMIC EDGE (A$${perTrade.toFixed(2)}/trade < A$0.50)`;
  return 'positive after fee — needs out-of-sample confirmation';
}
function table(title, group, note, pooled) {
  const keys = ['VWB 14×', 'VWB 1×', 'BOS', 'CHoCH'];
  const rows = [];
  for (const k of keys) {
    const s = stats(group.filter((t) => t.kind === k));
    if (s.n) rows.push([k, s]);
  }
  const allIct = stats(group.filter((t) => t.kind === 'BOS' || t.kind === 'CHoCH'));
  if (allIct.n) rows.push(['ICT all', allIct]);
  if (!rows.length) return;
  console.log(`\n${title}`);
  if (note) console.log(note);
  console.log('signal        n    hit%   gross%   net%    net A$/A$1k   A$/trade   verdict');
  for (const [name, s] of rows) {
    const call = pooled && s.netAud > 0 ? 'POSITIVE NOMINAL — pooled/overlapping, not evidence' : verdict(s);
    console.log(
      `${name.padEnd(12)} ${String(s.n).padStart(4)}  ${String(s.hitPct).padStart(5)}  ${String(s.avgGrossPct).padStart(6)}  ${String(s.avgNetPct).padStart(6)}  ${String(s.netAud).padStart(12)}  ${String(s.perTradeAud).padStart(8)}   ${call}`
    );
  }
}

const stored = [];
for (const sym of ['ETHUSDT', 'BTCUSDT']) {
  for (const [file, tf] of [['klines-15m.json', '15m'], ['klines-4H.json', '4H'], ['klines-1D.json', '1D']]) {
    const rows = seriesFrom(file, sym);
    if (rows.length >= 40) stored.push({ sym, tf, source: 'stored', rows });
  }
  const h1 = seriesFrom('klines-1h.json', sym);
  if (h1.length >= 40) stored.push({ sym, tf: '1H', source: 'stored', rows: h1 });
}

const allTrades = [];
console.log(`ROOT ${ROOT} · fee ${FEE_PCT}% round trip · A$${NOTIONAL_AUD} fixed notional per signal · ICT horizon ${HORIZON} bars`);
console.log('\nSERIES USED');
for (const s of stored) {
  console.log(` ${s.sym} ${label(s.tf, s.rows, 'stored')}`);
  allTrades.push(
    ...vwbTrades(s.rows, s.sym, s.tf, undefined, 'VWB 14×'),
    ...vwbTrades(s.rows, s.sym, s.tf, { mult: 1, trendMult: 1 }, 'VWB 1×'),
    ...ictTrades(s.rows, s.sym, s.tf)
  );
}
if (!stored.length) console.log(' (none — no stored series with enough candles)');

table('STORED HISTORY — REQUESTED 14× PLUS 1× COMPARISON', allTrades,
  'pooled timeframes overlap the same price path; counts are not independent. Treat as a sanity check, not evidence.', true);

let fetched = [];
if (DO_FETCH) {
  for (const gran of ['5m', '15m']) {
    console.log(`\nFetching public ${gran} supplement (market data only)…`);
    for (const sym of ['ETHUSDT', 'BTCUSDT']) {
      try {
        const rows = await fetchPublic(sym, gran, 3);
        if (rows.length >= 40) {
          fetched.push({ sym, tf: gran, rows });
          console.log(` ${sym} ${label(gran, rows, 'public fetch')}`);
        }
      } catch (e) {
        console.log(` ${sym} fetch failed: ${e.message}`);
      }
    }
    const ft = [];
    for (const s of fetched.filter((f) => f.tf === gran)) {
      ft.push(
        ...vwbTrades(s.rows, s.sym, s.tf, undefined, 'VWB 14×'),
        ...vwbTrades(s.rows, s.sym, s.tf, { mult: 1, trendMult: 1 }, 'VWB 1×'),
        ...ictTrades(s.rows, s.sym, s.tf)
      );
    }
    table(`PUBLIC ${gran} SUPPLEMENT — LABELLED, NOT STORED`, ft,
      'two symbols; overlapping windows are not independent, but this is the cleanest sample here.', false);
  }
  if (fetched.length) {
    const ft = [];
    for (const s of fetched) {
      ft.push(
        ...vwbTrades(s.rows, s.sym, s.tf, undefined, 'VWB 14×'),
        ...vwbTrades(s.rows, s.sym, s.tf, { mult: 1, trendMult: 1 }, 'VWB 1×'),
        ...ictTrades(s.rows, s.sym, s.tf)
      );
    }
    table('ALL DATA (stored + supplement)', [...allTrades, ...ft],
      'pooled across timeframes and symbols; overlapping windows are not independent.', true);
  }
}

if (AS_JSON) {
  console.log('\n' + JSON.stringify({
    root: ROOT, feePct: FEE_PCT, notionalAud: NOTIONAL_AUD, horizon: HORIZON,
    stored: stored.map((s) => ({ sym: s.sym, tf: s.tf, n: s.rows.length })),
    fetched: fetched.map((s) => ({ sym: s.sym, tf: s.tf, n: s.rows.length })),
    signals: Object.fromEntries(['VWB 14×', 'VWB 1×', 'BOS', 'CHoCH'].map((k) => [k, stats([...allTrades, ...fetched.flatMap((s) => [...vwbTrades(s.rows, s.sym, s.tf, undefined, 'VWB 14×'), ...vwbTrades(s.rows, s.sym, s.tf, { mult: 1, trendMult: 1 }, 'VWB 1×'), ...ictTrades(s.rows, s.sym, s.tf)])].filter((t) => t.kind === k))])),
  }, null, 2));
}
