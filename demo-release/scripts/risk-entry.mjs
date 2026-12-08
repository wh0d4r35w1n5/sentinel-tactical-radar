import fs from 'node:fs';
import path from 'node:path';
import { ROOT, EXIT_MODEL, canonicalCell, hourlyTrail, readJson } from './execution-risk.mjs';
import { createAutoRearm } from './auto-rearm.mjs';
import { committedSide, oneSideLedgers, flowScore } from './one-side.mjs';

// Rolling 5-minute VWAP — Bitget USDT-M futures candles, last 96 bars
// (~8h). Used for stop invalidation (operator order 2026-11-13), NOT the
// side gate — that stays on the session VWAP. 60s cache; fail-open null.
const vwap5mCache = new Map();
async function vwap5m(sym) {
  const hit = vwap5mCache.get(sym);
  if (hit && Date.now() - hit.at < 60000) return hit.v;
  let v = null;
  try {
    const r = await fetch(`https://api.bitget.com/api/v2/mix/market/candles?symbol=${sym}&productType=USDT-FUTURES&granularity=5m&limit=96`, { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    const rows = Array.isArray(j?.data) ? j.data : null;
    if (rows && rows.length >= 8) {
      let pv = 0, vv = 0;
      for (const c of rows) {
        const q = +c[6] || 0;
        if (q > 0) { pv += ((+c[2] + +c[3] + +c[4]) / 3) * q; vv += q; }
      }
      if (vv > 0) v = pv / vv;
    }
  } catch {}
  vwap5mCache.set(sym, { v, at: Date.now() });
  return v;
}

const seatsFile = (root) => path.join(root, 'state', 'execution-seats.json');
const writeSeats = (root, seats) => {
  const file = seatsFile(root), tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(seats)); fs.renameSync(tmp, file);
};
export function executionSeat(position, root = ROOT) {
  try {
    const symbol = position.symbol || position.sym,
      side = String(position.holdSide || position.side || '').toLowerCase();
    const seat = readJson(seatsFile(root), true)?.[`${symbol}:${side}`];
    return seat?.exitModel === EXIT_MODEL && +seat.cTime === +position.cTime ? seat : null;
  } catch { return null; } // unreadable seats file must not kill a protection pass
}

export async function openRiskEntry(X, order, contract, { riskScale = 1, root = ROOT,
  sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const cell = canonicalCell(order.strategy, order.direction);
  const pocket = cell && `${cell}:${order.symbol}`;
  // AUTO RE-ARM chokepoint (2026-11-22): every live entry lane funnels here
  // (exec, deploy-manager, level-trigger, seat scripts). Fresh symbol fills
  // first, so a losing close seconds ago benches the symbol (DGAI re-entered
  // 31s after a losing close); then probation sizing (x0.5 until 3 green closes).
  const AR = createAutoRearm({ file: process.env.AUTO_REARM_FILE || path.join(root, 'state', 'auto-rearm.json'), proc: 'risk-entry' }); // lane-scoped via drop-in env
  if (AR.knobs.enabled && AR.knobs.sym) {
    try {
      const cf = typeof X?.getFills === 'function' ? await X.getFills({ symbol: order.symbol, startTime: Date.now() - 6 * 3600e3, limit: 100 }).catch(() => null) : null;
      if (Array.isArray(cf)) AR.ingestFills(cf);
    } catch {}
    // per-symbol seat minimum at entry time: this symbol's minTradeUSDT / min(maxLever,
    // unit lev) vs ledger equity (fresh <15 min only; stale = check skipped, exec rails still bind)
    let eqNow;
    try { const lf = process.env.AUTO_REARM_LEDGER_FILE || path.join(root, 'api', 'live-ledger.json'); if (Date.now() - fs.statSync(lf).mtimeMs < 900e3) eqNow = +readJson(lf, true)?.equityUsd; } catch {}
    try { await AR.refreshContracts(); } catch {}
    const sb = AR.symbolBlock(order.symbol, { equityUsd: eqNow, contract });
    if (sb.blocked) { const e = new Error(`entry-risk: ${sb.reason}`); e.rearmUntil = sb.until; throw e; }
  }
  // ONE-SIDE gate — the book holds a single direction; a flat book is the
  // only moment direction may change (operator order 2026-11-29).
  if (process.env.SENTINEL_ONE_SIDE === '1') {
    const bs = await committedSide(X, oneSideLedgers());
    if (bs && String(order.direction || '').toLowerCase() !== bs)
      throw new Error(`entry-risk: one-side veto — ${String(order.direction).toLowerCase()} vs book ${bs}`);
  }
  // FLOW gate — aggr taker-flow veto (operator order 2026-11-29): strong
  // opposing delta on this symbol kills the entry. |score|>=2 required.
  if (process.env.SENTINEL_FLOW_GATE === '1') {
    const fs_ = flowScore(String(order.symbol || '').toUpperCase());
    const dir = String(order.direction || '').toLowerCase();
    if ((dir === 'long' && fs_ <= -2) || (dir === 'short' && fs_ >= 2))
      throw new Error(`entry-risk: flow-veto — ${dir} vs aggflow ${fs_} on ${order.symbol}`);
  }
  riskScale *= AR.riskMul();
  // Convicted cells take NO orders in ANY mode (operator doctrine + open-
  // season scope: "halted/abandoned policy" still refuses). Canon live orders
  // skip the exec's policy veto because cell-admission owns their evidence —
  // but admission's mega-backtest pockets never saw the forward-tested
  // abandoned verdicts, so PIUSDT seated on Key Level SFP:LONG 2026-11-10
  // while the cell read abandoned (n=151, CI[-2.88,-1.20]). Same lookup order
  // as the exec veto: per-direction cell record, then strategy-level.
  let sp = null;
  try {
    const spDoc = readJson(path.join(root, 'state', 'strategy-policy.json'), true);
    sp = (order.strategy && spDoc?.cells?.[`${order.strategy}:${order.direction}`])
      || (order.strategy && spDoc?.strategies?.[order.strategy]) || null;
  } catch {}
  if (sp && (sp.status === 'halted' || sp.status === 'abandoned'))
    throw new Error(`entry-risk: ${order.strategy}:${order.direction} policy-${sp.status} — ${(sp.why || '').slice(0, 100)}`);
  // REALIZED-R CONVICTION (2026-11-12): autoimprove section 10 scores every
  // cell on its own round-trip R-stream (net/riskUsd) and convicts at n>=25
  // with SQN <= -1.7. All 260 journal seats had entered at 'probation' via
  // open-season/mandate lanes and three cells (SFP:LONG, core-carry:LONG,
  // sqn-factory:SHORT) were significantly negative on real money with no
  // rail judging them. Convictions refuse in every lane — same scope as the
  // policy veto above. Fails OPEN on a missing/stale (>30min) record so a
  // dead autoimprove can never park the book. bleed-exempt.json pairs
  // (operator-designated symbols) pass.
  // P3: fills-sync freshness gate — entries only, exits unaffected.
  // Heartbeat written by exec P3a (lastFillSyncOk); absent/stale = blind.
  // strict (2026-11-14): absent, non-numeric, future, or stale heartbeat
  // all refuse — NaN and negative-age used to slip the stale comparison,
  // and an unreadable ledger was swallowed by the narrow catch below.
  let lfs;
  try {
    lfs = readJson(path.join(root, "api", "live-ledger.json"), true)?.lastFillSyncOk;
  } catch (e) {
    throw new Error("entry-risk: attribution-blind - live-ledger unreadable, entries refused");
  }
  {
    const lfsN = +lfs;
    const age = Date.now() - lfsN;
    if (!Number.isFinite(lfsN) || lfsN <= 0 || age < -60_000 || age > 15 * 60_000)
      throw new Error("entry-risk: attribution-blind - fills-sync stale/missing/malformed, entries refused");
  }
  // conviction evidence: a MISSING file is tolerable (no evidence exists
  // to veto with — dead writer can never fabricate a conviction), but a
  // CORRUPT file is not permission to enter — malformed reads refuse.
  let cr, exPairs;
  try {
    cr = readJson(path.join(root, "state", "cell-realized.json"), true);
  } catch (e) {
    throw new Error("entry-risk: attribution-blind - cell-realized unreadable, entries refused");
  }
  // shape-strict (2026-11-14): a parseable-but-malformed structure is not
  // evidence of safety — cr must be an object and pairs must be an array.
  if (cr != null && (typeof cr !== "object" || Array.isArray(cr)))
    throw new Error("entry-risk: attribution-blind - cell-realized malformed shape, entries refused");
  let exRaw;
  try {
    exRaw = readJson(path.join(root, "state", "bleed-exempt.json"), true);
  } catch (e) {
    throw new Error("entry-risk: attribution-blind - bleed-exempt unreadable, entries refused");
  }
  if (exRaw != null && exRaw.pairs != null && !Array.isArray(exRaw.pairs))
    throw new Error("entry-risk: attribution-blind - bleed-exempt malformed pairs, entries refused");
  exPairs = exRaw?.pairs || [];
  try {
    const row = cell && cr?.cells?.[cell];
    const crRow = cell && cr?.cells?.[cell];
    // fail-closed on conviction: a convicted/rolling-negative row blocks at
    // ANY file age — stale evidence is still the best evidence and the veto
    // only ever refuses (never admits), so staleness can only over-protect.
    // canonical pair-key (2026-11-14): exec canonicalises to upper —
    // risk-entry's exact-match let "BTCUSDT:long" slip past the
    // "BTCUSDT:LONG" exemption. One rule everywhere: uppercase both sides.
    const pairKey = `${String(order.symbol).toUpperCase()}:${String(order.direction).toUpperCase()}`;
    const exempted = exPairs.some((p) => String(p).toUpperCase() === pairKey);
    if (crRow?.convicted === true && !exempted)
      throw new Error(`entry-risk: ${cell} realized-convicted — SQN ${crRow.sqn} avgR ${crRow.avgR} over n=${crRow.n} real seats`);
    // P1/P2: rolling-15 negative-R veto — lane-agnostic, NEW_SYSTEM_EXTRA
    // included; replay W15/N20 = -13.44R counterfactual vs -47.18R baseline.
    if (crRow && !exempted && (crRow.n ?? 0) >= 20 &&
        Number.isFinite(+crRow.roll15SumR) && +crRow.roll15SumR < 0)
      throw new Error(`entry-risk: ${cell} rolling-negative — last15 sumR ${crRow.roll15SumR} over n=${crRow.n} real seats`);
  } catch (e) { if (/realized-convicted|rolling-negative|attribution-blind/.test(e?.message || "")) throw e; }
  const allow = readJson(path.join(root, 'state', 'live-cell-allowlist.json'), true);
  const adm = readJson(path.join(root, 'state', 'cell-admission.json'), true);
  // OPEN SEASON (operator order 2026-11-04): unrecorded/unconvicted cells
  // admit at probation — convictions (dead, non-positive mean) still refuse.
  const openSeason = process.env.SENTINEL_OPEN_SEASON != null
    ? process.env.SENTINEL_OPEN_SEASON === '1'
    : readJson(path.join(root, 'state', 'open-season.json'), true)?.enabled === true;
  const listed = openSeason || (allow?.enabled === true &&
    (allow?.cells?.includes(cell) || (pocket && allow?.cells?.includes(pocket))));
  const ev = (pocket && adm?.cells?.[pocket]) || adm?.cells?.[cell];
  let tier =
    ev?.status === 'live' && ev.source === 'validated-forward-exits' &&
    ev.episodes >= 3 ? 'live'
    : ev?.status === 'probation' && ev.source === 'mega-backtest-1m' &&
      ev.episodes >= 200 ? 'probation'
    : null;
  // PROBE CELLS (operator order 2026-11-18 "fill all seats" + standing
  // "zero-risk = probe sizing until evidence exists"): a cell named in
  // SENTINEL_PROBE_CELLS with NO admission record yet may seat at probation
  // (half) risk so it can earn its first forward episodes. Narrow by design:
  // unlike OPEN_SEASON it opens no other cell and keeps the allowlist and
  // longs-only; a recorded verdict (dead / non-positive) or a realized
  // conviction above still refuses.
  const probeCells = new Set(String(process.env.SENTINEL_PROBE_CELLS || '').split(',').map((x) => x.trim()).filter(Boolean));
  const probeHit = !tier && !ev && probeCells.has(cell);
  if (!tier && (openSeason || probeHit) && ev?.status !== 'dead' && !(ev && !(ev.netAfterCost > 0)))
    tier = 'probation';
  // ALPHA-SIM evidence layer (state/alpha-sim-evidence.json): advisory
  // sim-backtest cells keyed to live strategy names. A halted sim cell
  // refuses unless real forward evidence already grants live tier — sim
  // convicts only what reality hasn't proven. A probation sim cell admits
  // at half risk when nothing stronger speaks. Fails open on missing file.
  let alphaEv = null;
  try {
    alphaEv = readJson(path.join(root, 'state', 'alpha-sim-evidence.json'), true)?.cells?.[cell] || null;
  } catch {}
  if (alphaEv?.status === 'halted' && tier !== 'live')
    throw new Error(`entry-risk: ${cell} alpha-sim convicted — SQN ${alphaEv.sqn} meanR ${alphaEv.meanR} n=${alphaEv.episodes} sim episodes`);
  if (!tier && alphaEv?.status === 'probation' && alphaEv.netAfterCost > 0) tier = 'probation';
  if (!listed || !tier || (ev && !(ev.netAfterCost > 0)) ||
      (!(openSeason || probeHit) && (
        (tier === 'live' && !(ev.ci?.[0] > 0)) ||
        (tier === 'probation' && !(ev.sqn >= 1 || ev.ci?.[0] > 0)))))
    throw new Error(`entry-risk: ${cell || order.strategy || 'unattributed'} has no qualifying evidence`);
  if (tier === 'probation' && !probeHit) riskScale *= 0.5; // backtest-only proof earns half risk
  const price = +order.refEntry;
  if (!(price > 0) || !(+contract.pricePlace >= 0) || !(+contract.sizePlace >= 0))
    throw new Error('entry-risk: missing entry price or contract geometry');
  const tick = +contract.priceTick || 10 ** -(+contract.pricePlace || 0);
  // Parity with the tested model (full-backtest simTrade): stopPx =
  // structStopPx ?? entry*(1-1%). The structural invalidation (wyckoff.invalid,
  // the spring low) is the base stop; the K2 trail only ever tightens it —
  // peak−2·ATR14 appears by itself at the first protectRiskSeat pass with
  // peak=entry. A malformed/missing invalidation falls to the flat 1% grid,
  // exactly like the backtest.
  // Setup orders carry their own absolute stop (slPx/absSl) — it IS the
  // strategy's invalidation and the notional was sized against it. The rail
  // ignored it and placed its own ~1% grid stop, cutting real risk to ~1/3
  // of intended (Claude 19:00Z: MEGA authored -3.09%, rail stopped -1%).
  // Setup slPx wins; non-setup orders keep the wyckoff/structural chain.
  const structural = +(order.setup && (order.slPx > 0 || order.absSl > 0)
    ? (order.slPx || order.absSl)
    : (order.wyckInvalid ?? order.structInvalid));
  const shortDir = order.direction === 'SHORT';
  let rawStop = structural > 0
    ? (shortDir ? (structural > price ? structural : price * 1.01)
                : (structural < price ? structural : price * 0.99))
    : price * (shortDir ? 1.01 : 0.99);
  // 5m-VWAP invalidation (operator order 2026-11-13): with no structural
  // level, the stop anchors just beyond the 5-minute VWAP — a LONG dies
  // when price loses acceptance back under it, a SHORT dies reclaiming it.
  // 0.3% buffer, clamped to [0.4%,6%] of entry; unreadable feed keeps the
  // flat 1% grid (same fail-open semantics as the VWAP side gate).
  if (!(structural > 0)) {
    const w5 = await vwap5m(order.symbol);
    if (w5 > 0) {
      const cand = shortDir ? w5 * 1.003 : w5 * 0.997;
      const df = Math.abs(price - cand) / price;
      if (df >= 0.004 && df <= 0.06 && (shortDir ? cand > price : cand < price))
        rawStop = cand;
    }
  }
  const stopPrice = +(Math.floor(rawStop / tick) * tick).toFixed(+contract.pricePlace || 0);
  const intent = { symbol: order.symbol, strategy: order.strategy, direction: order.direction,
    exitModel: EXIT_MODEL, entryPrice: price, stopPrice, riskScale, confirmPrint: order.confirmPrint,
    // setup orders carry notionalUsd sized from THEIR riskPct — pass it as
    // the rail's cap so a 2% facx probe can't be inflated to the 30% policy
    // budget (Claude audit 2026-11-12: probes were risking 7.5x intended).
    // min() semantics: it can only shrink the seat, never grow it.
    requestedNotionalUsd: order.setup ? order.notionalUsd : order.riskCapNotionalUsd };
  let entryIntent = intent;
  let approved;
  try {
    approved = await X.prepareEntry(entryIntent);
  } catch (e) {
    // contract-min floor (operator LIVE_FLOOR_MIN doctrine at the risk rail,
    // 2026-11-12): the dd-scaled risk budget can size a seat under one
    // exchange lot and the book then refuses trades it can plainly afford.
    // Retry once with risk scale lifted and notional pinned just above the
    // contract minimum — bounded; every other cap unchanged.
    if (!/contract minimum exceeds/.test(e?.message || '')) throw e;
    const px = +order.refEntry;
    const cstep = +contract?.sizeMultiplier || 10 ** -(+contract?.sizePlace || 0);
    const cmin = Math.max(+contract?.minTradeNum || 0, (+contract?.minTradeUSDT || 0) / px);
    const minLots = Math.max(1, Math.ceil((cmin - cstep * 1e-9) / cstep));
    const retryIntent = { ...intent,
      riskScale: Math.max(intent.riskScale ?? 1, 0.5),
      requestedNotionalUsd: minLots * cstep * px * 1.05 };
    entryIntent = retryIntent;
    try {
      approved = await X.prepareEntry(entryIntent);
    } catch (e2) {
      try { fs.appendFileSync(path.join(root, 'state', 'entry-risk-audit.jsonl'),
        JSON.stringify({ ts: Date.now(), event: 'minfloor-retry-failed', symbol: order.symbol,
          firstErr: String(e.message).slice(0, 160), retryErr: String(e2.message).slice(0, 200),
          intent: { entryPrice: intent.entryPrice, stopPrice: intent.stopPrice,
            riskScale: intent.riskScale, reqNotional: retryIntent.requestedNotionalUsd },
          contract: { minTradeNum: contract?.minTradeNum, minTradeUSDT: contract?.minTradeUSDT,
            sizeMultiplier: contract?.sizeMultiplier, sizePlace: contract?.sizePlace } }) + String.fromCharCode(10)); } catch {}
      throw e2;
    }
  }
  // Skip no-op margin/leverage writes — Bitget can reject them and a spurious
  // refusal must not stall a valid entry.
  if (approved.marginMode !== 'isolated') await X.setIsolated(order.symbol);
  if (approved.actualLeverage !== approved.leverage)
  try { await X.setLeverage(order.symbol, approved.leverage); }
  catch (e) {
    const cap = /leverage is (\d+)x/i.exec(e.message || '');
    if (!cap || +cap[1] >= approved.leverage) throw e;
    approved = await X.prepareEntry({ ...intent, leverageCap: +cap[1],
      requestedNotionalUsd: approved.notionalUsd });
    if (approved.actualLeverage !== approved.leverage)
      await X.setLeverage(order.symbol, approved.leverage);
  }
  const assertFiveTpCapacity = (size) => {
    const cfg = readJson(path.join(root, 'state', 'rr-config.json'), true);
    const rungs = Array.isArray(cfg?.absPct) ? cfg.absPct.length : 0;
    const allocations = Array.isArray(cfg?.alloc) ? cfg.alloc.length : 0;
    if (rungs !== allocations || rungs < 2)
      throw new Error('entry-risk: rung TP configuration is missing or inconsistent');
    const places = +contract.sizePlace;
    const lotStep = +contract.sizeMultiplier || 10 ** -places;
    const minimum = +contract.minTradeNum || lotStep;
    if (!Number.isFinite(lotStep) || lotStep <= 0 || !Number.isFinite(minimum) || minimum <= 0)
      throw new Error('entry-risk: invalid contract lot size for five-rung TP');
    const minSlice = Math.ceil((minimum - lotStep * 1e-9) / lotStep) * lotStep;
    // adaptive ladder (operator 2026-11-06: "more or less rungs when more
    // efficient — profits over everything"): the seat needs ONE rung, not
    // five — bitget-watch already places only slices >= minSlice, so small
    // seats naturally ladder fewer rungs instead of refusing outright.
    const required = minSlice;
    if (+size + lotStep * 1e-9 < required)
      throw new Error('entry-risk: TP ladder requires at least ' + required + ' ' + order.symbol + ' contracts; risk-sized ' + size);
  };
  try {
    assertFiveTpCapacity(approved.size);
  } catch (e) {
    // ladder-floor retry: a seat risk-sized under the five-rung contract
    // minimum is bumped to the floor when the risk pipeline allows the
    // larger notional — otherwise ETH/SOL-class contracts can never seat
    // at probe sizes. The second assert still throws if prepareEntry caps
    // it below the floor — rails hold either way.
    const m = /requires at least ([\d.eE+-]+)/.exec(e.message || '');
    if (!m || !(+m[1] * price > 0)) throw e;
    approved = await X.prepareEntry({ ...intent, requestedNotionalUsd: +m[1] * price });
    assertFiveTpCapacity(approved.size);
    if (approved.marginMode !== 'isolated') await X.setIsolated(order.symbol);
    if (approved.actualLeverage !== approved.leverage) await X.setLeverage(order.symbol, approved.leverage);
  }
  const openSide = order.direction === 'SHORT' ? 'sell' : 'buy';
  const holdSide = order.direction === 'SHORT' ? 'short' : 'long';
  let pos = null;
  // RESTING path (devin 2026-11-16, DM arms): post-only limit parked AT the
  // armed retest level BEFORE price arrives — the only way a momentum entry
  // earns maker fees: the bid sits in the queue while price is still above,
  // and fills when the retrace trades down to it. Lapse = cancel + throw;
  // the caller keeps the arm armed for the taker touch-fallback. The order
  // id is journaled to state/dm-resting.json so a restart can sweep orphans.
  if (order.entryMode === 'resting' && typeof X.limitOrder === 'function') {
    const restPx = +order.restPx || price;
    if (restPx > 0) {
      const RF = path.join(root, 'state', 'dm-resting.json');
      const lo = await X.limitOrder(order.symbol, openSide, approved.size, restPx,
        { clientOid: approved.clientOid, presetStopLossPrice: String(stopPrice) }).catch((e) => ({ __err: e }));
      const oid = String(lo?.orderId || '');
      if (!oid) {
        const e2 = new Error('entry-risk: resting-rejected — ' + String(lo?.__err?.message || lo?.message || 'post-only refused').slice(0, 140));
        e2.restingRejected = true; throw e2;
      }
      try { const rf = readJson(RF, true) || {}; rf[order.symbol] = oid; fs.writeFileSync(RF, JSON.stringify(rf)); } catch {}
      const waitMs = Math.max(5000, +(order.restMs || 90000));
      const t0 = Date.now();
      while (!pos && Date.now() - t0 < waitMs) {
        await sleep(1500);
        pos = (await X.getPos()).find(p => p.symbol === order.symbol && p.holdSide === holdSide && +p.total > 0);
      }
      try { const rf = readJson(RF, true) || {}; delete rf[order.symbol]; fs.writeFileSync(RF, JSON.stringify(rf)); } catch {}
      if (!pos) {
        await X.cancelOrder(order.symbol, oid).catch(() => {});
        const e3 = new Error('entry-risk: resting-lapsed — level never traded, arm stays armed');
        e3.restingLapsed = true; e3.restingOrderId = oid; throw e3;
      }
      await X.cancelOrder(order.symbol, oid).catch(() => {}); // kill unfilled remainder
    }
  }
  // MAKER path (devin 2026-11-16, DM fires): post-only limit at the touch —
  // the arm already proved price is AT the retest level, so a passive quote
  // sits exactly where the thesis wants the fill. ~9s to fill; unfilled =
  // retest lapsed and the arm expires instead of chasing at taker price.
  // presetStopLossPrice rides extra identically to the market path — the
  // seat is never naked, protection flow below is unchanged.
  if (order.entryMode === 'maker' && typeof X.limitOrder === 'function') {
    const q = await X.ticker(order.symbol).catch(() => null);
    const tk = Array.isArray(q) ? q[0] : q;
    const touch = order.direction === 'SHORT' ? +tk?.askPr : +tk?.bidPr;
    if (touch > 0) {
      const lo = await X.limitOrder(order.symbol, openSide, approved.size, touch,
        { clientOid: approved.clientOid, presetStopLossPrice: String(stopPrice) }).catch(() => null);
      const oid = String(lo?.orderId || '');
      for (let i = 0; i < 10 && !pos && oid; i++) {
        await sleep(900);
        pos = (await X.getPos()).find(p => p.symbol === order.symbol && p.holdSide === holdSide && +p.total > 0);
      }
      if (oid) await X.cancelOrder(order.symbol, oid).catch(() => {}); // kill any unfilled remainder
      if (!pos) throw new Error('entry-risk: maker-unfilled — retest lapsed, arm expires');
    } else throw new Error('entry-risk: maker-no-touch — ticker unreadable, refusing taker fallback');
  }
  if (!pos && process.env.EXEC_MAKER_ONLY === '1') throw new Error('entry-risk: maker-only — unfilled entry refused at taker');
  if (!pos) try {
    await X.marketOrder(order.symbol, openSide, approved.size, 'open', {
      clientOid: approved.clientOid, presetStopLossPrice: String(stopPrice),
      // presetStopLossExecutePrice omitted — contracts 40808-reject the
      // explicit '0' (Claude defect 2); market-execute is implied anyway.
    });
  } catch (e) {
    // 40808 on exeStopLossPrice: this contract rejects the explicit '0'
    // execute price — resubmit with the field omitted (market-execute
    // implied). The permit diff only binds presetStopLossPrice, which is
    // unchanged; a consumed permit means we need a fresh prepareEntry.
    if (!/40808/.test(e.message || '')) throw e;
    approved = await X.prepareEntry({ ...entryIntent });
    assertFiveTpCapacity(approved.size);
    await X.marketOrder(order.symbol, openSide, approved.size, 'open', {
      clientOid: approved.clientOid, presetStopLossPrice: String(stopPrice),
    });
  }
  for (let i = 0; i < 9 && !pos; i++) {
    pos = (await X.getPos()).find(p => p.symbol === order.symbol && p.holdSide === holdSide && +p.total > 0);
    if (pos) break;
    // fast early polls — the fill-vs-stop re-anchor below must beat the
    // exchange preset stop, which fires the moment price touches it (HUT
    // died 2s after fill on a stop anchored to a stale ref price)
    await sleep(i < 6 ? 250 : 1000);
  }
  if (!pos) throw new Error('entry-risk: submitted order awaits exchange position indexing; further entries blocked');
  const seats = readJson(seatsFile(root), true) || {};
  const record = { symbol: order.symbol, side: holdSide, cTime: +pos.cTime,
    strategy: order.strategy, cell: cell, exitModel: EXIT_MODEL,
    entryPrice: +pos.openPriceAvg, initialStop: stopPrice, size: +pos.total,
    clientOid: approved.clientOid, leverage: +pos.leverage, riskUsd: approved.riskUsd,
    openedAt: +pos.cTime, at: Date.now() };
  seats[`${order.symbol}:${holdSide}`] = record;
  writeSeats(root, seats);
  try {
    // Fill-vs-stop re-anchor (HUT 2026-11-12): the preset stop anchors to
    // refEntry but the real fill can slip past it — HUT filled 1.18% under
    // ref, the stop landed ABOVE the fill and killed the seat in 2s. When
    // the stop sits on the wrong side of the actual fill, cancel the stale
    // loss plans and re-place at fillPx preserving the intended stop
    // distance. effStop then drives verification + the seat record.
    const fillPx = +pos.openPriceAvg;
    const refPx = +order.refEntry || price;
    const stopDist = refPx > 0 ? Math.abs(refPx - stopPrice) / refPx : 0;
    let effStop = stopPrice;
    if (fillPx > 0 && stopDist > 0 &&
        (holdSide === 'long' ? stopPrice >= fillPx : stopPrice <= fillPx)) {
      effStop = +(holdSide === 'long' ? fillPx * (1 - stopDist) : fillPx * (1 + stopDist))
        .toFixed(+contract?.pricePlace || 8);
      const stale = (await X.getPlans(order.symbol) || [])
        .filter(p => /loss/.test(p.planType || '') && (p.orderId || p.id));
      for (const p of stale)
        await X.cancelPlanOrders(order.symbol, p.planType || 'pos_loss',
          [String(p.orderId || p.id)]).catch(() => {});
      await X.planOrder(order.symbol, 'pos_loss', String(effStop), '0', holdSide, pos.marginMode);
      record.initialStop = effStop;
      writeSeats(root, seats);
    }
    const plans = await X.getPlans(order.symbol);
    const stopOk = (p) => /loss/.test(p.planType || '') &&
        (p.planType === 'pos_loss' || +p.size >= +pos.total) &&
        (holdSide === 'short' ? +p.triggerPrice <= effStop : +p.triggerPrice >= effStop);
    if (!plans.some(stopOk))
      await X.planOrder(order.symbol, 'pos_loss', String(effStop), '0', holdSide, pos.marginMode);
    await X.completeEntry(approved.clientOid);
  } catch (e) {
    // The seat is REAL and journaled — protection verifies on the next watch
    // cycle and the pending file reconciles once covered. Do not report the
    // position as refused; it exists on the exchange.
    return { ...approved, ...record, notionalUsd: +pos.total * +pos.openPriceAvg,
      marginUsd: +pos.total * +pos.openPriceAvg / +pos.leverage,
      protectionPending: e.message };
  }
  return { ...approved, ...record, notionalUsd: +pos.total * +pos.openPriceAvg,
    marginUsd: +pos.total * +pos.openPriceAvg / +pos.leverage };
}

const candleCache = new Map();
// The protection watcher owns this exit model. Exec and liq-guard must not
// overlay fee locks, ladders, tick trails, trims or expiry exits on these seats.
export async function protectRiskSeat(X, pos, contract, { now = Date.now(), root = ROOT } = {}) {
  const seat = executionSeat(pos, root);
  if (!seat) return false;
  const symbol = pos.symbol;
  const side = String(pos.holdSide || pos.side || 'long').toLowerCase() === 'short' ? 'short' : 'long';
  const S = side === 'short';
  const plans = await X.getPlans(symbol);
  const existing = plans.filter(p => /loss/.test(p.planType || '') &&
    (!p.holdSide || p.holdSide === side));
  const trig = existing.map(p => +p.triggerPrice).filter(x => x > 0);
  const priorStop = S ? Math.min(seat.initialStop, ...trig) : Math.max(seat.initialStop, ...trig);
  if (now - seat.openedAt >= 96 * 3600000) {
    await X.closePosition(symbol, side);
    return true;
  }
  let cached = candleCache.get(symbol);
  const hour = Math.floor(now / 3600000);
  if (!cached || cached.hour !== hour) {
    const rows = await X.api('GET', '/api/v2/mix/market/history-candles', {
      qs: new URLSearchParams({ symbol, productType: 'USDT-FUTURES', granularity: '1H',
        endTime: String(hour * 3600000 - 1), limit: '200' }).toString(),
    });
    if (!Array.isArray(rows)) throw new Error('hourly trail: unreadable candle history');
    cached = { hour, rows: rows.map(r => ({ t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4] })) };
    candleCache.set(symbol, cached);
  }
  const trail = hourlyTrail({ rows: cached.rows, entryPrice: seat.entryPrice,
    initialStop: seat.initialStop, priorStop, openedAt: seat.openedAt, now, side });
  const tick = +contract.priceTick || 10 ** -(+contract.pricePlace || 0);
  const trigger = +((S ? Math.ceil : Math.floor)((trail?.stop ?? priorStop) / tick) * tick).toFixed(+contract.pricePlace || 0);
  const mark = +pos.markPrice;
  if (!(mark > 0)) throw new Error('hourly trail: mark unavailable');
  // non-conforming wind-down (operator order 2026-11-08): seats the exec
  // flagged dust/denied/over-tier close at the FIRST fee-covered profit —
  // a mark-side move >= ~2.5x the RT taker toll is banked at market now,
  // never handed back to the trail. Seat-bound on cTime so a flag can't
  // jump to a fresh seat on the symbol.
  try {
    const ncf = readJson(path.join(root, 'state', 'nonconforming-seats.json'), true) || {};
    const fl = ncf[`${symbol}:${side}`];
    if (fl && +fl.cTime === +pos.cTime) {
      const coverPct = +(process.env.BW_FLAG_CLOSE_PCT || 0.3);
      const entry = +seat.entryPrice || +pos.openPriceAvg;
      const movePct = entry > 0 ? (S ? (entry - mark) / entry : (mark - entry) / entry) * 100 : 0;
      if (movePct >= coverPct) {
        await X.closePosition(symbol, side);
        return true;
      }
    }
  } catch {}
  if (S ? trigger <= mark : trigger >= mark) {
    // The closed-hour exit decision is already breached; never widen it to fit.
    await X.closePosition(symbol, side);
    return true;
  }
  const wholeStop = existing.find(p => p.planType === 'pos_loss' || +p.size >= +pos.total);
  if (!wholeStop || (S ? +wholeStop.triggerPrice > trigger : +wholeStop.triggerPrice < trigger)) {
    // Tighten-only ratchet: the new stop goes live BEFORE stale lower stops
    // are cancelled — no naked window — and priorStop feeding hourlyTrail
    // means an existing trigger can never sit above the computed stop.
    await X.planOrder(symbol, 'pos_loss', String(trigger), '0', side, pos.marginMode);
    const stale = existing.filter(p => S ? +p.triggerPrice > trigger + tick / 2 : +p.triggerPrice < trigger - tick / 2);
    const byType = new Map();
    for (const p of stale) {
      const id = p.orderId || p.id; if (!id) continue;
      const t = p.planType || 'pos_loss';
      byType.set(t, [...(byType.get(t) || []), String(id)]);
    }
    for (const [t, ids] of byType)
      await X.cancelPlanOrders(symbol, t, ids).catch(() => {});
  }
  return true;
}
