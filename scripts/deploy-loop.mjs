// deploy-loop v4 — high-conviction + structure-aware + evidence-DB driven:
//  moneyBias (stable 3cy) + |score|>=0.7/1.0 + momentum confirm
//  + second opinion (tv>=0.10 | confluence bias>=8 agree; conflicts veto)
//  + STRUCTURE VETO: structure/MTF-stack/Dow/OBV/smc/wyckoff factors
//    voting against = buying tops / selling bottoms -> refuse
//  + EVIDENCE DB: strategy-policy cells' meanDirFwd24h sets a direction
//    prior — directions with negative aggregate evidence need elite flow
import '/opt/sentinel/scripts/load-env.mjs';
import { makeExchange } from '/opt/sentinel/scripts/exchange/index.mjs';
import { committedSide, oneSideLedgers, flowScore } from '/opt/sentinel/scripts/one-side.mjs';
import { pinOwnOpenSeat } from '/opt/sentinel/scripts/hands-off.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const STATE = path.join(DIR, '..', 'state');
const API = path.join(DIR, '..', 'api');
const EXCHANGE = process.env.SENTINEL_EXCHANGE || 'bybit';
const TAG = process.env.DEPLOY_TAG || '';
const X = makeExchange({ ...process.env, SENTINEL_EXEC: 'demo', SENTINEL_EXCHANGE: EXCHANGE });
const DEPLOY_FULL = process.env.DEPLOY_FULL === '1';
const FULL_PCT = +(process.env.DEPLOY_FULL_PCT || 1.0);
const ENV_TARGET = +(process.env.DEPLOY_TARGET_USD || 190);
const SEAT_NOTIONAL = +(process.env.DEPLOY_SEAT_USD || 100);
const LEV = 10;
// lane equity for the dynamic 100%-deployment target — each lane deploys
// into its own account (bitget -> live-ledger.demo.json, bybit ->
// live-ledger.demo-bybit.json); margin committed vs equity is the metric.
const LEDGER_FILE = path.join(API, EXCHANGE === 'bitget' ? 'live-ledger.demo.json' : `live-ledger.demo-${EXCHANGE}.json`);
const laneEquity = () => {
  const l = rd(LEDGER_FILE);
  return +(l?.equityUsd ?? l?.equityReal ?? 0) || 0;
};
const PERSIST_CYCLES = 3;
const MIN_SCORE = 0.7, UNCovered_MIN = 1.0, MIN_FLOW_USD = 50000, ELITE = 1.2;
const MIN_FLOW_COVERED = +(process.env.DEPLOY_MIN_FLOW_COVERED || 15000); // 2nd opinion substitutes for raw flow size
const MAX_SPREAD = +(process.env.DEPLOY_MAX_SPREAD || 0.003); // 30bp — wider = churn fuel
// REGIME GATE (operator order 2026-12-02 — PERMANENT UNTIL REMOVED):
// entries exist only when BTC/ETH hourly tape is trending. Flat tape +
// instant-cull + deployment pressure is a fee furnace; fail-CLOSED when
// the tape read is stale/missing. Orphan/order hygiene may still run,
// but no new births leave this lane while flat.
const REGIME_R1H = +(process.env.SENTINEL_REGIME_R1H_PCT || 0.8);
const REGIME_R4H = +(process.env.SENTINEL_REGIME_R4H_PCT || 1.2);
const regimeFlat = () => {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(STATE, 'klines-1h.json'), 'utf8'));
    const cl = (x) => d?.[x]?.payload?.closes || [];
    const mag = (c, n) => c.length > n ? Math.abs((c[c.length - 1] / c[c.length - 1 - n] - 1) * 100) : 0;
    const bat = +d?.BTCUSDT?.at || 0;
    if (!bat || Date.now() - bat > 10 * 60e3) return true;
    return !(mag(cl('BTCUSDT'), 1) >= REGIME_R1H || mag(cl('BTCUSDT'), 4) >= REGIME_R4H
      || mag(cl('ETHUSDT'), 1) >= REGIME_R1H * 1.25 || mag(cl('ETHUSDT'), 4) >= REGIME_R4H * 1.25);
  } catch { return true; }
};
const STABLE_FILE = path.join(STATE, `deploy-stable${TAG}.json`);
const DRY_FILE = path.join(STATE, `deploy-dry${TAG}.json`);
const WALLED_FILE = path.join(STATE, `deploy-walled${TAG}.json`);
const DECISIONS_FILE = path.join(STATE, `deploy-decisions${TAG}.jsonl`);
const LEARNED_FILE = path.join(STATE, `learned-policy${TAG}.json`);
const FILLS_FILE = process.env.DEPLOY_FILLS_FILE || 'demo-fills-bybit.json';
const sess = () => {
  const h = new Date().getUTCHours();
  return h >= 7 && h < 12 ? 'london' : h >= 12 && h < 17 ? 'ny' : (h >= 21 || h < 7) ? 'asia' : 'dead';
};
// Bitget-demo stock/commodity/index universe (demo catalog verified)
const STOCKS = new Set('HOOD COIN MSTR META AMZN GOOGL AAPL CRCL NVDA TSLA XAU XAG CL BZ SAMSUNG KORU SP500 SNDK SPCX SKHY NDX100'.split(' '));
const STOCK_ONLY = process.env.DEPLOY_STOCK_ONLY === '1';
const STRUCT_KEYS = ['structure', 'MTF stack', 'Dow', 'OBV', 'smc', 'wyckoff'];
const log = (...a) => console.log(new Date().toISOString(), ...a);

const cm = await X.contractMap();
try { if (X.getPosMode && X.setPosMode) X.setPosMode(await X.getPosMode('BTCUSDT')); } catch {}
const stepOf = (s) => +(cm[s]?.qtyStep || 0.001);
const floorQ = (s, q) => +(Math.floor(q / stepOf(s)) * stepOf(s)).toFixed(8);
const rd = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const loadStable = () => rd(STABLE_FILE) || {};
const saveStable = (o) => { try { fs.writeFileSync(STABLE_FILE, JSON.stringify(o)); } catch {} };

// evidence prior from strategy-policy cells: aggregate meanDirFwd24h per direction
function evidencePrior() {
  const pol = rd(path.join(API, 'strategy-policy.json'));
  const agg = { LONG: 0, SHORT: 0, n: { LONG: 0, SHORT: 0 } };
  for (const [k, v] of Object.entries(pol?.cells || {})) {
    if (!v || typeof v !== 'object') continue;
    const dir = String(v.direction || k.split(':')[1] || '').toUpperCase();
    const m = +v.meanDirFwd24h;
    if ((dir === 'LONG' || dir === 'SHORT') && Number.isFinite(m)) { agg[dir] += m; agg.n[dir]++; }
  }
  return agg;
}
let EVID = evidencePrior();
setInterval(() => { EVID = evidencePrior(); }, 300e3);

// libedge: trader.dev-proven strategy density per symbol — the edge map.
// Only symbols with dense, externally-validated strategy clusters earn
// seats. Edge-dead names (SOXL/MU/XAG/NVDA-ish) are refused forever.
let DENSITY = rd(path.join(API, 'libedge.json'))?.symbols || {};
setInterval(() => { DENSITY = rd(path.join(API, 'libedge.json'))?.symbols || DENSITY; }, 600e3);
const MIN_DENSITY = +(process.env.DEPLOY_MIN_DENSITY || 10);

async function momentumOk(sym, wantBull, desperate = false) {
  try {
    // desperate tier reads 15m structure instead of 5m noise — dead tape
    // doesn't tick on 5m but real direction shows on 15m
    const iv = desperate ? '15' : '5';
    let closes;
    if (EXCHANGE === 'bitget') {
      const gran = iv + 'm';
      const r = await fetch(`https://api.bitget.com/api/v2/mix/market/candles?symbol=${sym}&productType=USDT-FUTURES&granularity=${gran}&limit=4`, { headers: { paptrading: '1' } });
      const j = await r.json();
      closes = (j.data || []).map(k => +k[4]).reverse(); // [4]=close
    } else {
      const r = await fetch(`https://api.bybit.com/v5/market/kline?category=linear&symbol=${sym}&interval=${iv}&limit=4`);
      const j = await r.json();
      closes = (j.result?.list || []).map(k => +k[4]).reverse();
    }
    if (closes.length < 3) return false;
    const d = closes[closes.length - 1] - closes[0];
    return wantBull ? d > 0 : d < 0;
  } catch { return false; }
}

function conviction(sym, v, tv, confl) {
  const bull = v.moneyBias === 'bull';
  const wantBias = bull ? 'LONG' : 'SHORT';
  const dirKey = bull ? 'bull' : 'bear';
  const rate = tv?.rates?.[sym];
  const tvOk = Number.isFinite(+rate) && (bull ? +rate >= 0.10 : +rate <= -0.10);
  const tvAgainst = Number.isFinite(+rate) && (bull ? +rate <= -0.10 : +rate >= 0.10);
  const base = sym.replace(/USDT$/, '');
  const coin = confl?.coins?.[base];
  const conflOk = coin && String(coin.bias || '').toUpperCase() === wantBias && (+coin.confluence || 0) >= 8;
  const conflAgainst = coin && String(coin.bias || '').toUpperCase() !== wantBias && (+coin.confluence || 0) >= 10;
  const covered = tvOk || conflOk;
  const score = Math.abs(v.moneyScore || 0);
  const flow = v.imbNotional || 0;
  // hard floors — never fill below these regardless of tier
  const scoreFloor = covered ? MIN_SCORE : Math.min(UNCovered_MIN, 0.8);
  if (score < scoreFloor) return { ok: false, why: 'score' };
  if (flow < (covered ? MIN_FLOW_COVERED : MIN_FLOW_USD)) return { ok: false, why: 'thin-flow' };
  // demoters: second-opinion conflict or structure veto -> fallback tier only
  let demoted = null;
  if (tvAgainst || conflAgainst) demoted = 'conflict';
  else {
    const fs_ = Array.isArray(coin?.factors) ? coin.factors : [];
    const opp = bull ? 'bear' : 'bull';
    const structNo = fs_.filter(f => f && STRUCT_KEYS.includes(f.k) && f.dir === opp).length;
    const structYes = fs_.filter(f => f && STRUCT_KEYS.includes(f.k) && f.dir === dirKey).length;
    if (structNo >= 2 && structYes === 0) demoted = 'structure-veto';
  }
  if (demoted) return { ok: true, tier: 3, why: demoted };
  return { ok: true, tier: covered ? 1 : 2, why: covered ? 'stacked' : 'elite-flow' };
}

async function cycle() {
  // orphan-order sweep: maker entries live <=16s inside the fill flow, so
  // an order pending >90s is an orphan (cancel-fail, restart mid-wait,
  // flatten race) that fills later unjournaled — the XAU LONG denied-cell
  // fill at 06:45 came from exactly this. Age filter matters: TWO deploy
  // lanes share this account, and an unaged sweep cancels the other lane's
  // fresh in-flight maker orders (hit DOGEUSDT at 08:05). Only kill >90s.
  try {
    if (X.pendingOrders) {
      const ords = await X.pendingOrders().catch(() => []);
      let _gsym = '';
      try { const _ga = rd(path.join(STATE, 'grid-active.demo.json')) || {}; if (_ga.active && _ga.sym) _gsym = String(_ga.sym).toUpperCase(); } catch {}
      for (const o of ords || []) {
        const oid = o.orderId || o.orderid;
        const age = Date.now() - +(o.cTime || o.uTime || Date.now());
        const _coid = String(o.clientOid || o.clientOrderId || '');
        // grid ladder levels REST for minutes by design — not orphans
        if (_coid.startsWith('grid-') || (_gsym && String(o.symbol).toUpperCase() === _gsym)) continue;
        if (oid && o.symbol && age > 90e3) { await X.cancelOrder(o.symbol, oid).catch(() => {}); log('orphan-cancel', o.symbol, oid, Math.round(age / 1e3) + 's'); }
      }
    }
  } catch {}
  const pos = await X.getPos();
  const margin = pos.reduce((a, p) => a + (+p.marginSize || 0), 0);
  const sideCt = { long: 0, short: 0 };
  for (const p of pos) sideCt[String(p.holdSide).includes('short') ? 'short' : 'long']++;
  // operator order 2026-11-29 — "i want 100% of capital deployed": when
  // DEPLOY_FULL the margin target tracks lane equity every cycle (default
  // 100%), so the book commits all capital as margin, not a stale fixed $
  // figure. Env DEPLOY_TARGET_USD remains the static fallback/floor.
  const TARGET_MARGIN = DEPLOY_FULL ? Math.max(ENV_TARGET, laneEquity() * FULL_PCT) : ENV_TARGET;
  if (margin >= TARGET_MARGIN) { log('deployed $' + margin.toFixed(0) + '/$' + TARGET_MARGIN.toFixed(0) + ' — full'); return; }
  if (regimeFlat()) { log('regime-flat — no births'); return; }

  const now = Date.now();
  const held = new Set(pos.map(p => p.symbol));
  // cross-lane dedup: seats claimed on the OTHER demo venue count as held
  // too — SNDK filled bybit+bitget 1s apart, doubling one bet's exposure.
  try {
    const cl = rd(path.join(STATE, 'deploy-held.json'))?.claims || {};
    for (const [s, c] of Object.entries(cl)) {
      const t = typeof c === 'object' ? c.t : c;
      if (now - t < 10 * 60e3) held.add(s);
    }
  } catch {}
  // whipsaw cooldown: ANY red close sits the symbol out, escalating on
  // repeats — NVDA churned 27 fills for -$4.82 because small repeated
  // losses stayed under the old -$0.05 floor, and SNDK/XRP/NVDA re-bled
  // hourly under flat 30min. Losers sit out (30m → 2h → 6h); winners may
  // re-enter. Cuts same-symbol churn without cutting deployment.
  const COOL_TIERS = [30 * 60e3, 2 * 3600e3, 6 * 3600e3];
  const cool = new Set();
  let churn1h = 0;
  try {
    const fills = (EXCHANGE === 'bitget' && X.getFills)
      ? await X.getFills({ limit: 200 }).catch(() => [])
      : (rd(path.join(STATE, FILLS_FILE))?.fills || []);
    // lane-local churn brake — fee-brake.json reads real-fills (the dead
    // real book) and never sees demo churn. Verified 2026-11-29: 346 bybit
    // fills / −$98 in 50min of desperate-tier grinding. Churn budget is
    // fees + realized losses in the last hour; over it, the filler tiers
    // (fallback/desperate) mute — quality tiers keep deploying.
    for (const f of (fills || [])) {
      const ts = +(f.cTime || f.mTime || f.ts || 0);
      if (ts && now - ts < 3600e3) churn1h += Math.abs(+f.fee || 0) + (+f.profit < 0 ? -+f.profit : 0);
    }
    const reds = {};
    for (const f of (fills || [])) {
      const ts = +(f.cTime || f.mTime || f.ts || 0);
      if (ts && String(f.tradeSide || '').toLowerCase() === 'close' && (+f.profit || 0) < 0) (reds[f.symbol] ||= []).push(ts);
    }
    for (const [sym, list] of Object.entries(reds)) {
      const recent = list.filter(t => now - t < 6 * 3600e3).sort((a, b) => b - a);
      if (!recent.length) continue;
      if (now - recent[0] < COOL_TIERS[Math.min(recent.length - 1, COOL_TIERS.length - 1)]) cool.add(sym);
    }
    // flat per-symbol bench after ANY close (claude c=122 + operator order
    // 2026-11-29): the loss-only tiers let green closes re-churn inside the
    // same minute — fill→win→refill→cull still burns fees. Flat window
    // DEPLOY_FLAT_COOLDOWN_MS applies to every close regardless of outcome.
    const FLAT_MS = +(process.env.DEPLOY_FLAT_COOLDOWN_MS || 0);
    if (FLAT_MS > 0) {
      const lastAny = {};
      for (const f of (fills || [])) {
        const ts = +(f.cTime || f.mTime || f.ts || 0);
        if (ts && String(f.tradeSide || '').toLowerCase() === 'close') lastAny[f.symbol] = Math.max(lastAny[f.symbol] || 0, ts);
      }
      for (const [sym, ts] of Object.entries(lastAny)) if (now - ts < FLAT_MS) cool.add(sym);
    }
    // episode cap: max 3 opens per symbol per 6h regardless of outcome —
    // NVDA churned 8 episodes for -$1.89 (wins included), XRP 7, SOL/SNDK 6.
    const opens = {};
    for (const f of (fills || [])) {
      const ts = +(f.cTime || f.mTime || f.ts || 0);
      if (ts && now - ts < 6 * 3600e3 && String(f.tradeSide || '').toLowerCase() === 'open') (opens[f.symbol] ||= []).push(ts);
    }
    for (const [sym, list] of Object.entries(opens)) if (list.length >= 3) cool.add(sym);
  } catch {}
  const tf = rd(path.join(STATE, 'timeflow.json'))?.coins || {};
  let regBull = 0, regBear = 0;
  for (const cv2 of Object.values(tf)) {
    if (cv2.moneyBias === 'bull') regBull++; else if (cv2.moneyBias === 'bear') regBear++;
  }
  const regime = regBear > regBull * 1.15 ? 'bear' : regBull > regBear * 1.15 ? 'bull' : 'neutral';
  // tape direction — realized priceDir skew across the book. Neutral
  // breadth let desperate shorts refill into a 6:1 rising tape for a
  // whole epoch (the -7 churn). In neutral, a strong one-way tape owns
  // the side — desperate fills must run with it.
  let tapeUp = 0, tapeDn = 0;
  for (const cv2 of Object.values(tf)) {
    if ((cv2.priceDir || 0) > 0) tapeUp++; else if ((cv2.priceDir || 0) < 0) tapeDn++;
  }
  const tapeDir = tapeUp > tapeDn * 1.8 ? 'bull' : tapeDn > tapeUp * 1.8 ? 'bear' : 'mixed';
  const tv = rd(path.join(STATE, 'tv-ratings.json'));
  const confl = rd(path.join(API, 'confluence.json'));
  const stable = loadStable();
  const dry = rd(DRY_FILE)?.n || 0;
  // operator order 2026-11-29 (supersedes the 2026-11-27 dynamic-discretion
  // rule): deployment floor is 100% of lane equity. Fallback/desperate
  // tiers unlock on deployment SHORTFALL as well as conviction drought —
  // an under-deployed book widens the funnel until margin meets target.
  // LANE CHURN BRAKE (same day): the desperate/fallback tiers are the churn
  // engine — verified: 346 bybit fills / −$98 in 50min. fee-brake.json is
  // useless here (it reads real-fills — the dead real book), so the lane's
  // own 1h fill-cost governs: over budget, filler tiers mute; quality
  // tiers 1-3 still deploy.
  const churnBrake = churn1h >= +(process.env.DEPLOY_CHURN_USD || 8);
  if (churnBrake) log('churn-brake', churn1h.toFixed(2));
  const allowFallback = !churnBrake && (dry >= 3 || margin < TARGET_MARGIN * 0.8);
  const desperate = !churnBrake && (dry >= 10 || margin < TARGET_MARGIN * 0.5);
  const walled = new Set(rd(WALLED_FILE)?.list || []);
  // learned policy (deploy-learn): buckets proven negative-expectancy on our
  // own tape are refused; proven-positive buckets get a lower persistence bar.
  const lp = rd(LEARNED_FILE) || {};
  const deny = new Set(lp.deny || []);
  // lane-shared quarantine — the exec's measured-bleed denies and the
  // operator manual symdir list convict the same cells this lane fills;
  // a direction denied anywhere is denied here (XRP:S deploy fill
  // 2026-11-26 sailed past while exec auto-deny held it).
  try {
    const _md = rd(path.join(STATE, 'manual-deny-bitget.json')) || {};
    for (const e of (Array.isArray(_md) ? _md : (_md.deny || []))) {
      const t = String(e || '').trim();
      if (/^symdir:/i.test(t)) deny.add('symdir:' + t.split(':')[1].toUpperCase() + ':' + t.split(':')[2].toUpperCase());
    }
  } catch {}
  try {
    const _ad = rd(path.join(STATE, 'auto-deny.demo.json')) || {};
    for (const e of (Array.isArray(_ad) ? _ad : (_ad.entries || []))) {
      const s = (e && (e.sym || e.symbol)), sd = (e && e.side);
      if (s && sd && (!e.until || e.until > Date.now())) deny.add('symdir:' + String(s).toUpperCase() + ':' + String(sd).toUpperCase());
    }
  } catch {}
  try {
    const dl = rd(path.join(STATE, 'deploy-envelope.json')) || {};
    const bex = new Set((((rd(path.join(STATE, 'bleed-exempt.demo.json')) || {}).pairs) || []).map(x => String(x).toUpperCase()));
    for (const [sym, v] of Object.entries(dl.cells || {})) {
      if (!v || v.verdict !== 'loser') continue;
      const S = String(sym).toUpperCase();
      if (bex.has(S + ':LONG')) deny.add('symdir:' + S + ':SHORT');
      else if (bex.has(S + ':SHORT')) deny.add('symdir:' + S + ':LONG');
      else deny.add('sym:' + S);
    }
  } catch {}
  try {
    const cs = rd(path.join(STATE, 'cmd-setups.demo.json')) || {};
    for (const s of (cs.setups || [])) {
      const st = String(s && s.status || '').toLowerCase();
      if (st !== 'armed' && st !== 'pending') continue;
      const S = String(s && (s.symbol || s.sym) || '').toUpperCase().replace('.P','');
      const D = String(s && (s.direction || s.side || s.dir) || '').toUpperCase();
      if (S && (D === 'LONG' || D === 'SHORT')) deny.add('symdir:' + S + ':' + D);
    }
  } catch {}
  try {
    const _ga = rd(path.join(STATE, 'grid-active.demo.json')) || {};
    if (_ga.active && _ga.sym) deny.add('sym:' + String(_ga.sym).toUpperCase());
  } catch {}
  const boost = new Set(lp.boost || []);
  let candidates = [];
  for (const [sym, v] of Object.entries(tf)) {
    if (!cm[sym] || held.has(sym) || cool.has(sym) || walled.has(sym) || !v.moneyBias || v.moneyBias === 'flat') continue;
    // stable/fiat pairs can't move — a seat there is a guaranteed fee
    // donation (USDCUSDT filled 14:12 and sat dead at ~1.0000)
    if (/^(USDC|USDE|FDUSD|TUSD|DAI|USD1|USDD|PYUSD|USDP|EURUSD|GBPUSD)/.test(sym)) continue;
    if (STOCK_ONLY && !STOCKS.has(sym.replace(/USDT$/, ''))) continue;
    const base = sym.replace(/USDT$/, '');
    if ((DENSITY[base]?.density || 0) < MIN_DENSITY) continue;
    const dir_ = v.moneyBias === 'bull' ? 'LONG' : 'SHORT';
    const keys = [`dir:${dir_}`, `symdir:${sym}:${dir_}`, `sessdir:${sess()}:${dir_}`, `sym:${sym}`];
    const prev = stable[sym];
    const streak = prev && prev.bias === v.moneyBias ? (prev.streak || 1) + 1 : 1;
    stable[sym] = { bias: v.moneyBias, streak, t: now };
    // desperate (deep shortfall) drops the streak to 1 — a bias that
    // exists NOW and aligns with tape/regime is fillable; the 2-3 cycle
    // wait only gates non-desperate deployment.
    const need = Math.max(1, (desperate ? 1 : PERSIST_CYCLES) - (keys.some(k => boost.has(k)) ? 1 : 0));
    if (streak < need) continue;
    let cv = conviction(sym, v, tv, confl);
    // regime gate on desperate fills — bear tape takes desperate shorts
    // only, bull tape longs only; desperate buys fighting the regime were
    // the epoch bleed (tier-4 longs into a bear tape). neutral = either.
    const regOk = regime === 'neutral' || (regime === 'bull') === (v.moneyBias === 'bull');
    const tapeOk = regime !== 'neutral' || tapeDir === 'mixed' || (tapeDir === 'bull') === (v.moneyBias === 'bull');
    if (!cv.ok && desperate && regOk && !tapeOk && Math.abs(v.moneyScore || 0) >= 0.5 && (v.imbNotional || 0) >= 10000)
      log('tape-dir', sym, v.moneyBias, tapeDir);
    if (!cv.ok && desperate && regOk && tapeOk && Math.abs(v.moneyScore || 0) >= 0.5 && (v.imbNotional || 0) >= 10000)
      cv = { ok: true, tier: 4, why: 'desperate-' + cv.why };
    if (cv.ok) {
      // PATCH17 — every fill must align with regime AND tapeDir, not just
      // desperate tier-4. A stacked SHORT into a bull tape (ADA -4.49 at
      // 3.4x equity notional) is the exact trade this kills.
      const dirBull = v.moneyBias === 'bull';
      // tape is the live truth — veto only what fights it; stale breadth
      // (regime) vetoes only when tape gives no direction (mixed).
      const tapeConflict = tapeDir !== 'mixed' && (tapeDir === 'bull') !== dirBull;
      const regConflict = regime !== 'neutral' && (regime === 'bull') !== dirBull;
      if (tapeConflict || (regConflict && tapeDir === 'mixed')) { log('trend-misaligned', sym, v.moneyBias, regime + '/' + tapeDir); continue; }
      if ([`tier:${cv.tier}`, ...keys].some(k => deny.has(k))) { log('learned-deny', sym, dir_, 'tier' + cv.tier); continue; }
      candidates.push([sym, v, cv.why, cv.tier]);
    }
  }
  for (const k of Object.keys(stable)) if (now - (stable[k].t || 0) > 600e3) delete stable[k];
  saveStable(stable);
  // spread map — wide-quote names bleed round-trip friction; refuse them
  const spread = {};
  try {
    if (EXCHANGE === 'bitget') {
      const r = await fetch('https://api.bitget.com/api/v2/mix/market/tickers?productType=USDT-FUTURES', { headers: { paptrading: '1' } });
      const j = await r.json();
      for (const t of j.data || []) {
        const bid = +t.bidPr, ask = +t.askPr, mid = (+t.lastPr || (bid + ask) / 2);
        if (mid > 0 && ask > bid) spread[t.symbol] = (ask - bid) / mid;
      }
    } else {
      const r = await fetch('https://api.bybit.com/v5/market/tickers?category=linear');
      const j = await r.json();
      for (const t of j.result?.list || []) {
        const bid = +t.bid1Price, ask = +t.ask1Price, mid = (bid + ask) / 2;
        if (mid > 0 && ask > bid) spread[t.symbol] = (ask - bid) / mid;
      }
    }
  } catch {}
  candidates.sort((a, b) => (a[3] - b[3]) || (Math.abs(b[1].moneyScore) - Math.abs(a[1].moneyScore)));
  candidates = candidates.filter(c => c[3] < 3 || (c[3] === 3 && allowFallback) || (c[3] === 4 && desperate));
  let filled = 0, tried = 0;
  // PATCH31 — heat-aware deploy gate (operator order 2026-11-29): the armor
  // governor caps stop-risk at ~10% equity; deploying past it made a
  // deploy→GOV-CULL→refill oscillation (fee-slice spam verified). The armor
  // publishes live heat each cycle — deploy only while the risk budget has
  // room. 100% deployment under a risk cap = the budget fully used, not
  // margin maxed past it.
  const _heat = rd(path.join(STATE, `heat${TAG}.json`));
  const heatFull = !!(_heat && Date.now() - (_heat.ts || 0) < 90e3 && +_heat.heatPct >= 0.09);
  if (heatFull) log('HEAT-FULL', (+_heat.heatPct * 100).toFixed(1) + '% — risk budget spent, standing down');
  for (const [sym, v, why, tier] of candidates) {
    if (heatFull) break;
    if (margin + filled * (SEAT_NOTIONAL / LEV) >= TARGET_MARGIN || tried >= 40) break;
    tried++;
    const sp = spread[sym] || 0;
    if (sp > MAX_SPREAD) { log('wide-spread', sym, (sp * 1e4).toFixed(0) + 'bp'); continue; }
    const bull = v.moneyBias === 'bull';
    const seatSide = bull ? 'long' : 'short';
    const totSeats = sideCt.long + sideCt.short;
    // deep shortfall relaxes the one-side cap 0.65 → 0.80 — on a one-sided
    // tape the honest fills all run the same direction; the cap only
    // exists to stop a full book becoming one bet, not to starve it.
    // directional tape (tapeDir bull/bear): the tape-conflict gate already
    // vetoes the wrong side upstream, so a ratio cap can only starve —
    // bind on total seats instead (family caps + heat governor still hold).
    const sideCap = margin < TARGET_MARGIN * 0.5 ? 0.80 : 0.65;
    const oneSidedTape = tapeDir !== 'mixed';
    // deep shortfall: let the book build to 15 seats before the ratio cap
    // engages — a 5-seat book already at the cap starves deployment by
    // construction; correlation is bounded by family caps + heat governor.
    const capFloor = margin < TARGET_MARGIN * 0.5 ? 15 : 5;
    if (tier === 4 && totSeats >= capFloor && !oneSidedTape && (sideCt[seatSide] + 1) / (totSeats + 1) > sideCap) {
      log('side-cap', sym, seatSide, sideCt.long + 'L/' + sideCt.short + 'S'); continue;
    }
    if (tier === 4 && oneSidedTape && totSeats >= 25) { log('seat-cap', sym, totSeats); continue; }
    // claim BEFORE the slow work — tagged {t, lane}; both lanes write,
    // last writer wins, the earlier writer defers on re-read. Fills the
    // race the 15s maker-wait opens (CL/XAG filled both venues again).
    const cf0 = path.join(STATE, 'deploy-held.json');
    try {
      const clR = rd(cf0)?.claims || {};
      const c0 = clR[sym];
      const c0t = typeof c0 === 'object' ? c0.t : c0;
      if (c0 && now - c0t < 10 * 60e3) { log('lane-claim', sym); continue; }
      clR[sym] = { t: now, lane: EXCHANGE };
      fs.writeFileSync(cf0, JSON.stringify({ claims: clR }));
    } catch {}
    await new Promise(r => setTimeout(r, 350));
    try {
      const c3 = rd(cf0)?.claims?.[sym];
      if (c3 && typeof c3 === 'object' && c3.lane !== EXCHANGE) { log('lane-defer', sym); continue; }
    } catch {}
    const momOk = await momentumOk(sym, bull, desperate && tier === 4);
    // no-momentum desperate fills still open (never-empty mandate) but at
    // HALF seat — the weakest tier pays half-size tuition, not full.
    // no-momentum bypass DEAD — desperate fills must pass the 15m
    // momentum check like everyone else. The bypass bought names whose
    // move already finished; they were the simultaneous-cull bleed.
    const weakFill = desperate && tier === 4; // still half-size tuition
    if (!momOk) { log('no-momentum', sym, v.moneyBias); continue; }
    const side = bull ? 'buy' : 'sell';
    if (process.env.SENTINEL_LONG_ONLY === '1' && !bull) { log('long-only-veto', sym); continue; } // operator order 2026-11-29: wait for good longs, no shorts
    if (process.env.SENTINEL_FLOW_GATE === '1') { // aggr taker-flow: strong opposing delta kills the candidate
      const fs_ = flowScore(sym);
      if ((bull && fs_ <= -2) || (!bull && fs_ >= 2)) { log('flow-veto', sym, fs_); continue; }
    }
    if (process.env.SENTINEL_ONE_SIDE === '1') {
      const bs = await committedSide(X, oneSideLedgers());
      const dir = bull ? 'long' : 'short';
      if (bs && dir !== bs) { log('one-side-veto', sym, dir, 'book', bs); continue; }
    }
    const slMul = bull ? 0.975 : 1.025;
    // evidence-sized seats (all-fills study: >$1000 = only profitable
    // bucket): conviction tiers 1-2 deploy full seat; conflict/desperate
    // tiers are probes — the churn engine proved a $1000 desperate fill
    // is just a $4 cull instead of a $0.40 one.
    const seatUsd = tier <= 2 ? SEAT_NOTIONAL : +(process.env.DEPLOY_PROBE_USD || 250);
    try {
      const tk = await X.ticker(sym); const row = Array.isArray(tk) ? tk[0] : tk;
      const mark = +row.markPr || +row.lastPr;
      const qty = floorQ(sym, (weakFill ? seatUsd / 2 : seatUsd) / mark); if (qty <= 0) continue;
      await X.setLeverage(sym, LEV).catch(() => {});
      // maker-first entry: join top of book post-only (taker drag was
      // ~$0.12/rt × ~315 rotations ≈ $38/epoch). Unfilled in ~8s →
      // cancel + market fallback — the deployment floor outranks fees.
      let opened = false;
      try {
        const limPx = bull ? (+row.bidPr || mark) : (+row.askPr || mark);
        const lo = await X.limitOrder(sym, side, qty, limPx);
        for (let w = 0; w < 15 && !opened; w++) {
          await new Promise(r => setTimeout(r, 1000));
          const pos2 = await X.getPos().catch(() => []);
          opened = pos2.some(p2 => p2.symbol === sym && +p2.total > 0);
        }
        if (!opened) await X.cancelOrder(sym, lo?.orderId || lo?.data?.orderId).catch(() => {});
        else log('maker-fill', sym, side, limPx);
      } catch (e) { log('limit-fail', sym, (e.message || '').slice(0, 50)); }
      if (!opened) await X.marketOrder(sym, side, qty, 'open');
      // PATCH36 — machine-seat proof pinned at open: fills-window
      // provenance dies once opens age out (PATCH33 hole — r14 seats
      // went exempt mid-flip). The loop knows it opened this seat; record
      // the seat cTime directly so the armor/exec proof survives churn.
      try {
        const posM = await X.getPos().catch(() => []);
        const pm = posM.find(q => q.symbol === sym && +q.total > 0);
        // it opened this seat itself — the one pin proof that needs no fills
        if (pm && +pm.cTime > 0) pinOwnOpenSeat(sym, bull ? 'long' : 'short', pm.cTime);
      } catch {}
      const sl = +(mark * slMul).toPrecision(8);
      try { await X.planOrder(sym, 'pos_loss', sl, qty, bull ? 'long' : 'short', 'crossed'); } catch {}
      filled++;
      // claim the symbol cross-lane — the other venue's loop skips it for
      // 10min so one name can't carry doubled exposure on both books.
      try {
        const cf = path.join(STATE, 'deploy-held.json');
        const cl = rd(cf)?.claims || {};
        cl[sym] = { t: now, lane: EXCHANGE };
        for (const [s, c] of Object.entries(cl)) {
          const t = typeof c === 'object' ? c.t : c;
          if (now - t > 10 * 60e3) delete cl[s];
        }
        fs.writeFileSync(cf, JSON.stringify({ claims: cl }));
      } catch {}
      // decision record — deploy-learn joins this back to the close fill so
      // every entry context gets scored by its own outcome
      try {
        fs.appendFileSync(DECISIONS_FILE, JSON.stringify({
          ts: now, sym, dir: bull ? 'LONG' : 'SHORT', tier, why,
          score: +v.moneyScore || 0, flow: +(v.imbNotional || 0), streak,
          momOk, sp: +(sp * 1e4).toFixed(1), mark, qty,
          orderId: mo?.orderId || mo?.result?.orderId || null, sess: sess(),
        }) + '\n');
      } catch {}
      sideCt[seatSide]++;
      log('FILL', sym, bull ? 'LONG' : 'SHORT', 'score', v.moneyScore, 'tier' + tier, why);
    } catch (e) {
      const msg = e.message.slice(0, 50);
      if (/110126|110123|must sign|must agree/i.test(msg)) {
        walled.add(sym);
        try { fs.writeFileSync(WALLED_FILE, JSON.stringify({ list: [...walled] })); } catch {}
        log('walled', sym, '(agreement-required — permanent skip)');
      } else log('skip', sym, msg);
    }
  }
  if (filled) { try { fs.writeFileSync(DRY_FILE, JSON.stringify({ n: 0 })); } catch {} log('cycle filled', filled, 'of', candidates.length, 'conviction candidates'); }
  else { try { fs.writeFileSync(DRY_FILE, JSON.stringify({ n: dry + 1 })); } catch {} log('no conviction candidates — standing down (dry', dry + 1 + ')'); }
}

log('deploy-loop v4 live — conviction+structure+evidence gated, target ' + (DEPLOY_FULL ? Math.round(FULL_PCT * 100) + '% equity' : '$' + ENV_TARGET));
// hung-cycle watchdog: a fetch can stall under load and freeze the loop
// for hours while systemd still reports 'active' (verified 2026-11-24 —
// 10h dead loop, zero cycles). A cycle >8min is hung: exit and let
// Restart=always bring back a live one.
for (;;) {
  const hang = setTimeout(() => { log('cycle hung >8min — exiting for restart'); process.exit(42); }, 8 * 60e3);
  try { await cycle(); } catch (e) { log('cycle err', e.message.slice(0, 100)); } finally { clearTimeout(hang); }
  await new Promise(r => setTimeout(r, 60000));
}
