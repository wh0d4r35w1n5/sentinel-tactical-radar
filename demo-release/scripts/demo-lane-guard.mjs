// demo-lane-guard.mjs — entry/exit guard for the two DEMO lanes (Bybit demo, Bitget demo).
// Extends the two verified live-path patches to the demo order placers:
//   * auto-rearm per-symbol loss backoff (scripts/auto-rearm.mjs, reused AS-IS) with
//     state keyed PER VENUE: state/auto-rearm.demo-bybit.json | state/auto-rearm.demo.json
//     (the same files bitget-exec's demo lanes use via LANE_SFX, so the exec and the
//     deploy-loop of one venue share one loss record under auto-rearm's O_EXCL lock).
//   * Bulkowski v3 matrix gate (scripts/pattern-tag-v3.mjs = verified v3 + state/bulkowski-matrix.json,
//     shared): an entry needs classifyPattern(...).gate === 'allow' AND entryDecision().enter.
//     The v3 matrix measured LONG plans only (targets above entry) -> a SHORT entry has no
//     measured cell and is blocked.
//   * seat minimum from the venue's OWN public contract data:
//       bybit  GET https://api.bybit.com/v5/market/instruments-info?category=linear
//       bitget GET https://api.bitget.com/api/v2/mix/market/contracts?productType=USDT-FUTURES  (paptrading:1 = demo catalog)
//   * minimum hold (DEMO_MIN_HOLD_MIN, default 15) for NON-PROTECTIVE exits only.
//     Protective exits (exchange stop / TP plans, BE-past-stop market close, heat cap,
//     liquidation guard, emergency close, operator cmd-close) are never delayed —
//     callers pass kind:'protective' or simply do not consult holdBlocks().
//
// Everything is opt-in: DEMO_GUARD unset/0 => every call returns "not blocked" (pre-patch).
// Entries FAIL CLOSED on state/contract/candle errors (blocked). The hold gate on exits
// fails OPEN (exit allowed) — a state error must never trap a position.
// No private endpoints: only public market data is fetched here, never with keys.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAutoRearm } from './auto-rearm.mjs';
import * as PT from './pattern-tag-v3.mjs'; // Bulkowski v3, byte-identical to the verified patch (live pattern-tag.mjs importers untouched)

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = path.join(HERE, '..', 'state');
const num = (v, d) => (v === undefined || v === null || String(v).trim() === '' || !Number.isFinite(+v) ? d : +v);
const flag = (v, d) => (v === undefined || v === null || String(v).trim() === '' ? d : !/^(0|false|off|no)$/i.test(String(v).trim()));

export function guardKnobs(env = process.env) {
  const on = flag(env.DEMO_GUARD, false);
  return {
    on,
    lossBackoff: on && flag(env.DEMO_GUARD_LOSS_BACKOFF, true),
    bulkowski: on && flag(env.DEMO_BULKOWSKI_GATE, true),
    seatMin: on && flag(env.DEMO_SEAT_MIN_CHECK, true),
    minHoldMs: on ? num(env.DEMO_MIN_HOLD_MIN, 15) * 60e3 : 0,
    // which non-protective kinds the hold binds (subset of NON_PROTECTIVE; protective kinds can never be added)
    holdKinds: new Set(String(env.DEMO_MIN_HOLD_KINDS || 'cull-red,cull-dead,gov-cluster,bank,ath-bank,stall-exit,scalp-timeout,wind-down,rebalance').split(',').map((s) => s.trim()).filter(Boolean)),
    venueDeny: on && flag(env.DEMO_VENUE_DENY, true),
    patternCacheMs: num(env.DEMO_PATTERN_CACHE_SEC, 60) * 1e3,
    contractsTtlMs: num(env.DEMO_CONTRACTS_TTL_MIN, 60) * 60e3,
    fetchTimeoutMs: num(env.DEMO_FETCH_TIMEOUT_MS, 8000),
  };
}

// venue -> lane suffix (identical to bitget-exec LANE_SFX for MODE=demo)
export function laneOf(exchange) {
  const venue = String(exchange || 'bitget').toLowerCase() === 'bybit' ? 'bybit' : 'bitget';
  const sfx = venue === 'bitget' ? '.demo' : `.demo-${venue}`;
  return { venue, sfx };
}

// non-protective exit kinds the min-hold applies to; anything else is never held
export const NON_PROTECTIVE = new Set(['cull-red', 'cull-dead', 'gov-cluster', 'bank', 'ath-bank', 'stall-exit', 'scalp-timeout', 'wind-down', 'rebalance']);

export function createDemoLaneGuard({ exchange = process.env.SENTINEL_EXCHANGE, stateDir = STATE_DIR, env = process.env, now = () => Date.now(), fetchImpl = globalThis.fetch, proc } = {}) {
  const K = guardKnobs(env);
  const { venue, sfx } = laneOf(exchange);
  const arFile = path.join(stateDir, `auto-rearm${sfx}.json`);
  const contractsFile = path.join(stateDir, `auto-rearm-contracts${sfx}.json`);
  // auto-rearm reused unchanged; only the per-symbol loss backoff is switched on here.
  const AR = createAutoRearm({
    file: arFile, now, proc: proc || `demo-guard${sfx}`,
    env: { ...env, AUTO_REARM: K.lossBackoff ? '1' : '0', AUTO_REARM_SYMBOL: K.lossBackoff ? '1' : '0', AUTO_REARM_SURVIVAL: '0', AUTO_REARM_CONTRACTS_FILE: contractsFile },
  });

  const withTimeout = async (url, headers) => {
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const t = ac ? setTimeout(() => ac.abort(), K.fetchTimeoutMs) : null;
    try { return await fetchImpl(url, { headers: headers || {}, ...(ac ? { signal: ac.signal } : {}) }); }
    finally { if (t) clearTimeout(t); }
  };

  // ---- venue contract data (public) ---------------------------------------------------------
  let C = null, cAt = 0; // sym -> { minNotional, minQty, qtyStep, maxLever }
  const loadDisk = () => {
    try { const j = JSON.parse(fs.readFileSync(contractsFile + '.full', 'utf8')); if (j?.venue === venue && j.bySym) { C = j.bySym; cAt = +j.at || 0; } } catch {}
  };
  function setVenueContracts(raw) {
    const by = {};
    if (venue === 'bybit') {
      for (const c of raw || []) {
        if (c?.status && c.status !== 'Trading') continue;
        const lot = c?.lotSizeFilter || {}, lev = c?.leverageFilter || {};
        const s = String(c?.symbol || '').toUpperCase();
        const mn = +lot.minNotionalValue, mq = +lot.minOrderQty, st = +lot.qtyStep, ml = +lev.maxLeverage;
        if (s && ml > 0 && (mn > 0 || mq > 0)) by[s] = { minNotional: mn > 0 ? mn : 0, minQty: mq > 0 ? mq : 0, qtyStep: st > 0 ? st : 0, maxLever: ml };
      }
    } else {
      for (const c of raw || []) {
        const s = String(c?.symbol || '').toUpperCase();
        const mn = +c?.minTradeUSDT, mq = +c?.minTradeNum, ml = +c?.maxLever;
        const st = +c?.sizeMultiplier || (Number.isFinite(+c?.volumePlace) ? 10 ** -+c.volumePlace : 0);
        if (s && ml > 0 && (mn > 0 || mq > 0)) by[s] = { minNotional: mn > 0 ? mn : 0, minQty: mq > 0 ? mq : 0, qtyStep: st > 0 ? st : 0, maxLever: ml };
      }
    }
    const n = Object.keys(by).length;
    if (!n) return 0;
    C = by; cAt = now();
    try { AR.setContracts(Object.fromEntries(Object.entries(by).map(([s, v]) => [s, { minTradeUSDT: v.minNotional || 5, maxLever: v.maxLever }]))); } catch {}
    try { const tmp = `${contractsFile}.full.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify({ venue, at: cAt, bySym: by })); fs.renameSync(tmp, contractsFile + '.full'); } catch {}
    return n;
  }
  async function refreshContracts() {
    if (!C) loadDisk();
    if (C && now() - cAt < K.contractsTtlMs) return Object.keys(C).length;
    try {
      if (venue === 'bybit') {
        const all = []; let cursor = '';
        for (let page = 0; page < 10; page++) {
          const r = await withTimeout(`https://api.bybit.com/v5/market/instruments-info?category=linear&limit=1000${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`);
          if (!r?.ok) break;
          const j = await r.json();
          all.push(...(j?.result?.list || []));
          cursor = j?.result?.nextPageCursor || '';
          if (!cursor) break;
        }
        return setVenueContracts(all) || (C ? Object.keys(C).length : 0);
      }
      // demo lane = Bitget DEMO catalog (paptrading:1 -> the ~45 contracts the demo venue lists)
      const r = await withTimeout('https://api.bitget.com/api/v2/mix/market/contracts?productType=USDT-FUTURES', { paptrading: '1' });
      if (!r?.ok) return C ? Object.keys(C).length : 0;
      const j = await r.json();
      return setVenueContracts(j?.data) || (C ? Object.keys(C).length : 0);
    } catch { return C ? Object.keys(C).length : 0; }
  }
  /** seatCheck — venue minimum notional / qty after step rounding, margin vs equity. Fails closed. */
  function seatCheck(symbol, { notionalUsd, price, lev, equityUsd } = {}) {
    if (!K.seatMin) return { blocked: false };
    const sym = String(symbol || '').toUpperCase();
    if (!C) loadDisk();
    const c = C?.[sym];
    if (!c) return { blocked: true, layer: 'seat', reason: `demo-guard seat — no ${venue} contract data for ${sym} (fail closed)` };
    const px = +price, n = +notionalUsd;
    if (!(px > 0) || !(n > 0)) return { blocked: true, layer: 'seat', reason: `demo-guard seat — ${sym} price/notional unknown (fail closed)` };
    let qty = n / px;
    if (c.qtyStep > 0) qty = Math.floor(qty / c.qtyStep + 1e-9) * c.qtyStep;
    const minN = Math.max(c.minNotional || 0, (c.minQty || 0) * px);
    if (qty <= 0 || qty < (c.minQty || 0) - 1e-12 || qty * px < minN - 1e-9)
      return { blocked: true, layer: 'seat', reason: `demo-guard seat — ${sym} $${(qty * px).toFixed(2)} after ${venue} step rounding < venue minimum $${minN.toFixed(2)}` };
    const L = Math.max(1, Math.min(+lev || 1, c.maxLever || 1));
    const margin = (qty * px) / L;
    if (Number.isFinite(+equityUsd) && +equityUsd > 0 && margin > +equityUsd)
      return { blocked: true, layer: 'seat', reason: `demo-guard seat — ${sym} needs margin $${margin.toFixed(2)} at ${L}x (venue max ${c.maxLever}x), equity $${(+equityUsd).toFixed(2)}` };
    return { blocked: false, minNotional: minN, maxLever: c.maxLever };
  }

  // ---- venue-keyed auto-deny (exec BLEED-QUARANTINE file of THIS venue) --------------------
  function venueDenied(symbol, dir) {
    if (!K.venueDeny) return { blocked: false };
    const f = path.join(stateDir, `auto-deny${sfx}.json`);
    let j;
    try { j = JSON.parse(fs.readFileSync(f, 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return { blocked: false }; return { blocked: true, layer: 'deny', reason: `demo-guard deny — auto-deny${sfx}.json unreadable (fail closed)` }; }
    const sym = String(symbol || '').toUpperCase(), side = String(dir || '').toUpperCase() === 'LONG' ? 'long' : 'short';
    const t = now();
    const hit = (Array.isArray(j) ? j : (j?.entries || [])).find((e) => String(e?.symbol || e?.sym || '').toUpperCase() === sym
      && ['both', side].includes(String(e?.side || 'both').toLowerCase()) && (!e.until || +e.until > t) && (!e.at || +e.at <= t));
    return hit ? { blocked: true, layer: 'deny', reason: `demo-guard deny — ${sym} ${side} quarantined on ${venue} (net $${hit.netUsd}/${hit.n} closes)` } : { blocked: false };
  }

  // ---- Bulkowski v3 gate ----------------------------------------------------------------------
  const pcache = new Map();
  async function candles(sym, tf, limit) {
    if (venue === 'bybit') {
      const iv = { '15m': '15', '1H': '60' }[tf];
      const r = await withTimeout(`https://api.bybit.com/v5/market/kline?category=linear&symbol=${encodeURIComponent(sym)}&interval=${iv}&limit=${limit + 1}`);
      if (!r?.ok) throw new Error('kline http ' + r?.status);
      const j = await r.json();
      // newest first, list[0] is the still-forming bar -> drop it, ascend
      return (j?.result?.list || []).slice(1).reverse().map((k) => ({ t: +k[0], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
    }
    const r = await withTimeout(`https://api.bitget.com/api/v2/mix/market/history-candles?symbol=${encodeURIComponent(sym)}&productType=USDT-FUTURES&granularity=${tf}&limit=${limit}`, { paptrading: '1' });
    if (!r?.ok) throw new Error('candles http ' + r?.status);
    const j = await r.json();
    return (j?.data || []).map((k) => ({ t: +k[0], h: +k[2], l: +k[3], c: +k[4], v: +k[5] })).sort((a, b) => a.t - b.t);
  }
  /** pattern verdict from closed bars; `rows` may be injected (tests/replay). */
  function verdict(rows, { htfTrend = null, btcRegime = null, matrix } = {}) {
    const pat = PT.classifyPattern(rows.slice(-PT.WINDOW), { tf: '15m', htfTrend, btcRegime, ...(matrix !== undefined ? { matrix } : {}) });
    const dec = PT.entryDecision(pat);
    return { pat, dec };
  }
  async function bulkowskiGate(symbol, dir, inject = null) {
    if (!K.bulkowski) return { blocked: false };
    const sym = String(symbol || '').toUpperCase();
    if (String(dir || '').toUpperCase() !== 'LONG')
      return { blocked: true, layer: 'bulkowski', reason: `bulkowski v3 — ${sym} ${dir}: matrix measures LONG plans only, no cell for a short` };
    try {
      const key = sym;
      const hit = pcache.get(key);
      let out;
      if (!inject && hit && now() - hit.t < K.patternCacheMs) out = hit.v;
      else {
        const rows = inject?.rows || await candles(sym, '15m', 30);
        const htf = inject ? inject.htfTrend ?? null : PT.htfTrendFrom((await candles(sym, '1H', 200)).map((x) => x.c));
        const btc = inject ? inject.btcRegime ?? null : PT.btcRegimeFrom((await candles('BTCUSDT', '15m', 200)).map((x) => x.c));
        out = verdict(rows, { htfTrend: htf, btcRegime: btc, ...(inject && 'matrix' in inject ? { matrix: inject.matrix } : {}) });
        if (!inject) pcache.set(key, { t: now(), v: out });
      }
      const { pat, dec } = out;
      if (pat.gate === 'allow' && dec.enter) return { blocked: false, mult: dec.mult, tag: pat.tag, cell: pat.cell };
      return { blocked: true, layer: 'bulkowski', reason: `bulkowski v3 — ${sym}: gate ${pat.gate} (${pat.tag}) ${String(dec.why || pat.why).slice(0, 120)}` };
    } catch (e) {
      return { blocked: true, layer: 'bulkowski', reason: `bulkowski v3 — ${sym}: no verdict (${String(e?.message || e).slice(0, 60)}) — fail closed` };
    }
  }

  /** entryBlock — every layer, cheapest first. Returns {blocked, layer, reason, mult}. */
  async function entryBlock(symbol, dir, opts = {}) {
    if (!K.on) return { blocked: false };
    try {
      const sym = String(symbol || '').toUpperCase();
      const s = seatCheck(sym, opts); if (s.blocked) return s;
      const d = venueDenied(sym, dir); if (d.blocked) return d;
      if (K.lossBackoff) {
        const b = AR.symbolBlock(sym, { equityUsd: opts.equityUsd });
        if (b?.blocked) return { ...b, layer: 'loss-backoff' };
      }
      const g = await bulkowskiGate(sym, dir, opts.pattern || null); if (g.blocked) return g;
      return { blocked: false, mult: g.mult ?? 1 };
    } catch (e) { return { blocked: true, layer: 'guard', reason: 'demo-guard error — ' + String(e?.message || e).slice(0, 80) + ' (fail closed)' }; }
  }

  /** ingest — feed fills (any shape auto-rearm normFill accepts). */
  function ingest(fills) { if (!K.lossBackoff) return { events: 0 }; return AR.ingestFills(fills); }

  /** holdBlocks — true => skip this NON-PROTECTIVE exit this cycle. bornMs = when THIS seat
   *  instance was first seen/opened (never Bybit position createdTime). Fails open. */
  function holdBlocks(kind, bornMs) {
    try {
      if (!K.on || !(K.minHoldMs > 0) || !NON_PROTECTIVE.has(String(kind)) || !K.holdKinds.has(String(kind))) return { hold: false };
      const b = +bornMs;
      if (!(b > 0)) return { hold: false };
      const age = now() - b;
      return age < K.minHoldMs ? { hold: true, ageMs: age, reason: `min-hold ${Math.round(age / 1e3)}s < ${Math.round(K.minHoldMs / 6e4)}m (${kind})` } : { hold: false };
    } catch { return { hold: false }; }
  }

  return { knobs: K, venue, sfx, arFile, contractsFile, AR, refreshContracts, setVenueContracts, seatCheck, venueDenied, bulkowskiGate, entryBlock, ingest, holdBlocks, verdict, bornFromFills };
}

/** bornFromFills — first open fill of the CURRENT episode of symbol (opens after the last
 *  close). Bybit position createdTime is the symbol's first-ever position stamp, so the
 *  journal is the only per-episode clock the exec has. null when unknown (hold fails open). */
export function bornFromFills(fills, symbol) {
  const sym = String(symbol || '').toUpperCase();
  let lastClose = 0, first = null;
  const rows = (Array.isArray(fills) ? fills : []).filter((f) => String(f?.symbol || '').toUpperCase() === sym)
    .map((f) => ({ ts: +f.ts || +f.cTime || 0, side: String(f.tradeSide || '').toLowerCase() })).filter((f) => f.ts > 0).sort((a, b) => a.ts - b.ts);
  for (const f of rows) if (f.side === 'close') lastClose = f.ts;
  for (const f of rows) if (f.side === 'open' && f.ts > lastClose) { first = f.ts; break; }
  return first;
}
