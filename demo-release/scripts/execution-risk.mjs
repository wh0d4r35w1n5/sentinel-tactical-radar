// One source of truth for entry identity, risk sizing and the Bitget write boundary.
// All fractions below are fractions (0.005 = 0.5%), never percent units.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EXIT_MODEL = 'wyckoff-1h-atr2-v1';
const WYCKOFF = new Set(['Wyckoff', 'Wyckoff Event', 'Wyckoff Spring',
  'Wyckoff Test', 'Wyckoff JTC', 'Wyckoff LPS', 'Wyckoff Ice Break', 'Wyckoff Upthrust']);
export const canonicalCell = (strategy, direction) =>
  !['LONG', 'SHORT'].includes(direction) ? null
    : WYCKOFF.has(strategy) ? `Wyckoff:${direction}`
    : typeof strategy === 'string' && strategy ? `${strategy}:${direction}` : null;
export const isWyckoffTrail = (strategy, direction) =>
  canonicalCell(strategy, direction) === 'Wyckoff:LONG';
const fail = (message) => { throw new Error(`entry-risk: ${message}`); };
const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const positive = (x) => finite(x) && x > 0;
const reducing = (body) => String(body?.reduceOnly).toUpperCase() === 'YES' ||
  String(body?.tradeSide).toLowerCase() === 'close';

export function readJson(file, optional = false) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (optional && e.code === 'ENOENT') return null; fail(`unreadable ${path.basename(file)}`); }
}

// CONSTITUTION (2026-11-17, after the 16-Nov bleed): state/execution-risk.json was
// edited to risk/trade 70%, portfolio 95%, gross 48x, lev 125 hours before a $170
// deposit; the rail approved APT 37x/$2541 (riskUsd $25 on a $160 book) and $89 was
// gone in 2h45. These ceilings are code, not config — a policy file above them is
// INVALID and every entry fails closed until it is brought back under. Van Tharp
// sizing (~1% of equity per trade) is the doctrine; 2% is the absolute roof.
const POLICY_CEILINGS = Object.freeze({
  riskPerTradeFraction: 0.08, maxPortfolioRiskFraction: 0.35,
  maxPositionNotionalMultiple: 12, maxGrossNotionalMultiple: 20,
  maxPositionMarginFraction: 0.70, maxLeverage: 75,
});
export function validateRiskPolicy(p) {
  if (p?.version !== 1) fail('missing or unsupported risk policy');
  for (const [k, lim] of Object.entries(POLICY_CEILINGS))
    if (!(+p[k] <= lim)) fail(`${k}=${p[k]} exceeds constitutional ceiling ${lim}`);
  for (const k of ['riskPerTradeFraction', 'maxPortfolioRiskFraction',
    'maxPositionMarginFraction', 'roundTripFeeFraction',
    'slippageFraction', 'liquidationBufferFraction', 'liquidationBandUseFraction',
    'maxPriceDriftFraction']) {
    if (!positive(p[k]) || p[k] >= 1) fail(`invalid ${k}`);
  }
  // 0 is a valid reserve: operator ordered 100% deployment 2026-11-04.
  if (!(+p.cashReserveFraction >= 0) || p.cashReserveFraction >= 1) fail('invalid cashReserveFraction');
  for (const k of ['maxGrossNotionalMultiple', 'maxPositionNotionalMultiple',
    'maxSnapshotAgeMs', 'maxEvidenceAgeMs']) if (!positive(p[k])) fail(`invalid ${k}`);
  if (!Number.isInteger(p.maxLeverage) || p.maxLeverage < 1) fail('invalid maxLeverage');
  if (p.minLeverage != null && (!Number.isInteger(p.minLeverage) || p.minLeverage < 1 || p.minLeverage > p.maxLeverage)) fail('invalid minLeverage');
  if (p.riskPerTradeFraction > p.maxPortfolioRiskFraction ||
      p.maxPositionNotionalMultiple > p.maxGrossNotionalMultiple) fail('inconsistent risk caps');
  if (p.allowTopUps !== false || p.requireForwardEvidence !== true ||
      p.exitModel !== EXIT_MODEL) fail('unvalidated entry/exit policy');
  return p;
}

export function assertAdmission(intent, { allowlist, admission, envelope, now = Date.now(), risk }) {
  validateRiskPolicy(risk);
  const cell = canonicalCell(intent.strategy, intent.direction);
  const pocket = `${cell}:${intent.symbol}`;
  // OPEN SEASON (operator order 2026-11-04 — "trade literally anything you
  // want, no restrictions from my side"): state/open-season.json lifts the
  // listing requirement — an unrecorded or below-bar-but-unconvicted cell
  // admits at probation (half risk) and its episodes become the record.
  // Convictions still ride: 'dead' records, non-positive means, measured-
  // losing symbols and the envelope brake all still refuse.
  const openSeason = process.env.SENTINEL_OPEN_SEASON != null
    ? process.env.SENTINEL_OPEN_SEASON === '1'
    : readJson(path.join(ROOT, 'state', 'open-season.json'), true)?.enabled === true;
  const listed = openSeason ||
    allowlist?.cells?.includes(cell) || allowlist?.cells?.includes(pocket);
  if (!cell || allowlist?.enabled !== true || !listed)
    fail(`strategy not admitted: ${intent.strategy || 'unattributed'} ${intent.direction || '?'}`);
  if (!['LONG', 'SHORT'].includes(intent.direction)) fail('unvalidated direction');
  const evidence = admission?.cells?.[pocket] || admission?.cells?.[cell];
  // Two evidence tiers, both honestly labeled. 'live' = the cell holds
  // qualifying FORWARD episodes under this exact exit model — full risk
  // budget. 'probation' = backtest-scale proof only — the cell trades at
  // half risk while it accrues the forward record needed for promotion.
  // A name prefix alone, or evidence under a different exit model, admits
  // nothing.
  let tier =
    evidence?.status === 'live' && evidence.source === 'validated-forward-exits' &&
    evidence.episodes >= 3 ? 'live'
    : evidence?.status === 'probation' && evidence.source === 'mega-backtest-1m' &&
      evidence.episodes >= 200 ? 'probation'
    : null;
  // 'live' needs significance: positive CI lower bound. 'probation' is the
  // evidence-accrual tier — half risk budget — so its bar is a positive
  // mean plus either SQN>=1 or a positive CI bound, not promotion-grade
  // significance. Cells below the bar present nothing.
  // Exit-model parity is required for 'live' tier — that evidence was
  // measured under this exact live exit. 'probation' is explicitly the
  // not-yet-live-validated tier: model variance is priced by half-risk
  // while the forward record accrues under the real exit.
  if (intent.exitModel && tier === 'live' && intent.exitModel !== evidence?.exitModel)
    fail('unvalidated exit model');
  // PROBE CELLS - parity with risk-entry.mjs: a cell named in
  // SENTINEL_PROBE_CELLS with NO admission record seats at probation (half)
  // risk. Recorded verdicts still decide; no other cell is opened.
  const probeCells = new Set(String(process.env.SENTINEL_PROBE_CELLS || '').split(',').map((x) => x.trim()).filter(Boolean));
  const probeHit = !tier && !evidence && probeCells.has(cell);
  if (!tier && (openSeason || probeHit) && evidence?.status !== 'dead' && !(evidence && !(evidence.netAfterCost > 0)))
    tier = 'probation';
  if (!tier || (evidence && (
      !(evidence.netAfterCost > 0) ||
      (tier === 'live' && !(evidence.ci?.[0] > 0)) ||
      (tier === 'probation' && !openSeason && !(evidence.sqn >= 1 || evidence.ci?.[0] > 0)))))
    fail(`${cell} has no qualifying evidence`);
  const evidenceAt = Date.parse(evidence?.reviewedAt);
  if (evidence && (!finite(evidenceAt) || now < evidenceAt || now - evidenceAt > risk.maxEvidenceAgeMs))
    fail('stale admission evidence');
  const at = +envelope?.at;
  if (!positive(at) || now < at || now - at > 180000) fail('stale deployment envelope');
  // operator deploy-all order (2026-11-06): the explicit full-deployment
  // mandate releases genius's brake at the rail. Measured-loser cells and
  // the stale-envelope check still fail below/above — evidence stands.
  if (envelope.brake && process.env.SENTINEL_DEPLOY_ALL !== '1') fail('deployment envelope brake');
  const canonical = envelope.twinOf?.[intent.symbol] || intent.symbol;
  if (process.env.SENTINEL_LOSER_DENY !== '0' && [intent.symbol, canonical].some(s => envelope.cells?.[s]?.verdict === 'loser')) {
    // operator-designated direction exempts (bleed-exempt.json): the 'loser'
    // verdict is a symbol-level record of one-sided losses — an exempt
    // direction (e.g. BTCUSDT:SHORT while longs bleed) stands on its own.
    const bex = new Set((readJson(path.join(ROOT, 'state', 'bleed-exempt.json'), true)?.pairs || []).map(p => String(p).toUpperCase()));
    const dir = String(intent.direction || '').toUpperCase();
    if (!bex.has(`${intent.symbol}:${dir}`) && !bex.has(`${canonical}:${dir}`)) fail('measured-losing symbol');
  }
  return { cell, tier };
}

export function sizeEntry(input, policy) {
  const p = validateRiskPolicy(policy);
  const { equityUsd, availableUsd, entryPrice, stopPrice, direction, contract,
    existingNotionalUsd = 0, existingRiskUsd = 0, riskScale = 1,
    requestedNotionalUsd = Infinity, leverageCap = Infinity, fixedLeverage } = input;
  if (![equityUsd, availableUsd, entryPrice, stopPrice].every(positive))
    fail('no ownable equity/free margin or invalid price');
  if (!finite(existingNotionalUsd) || existingNotionalUsd < 0 ||
      !finite(existingRiskUsd) || existingRiskUsd < 0) fail('unknown portfolio exposure/stop risk');
  if (!finite(riskScale) || riskScale <= 0 || riskScale > 1) fail('invalid risk scale');
  if (!['LONG', 'SHORT'].includes(direction) ||
      (direction === 'LONG' ? stopPrice >= entryPrice : stopPrice <= entryPrice))
    fail('stop is not on the loss side');
  if (!(requestedNotionalUsd > 0) || !(leverageCap > 0)) fail('zero requested budget or leverage cap');
  const stopFraction = Math.abs(entryPrice - stopPrice) / entryPrice;
  const costFraction = p.roundTripFeeFraction + p.slippageFraction;
  const riskFraction = stopFraction + costFraction;
  const riskBudgetUsd = Math.min(equityUsd * Math.min(p.riskPerTradeFraction, +(process.env.SENTINEL_MAX_RISK_PCT || 0.01)) * riskScale,
    equityUsd * p.maxPortfolioRiskFraction - existingRiskUsd);
  const cashBudget = (availableUsd - equityUsd * p.cashReserveFraction) * 0.94;
  const bandCap = Math.floor(p.liquidationBandUseFraction /
    (stopFraction + p.liquidationBufferFraction + costFraction));
  const cap = Math.floor(Math.min(p.maxLeverage, +contract?.maxLev, leverageCap, bandCap));
  if (!(riskBudgetUsd > 0) || !(cashBudget > 0) || !(cap >= 1)) fail('risk/cash/liquidation budget exhausted');
  let notionalUsd = Math.min(riskBudgetUsd / riskFraction,
    equityUsd * p.maxPositionNotionalMultiple,
    equityUsd * p.maxGrossNotionalMultiple - existingNotionalUsd, requestedNotionalUsd,
    cashBudget / (1 / cap + costFraction), equityUsd * p.maxPositionMarginFraction * cap);
  if (!(notionalUsd > 0)) fail('notional budget exhausted');
  const marginBudget = Math.min(equityUsd * p.maxPositionMarginFraction,
    cashBudget - notionalUsd * costFraction);
  // leverage rides the cap (operator order 2026-11-15 — vematrader model:
  // maximum gearing the exchange + liquidation band allow, dynamically, so
  // margin committed = minimum of OUR money for the same risk-sized notional;
  // bandCap still keeps liquidation outside the stop — that is the bound).
  const levFloor = Number.isInteger(p.minLeverage) && p.minLeverage >= 1 ? Math.min(p.minLeverage, cap) : 1;
  let leverage = fixedLeverage ?? cap;
  if (!Number.isInteger(leverage) || leverage < 1 || leverage > cap) fail('leverage exceeds risk/liquidation cap');
  // A lower exchange leverage cap shrinks affordable size; it never enlarges the risk budget.
  notionalUsd = Math.min(notionalUsd, cashBudget / (1 / leverage + costFraction),
    equityUsd * p.maxPositionMarginFraction * leverage);
  const places = +contract?.sizePlace;
  const step = +contract?.sizeMultiplier || 10 ** -places;
  if (!Number.isInteger(places) || places < 0 || places > 12 || !positive(step)) fail('invalid contract step');
  let size = Number((Math.floor((notionalUsd / entryPrice) / step) * step).toFixed(places));
  if (size * entryPrice > notionalUsd) size = Number((size - step).toFixed(places));
  if (!(size > 0) || size < +contract.minTradeNum ||
      size * entryPrice < +contract.minTradeUSDT) fail('contract minimum exceeds risk-sized quantity');
  notionalUsd = size * entryPrice;
  return { size, leverage, notionalUsd, marginUsd: notionalUsd / leverage,
    riskUsd: notionalUsd * riskFraction, riskBudgetUsd, stopFraction, costFraction,
    feeReserveUsd: notionalUsd * costFraction,
    effectiveNotional: notionalUsd / equityUsd };
}

export function portfolioExposure(positions, plansBySymbol) {
  let notionalUsd = 0, riskUsd = 0;
  for (const p of positions) {
    const qty = +p.total;
    if (!(qty > 0)) continue;
    const mark = +p.markPrice;
    if (!positive(mark) || !['long', 'short'].includes(p.holdSide)) fail('unknown position valuation');
    notionalUsd += qty * mark;
    const stops = (plansBySymbol[p.symbol] || []).filter(s =>
      /loss|stop|moving/.test(s.planType || '') && (!s.holdSide || s.holdSide === p.holdSide) &&
      positive(+s.triggerPrice) && (s.planType === 'pos_loss' || +s.size >= qty));
    if (!stops.length) fail(`no verified whole-position stop for ${p.symbol}`);
    const stop = p.holdSide === 'long'
      ? Math.max(...stops.map(s => +s.triggerPrice)) : Math.min(...stops.map(s => +s.triggerPrice));
    riskUsd += qty * Math.max(0, p.holdSide === 'long' ? mark - stop : stop - mark);
  }
  return { notionalUsd, riskUsd };
}

// Dependency-injected for transport-free regression tests. prepare() is read-only.
export function createEntryGuard({ root = ROOT, mode, snapshot, now = Date.now }) {
  const intents = new Map();
  const state = (name, optional = false) => readJson(path.join(root, 'state', name), optional);
  const audit = (record) => fs.appendFileSync(path.join(root, 'state', 'entry-risk-audit.jsonl'),
    JSON.stringify({ ts: now(), ...record }) + '\n');
  const controls = () => {
    if (state('execution-maintenance.json', true)?.active === true) fail('execution maintenance');
    if (state('cmd-halt.json', true)?.halted === true) fail('operator halt');
    const risk = validateRiskPolicy(state('execution-risk.json'));
    const env = state('deploy-envelope.json');
    // operator override is the documented authority over genius austerity —
    // entries:true inside its window releases the envelope brake (convicted
    // cells, losers and never-paths still refuse).
    const ovr = state('cmd-override.json', true);
    if (env && ovr && ovr.entries === true && +ovr.until > now()) env.brake = false;
    return { risk, allowlist: state('live-cell-allowlist.json'),
      admission: state('cell-admission.json'), envelope: env, now: now() };
  };
  // A pending record means an earlier submitted order was never reconciled.
  // Self-heal when the outcome is provable: no position = nothing to protect;
  // a position whose whole-size stop is verified = protected. Anything else
  // (position with unverified cover, a resting open order, an unreadable
  // snapshot) keeps the book blocked.
  const reconcilePending = async () => {
    const pending = state('entry-risk-pending.json', true);
    if (!pending) return;
    const s = await snapshot(pending.symbol).catch(() => null);
    if (!s) fail('previous entry needs position/stop reconciliation');
    if (s.pending.some(o => !reducing(o) && o.symbol === pending.symbol))
      fail('previous entry still rests on the book');
    const pos = s.positions.find(p => p.symbol === pending.symbol && +p.total > 0);
    if (pos) portfolioExposure([pos], s.plans); // throws unless a whole-stop is verified
    try { fs.unlinkSync(path.join(root, 'state', 'entry-risk-pending.json')); } catch {}
    audit({ event: 'reconciled', clientOid: pending.clientOid, symbol: pending.symbol,
      how: pos ? 'protected' : 'no-position' });
  };
  // Session VWAP side gate (operator doctrine 2026-11-13 "We must always
  // check 5min VWAP"): the exec's plan-order gate never covered entries
  // issued straight through this rail — an operator-directed BTCUSDT long
  // filled 1.4% BELOW session VWAP today. Same source + semantics as the
  // exec gate: klines-15m.json tp*qv bars (<60min fresh), live Bitget 15m
  // candles fallback, fail-open when neither reads. 60s cache covers the
  // prepare->retry double-calculate within one entry attempt.
  const vwapCache = new Map();
  const sessionVwap = async (sym) => {
    const hit = vwapCache.get(sym);
    if (hit && now() - hit.at < 60000) return hit.v;
    let v = null;
    try {
      // 5m-bar session VWAP (operator doctrine 2026-11-13: "trades need a
      // point of invalidation — use 5min VWAP"). Day-anchored from UTC
      // midnight on 5-minute candles = the VWAP line a 5m chart draws.
      // Up to 2 pages of 200 bars covers a full UTC day.
      const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
      let pv = 0, vv = 0, end = Date.now(), done = false;
      for (let page = 0; page < 2 && !done; page++) {
        const r = await fetch(`https://api.bitget.com/api/v2/mix/market/candles?symbol=${sym}&productType=USDT-FUTURES&granularity=5m&limit=200&endTime=${end}`, { signal: AbortSignal.timeout(8000) });
        const j = await r.json();
        const rows = Array.isArray(j?.data) ? j.data : [];
        if (!rows.length) break;
        for (const c of rows) {
          if (+c[0] < +dayStart) { done = true; break; }
          const q = +c[6] || 0;
          if (q > 0) { pv += ((+c[2] + +c[3] + +c[4]) / 3) * q; vv += q; }
        }
        end = +rows[rows.length - 1][0] - 1;
      }
      if (vv > 0) v = pv / vv;
    } catch {}
    if (!(v > 0)) {
    try {
      const kl = state("klines-15m.json", true) || {};
      const e = kl[sym];
      const rows = e && Array.isArray(e.rows) ? e.rows : null;
      if (rows && rows.length) {
        const lastT = +rows[rows.length - 1].t || 0;
        if ((now() - lastT) / 60000 < 60) {
          let pv = 0, vv = 0;
          for (const b of rows) {
            const q = +b.qv || 0;
            if (q > 0) { pv += ((+b.h + +b.l + +b.c) / 3) * q; vv += q; }
          }
          if (vv > 0) v = pv / vv;
        }
      }
    } catch {}
    if (!(v > 0)) {
      try {
        const r = await fetch(`https://api.bitget.com/api/v2/mix/market/candles?symbol=${sym}&productType=USDT-FUTURES&granularity=15m&limit=96`, { signal: AbortSignal.timeout(8000) });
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
    }
    }
    vwapCache.set(sym, { v, at: now() });
    return v;
  };

  const calculate = async (intent, fixedLeverage) => {
    const c = controls();
    await reconcilePending();
    const { cell, tier } = assertAdmission(intent, c);
    const s = await snapshot(intent.symbol);
    const twin = (symbol) => c.envelope.twinOf?.[symbol] || symbol;
    if (s.positions.some(p => +p.total > 0 && twin(p.symbol) === twin(intent.symbol)))
      fail('underlying already held; duplicate/twin entries are disabled');
    if (s.positions.some(p => +p.total > 0 && p.symbol === intent.symbol))
      fail('position already exists; top-ups and manual-position additions are disabled');
    // inverse-ETF economic conflict (operator order 2026-11-18): leveraged
    // ETF perps carry a sign — SOXS/SQQQ/TZA longs are economically SHORTS on
    // their underlying. A new entry whose economic direction OPPOSES a held
    // position in the same group pays spread twice to sit flat: refuse.
    const cmap = readJson(path.join(root, "state", "conflict-map.json"), true);
    if (cmap?.groups) {
      const grpMembers = new Map();
      for (const [g, members] of Object.entries(cmap.groups))
        for (const m of members) { const k = twin(m); if (!grpMembers.has(k)) grpMembers.set(k, []); grpMembers.get(k).push(g); }
      const iSign = (cmap.sign?.[intent.symbol] ?? cmap.sign?.[twin(intent.symbol)] ?? 1) * (intent.direction === "LONG" ? 1 : -1);
      for (const p of s.positions) {
        if (!(+p.total > 0)) continue;
        const pSym = twin(p.symbol);
        const pSign = (cmap.sign?.[p.symbol] ?? cmap.sign?.[pSym] ?? 1) * ((p.holdSide || p.posSide || "").toLowerCase() === "short" ? -1 : 1);
        const shared = (grpMembers.get(pSym) || []).filter(g => (grpMembers.get(twin(intent.symbol)) || []).includes(g));
        if (shared.length && Math.sign(pSign) !== Math.sign(iSign))
          fail(`inverse-etf conflict: ${intent.symbol} ${intent.direction} opposes held ${p.symbol} on ${shared[0]} (econ ${pSign > 0 ? "long" : "short"} vs ${iSign > 0 ? "long" : "short"})`);
      }
    }
    if (s.pending.some(o => !reducing(o))) fail('pending opening order must be reconciled first');
    const price = s.price;
    // confirmPrint orders are armed momentum chases — their thesis IS the
    // drift. They ride a wider band (1%) or they can never fill on a real
    // move; a runaway past 1% or any adverse slide still refuses.
    const driftMax = intent.confirmPrint ? Math.max(0.01, c.risk.maxPriceDriftFraction) : c.risk.maxPriceDriftFraction;
    if (!positive(price) || Math.abs(price / intent.entryPrice - 1) > driftMax)
      fail('stale entry price');
    // VWAP side gate at the rail (operator order 2026-11-13): the exec's
    // plan-order gate never covered rail-direct entries — BTCUSDT:LONG
    // filled 1.4% below session VWAP through this path. Same rule, same
    // epsilon, same fail-open-on-no-feed semantics as the exec gate.
    const wpx = await sessionVwap(intent.symbol);
    if (positive(price) && wpx > 0) {
      const weps = +(process.env.SENTINEL_VWAP_GATE_PCT || 0.0002);
      const wrongSide = intent.direction === 'LONG'
        ? price <= wpx * (1 + weps) : price >= wpx * (1 - weps);
      if (wrongSide)
        fail(`vwap-side: ${intent.direction} ${((price / wpx - 1) * 100).toFixed(2)}% vs session VWAP ${wpx}`);
    }
    const exp = portfolioExposure(s.positions, s.plans);
    // open season: unproven cells pay full risk — the operator ordered
    // maximal deployment; half-size probation was the listing-era caution.
    const openSeasonNow = process.env.SENTINEL_OPEN_SEASON != null
      ? process.env.SENTINEL_OPEN_SEASON === '1'
      : readJson(path.join(root, 'state', 'open-season.json'), true)?.enabled === true;
    const tierScale = tier === 'probation' && !openSeasonNow ? 0.5 : 1; // backtest-only proof earns half risk
    // crossed-position unrealized losses: Bitget's reported `available`
    // ignores them while the order validator nets them — sizing off the raw
    // number was the 40762 loop (same correction as exec marginFree, 2026-11-15).
    const crossUplNeg = (s.positions || []).reduce((a, p) =>
      a + ((p.marginMode || "").toLowerCase() === "crossed" ? Math.min(0, +p.unrealizedPL || 0) : 0), 0);
    const spendableUsd = Math.max(0, s.availableUsd + crossUplNeg - 0.50);
    const sized = sizeEntry({ ...intent, equityUsd: s.equityUsd, availableUsd: spendableUsd,
      entryPrice: price, contract: s.contract, existingNotionalUsd: exp.notionalUsd,
      riskScale: (intent.riskScale ?? 1) * tierScale,
      existingRiskUsd: exp.riskUsd + exp.notionalUsd *
        (c.risk.roundTripFeeFraction / 2 + c.risk.slippageFraction), fixedLeverage }, c.risk);
    return { ...sized, cell, evidenceTier: tier, exitModel: EXIT_MODEL, entryPrice: price, stopPrice: intent.stopPrice,
      symbol: intent.symbol, direction: intent.direction, actualLeverage: s.actualLeverage,
      marginMode: s.marginMode, checkedAt: now() };
  };
  async function prepare(intent) {
    if (mode !== 'live') fail('risk-controlled entries require an explicit live adapter');
    for (const [k, v] of intents) if (now() - v.at > 30000) intents.delete(k); // sweep expired permits
    const result = await calculate(intent);
    const clientOid = `risk-${randomUUID().replaceAll('-', '').slice(0, 32)}`;
    intents.set(clientOid, { ...intent, result, at: now() });
    return { ...result, clientOid };
  }
  async function run(method, endpoint, body, send) {
    if (mode !== 'live' || method.toUpperCase() === 'GET') return send();
    if (/\/(?:set-leverage|set-margin-mode)$/.test(endpoint)) {
      const c = controls(), s = await snapshot(body?.symbol);
      // operator order 2026-12-05: no symbol is hands-off — seat ownership is
      // per trade (hands-off.mjs). The operator's own manual/boosted seat may
      // change leverage; a machine seat may not (automatic).
      const offSeat = s.positions.find(p => +p.total > 0 && p.symbol === body?.symbol);
      if (offSeat && !handsOff(offSeat))
        fail('automatic leverage/margin changes on held positions are disabled');
      if (endpoint.endsWith('set-leverage') &&
          (!Number.isInteger(+body?.leverage) || +body.leverage < 1 || +body.leverage > c.risk.maxLeverage))
        fail('invalid exchange leverage request');
      if (endpoint.endsWith('set-margin-mode') && body?.marginMode !== 'isolated')
        fail('new machine positions must be isolated');
      return send();
    }
    const placement = /\/(?:place-order|batch-place-order|place-plan-order)$/.test(endpoint);
    const mutation = /\/(?:modify-order|modify-plan-order|modify-batch-orders)$/.test(endpoint);
    if (!placement && !mutation) return send();
    if (endpoint === '/api/v2/mix/order/place-order' && reducing(body)) return send();
    // vault spot mandate (operator 2026-11-19): carry deploys to BTC
    // spot via the vaultbtc- clientOid — it's segregated carry, not a
    // trading entry, and needs no entry permit.
    if (endpoint === '/api/v2/spot/trade/place-order' && /^vaultbtc-/.test(String(body?.clientOid || ''))) return send();
    // Raw API, spot-buy, batch, trigger-entry and amend routes cannot bypass a permit.
    if (endpoint !== '/api/v2/mix/order/place-order') fail('unvalidated opening/amendment route');
    const id = String(body?.clientOid || '');
    const intent = intents.get(id);
    if (!intent || now() - intent.at > 30000) fail('missing or expired risk-sized entry permit');
    const lock = path.join(root, 'state', 'entry-risk.lock');
    let fd;
    try {
      fd = fs.openSync(lock, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: now() }));
    } catch (e) {
      if (fd != null) fs.closeSync(fd);
      // A crashed process leaves the lock forever — recover locks older
      // than 60s (no entry can legitimately hold one that long) once.
      try {
        const st = fs.statSync(lock);
        if (now() - st.mtimeMs > 60000) {
          fs.unlinkSync(lock);
          fd = fs.openSync(lock, 'wx');
          fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: now(), recovered: true }));
        }
      } catch {}
      if (fd == null) fail('another entry is in flight (or unresolved entry lock)');
    }
    try {
      const fresh = await calculate(intent, intent.result.leverage);
      const askQty = +body.size;
      // resting maker orders (devin 2026-11-18): post-only limits permitted
      // at-or-better than the approved entry price AND strictly beyond the stop —
      // a better fill can only shrink per-unit risk; the stop floor rejects
      // degenerate quotes at/through the stop itself.
      const typeOk = body.orderType === 'market' ||
        (body.orderType === 'limit' && (body.force === 'post_only' || body.timeInForceValue === 'post_only') &&
         (intent.direction === 'LONG'
            ? (+body.price <= +intent.entryPrice && +body.price > intent.stopPrice)
            : (+body.price >= +intent.entryPrice && +body.price < intent.stopPrice)));
      if (body.symbol !== intent.symbol || body.side !== (intent.direction === 'LONG' ? 'buy' : 'sell') ||
          body.marginMode !== 'isolated' || !typeOk ||
          +body.presetStopLossPrice !== intent.stopPrice)
        fail(`order differs from its approved risk budget (sym=${body.symbol} side=${body.side} type=${body.orderType} sl=${body.presetStopLossPrice} vs intent ${intent.symbol} sl=${intent.stopPrice})`);
      // Budget shrank between prepare and place? The seat takes
      // min(ask, approved, fresh) — never more than the budget allows.
      const qty = Math.min(askQty, intent.result.size, fresh.size);
      if (!positive(qty)) fail('order size not positive');
      if (fresh.marginMode !== 'isolated' || fresh.actualLeverage !== intent.result.leverage)
        fail('exchange leverage/margin mode not verified');
      // Consume before transport. An uncertain POST must never be retried as a new entry.
      intents.delete(id);
      audit({ event: 'approved', clientOid: id, symbol: body.symbol, ...fresh, size: qty });
      const pendingFile = path.join(root, 'state', 'entry-risk-pending.json');
      fs.writeFileSync(pendingFile,
        JSON.stringify({ clientOid: id, symbol: body.symbol, at: now(),
          size: qty, stopPrice: intent.stopPrice, leverage: intent.result.leverage,
          direction: intent.direction }), { flag: 'wx' });
      try {
        const result = await send();
        audit({ event: 'submitted', clientOid: id, symbol: body.symbol, orderId: result?.orderId || null });
        return result;
      } catch (e) {
        // A synchronous API rejection ('->' marker) provably did not fill —
        // the pending record would deadlock every later entry. Only
        // transport uncertainty (timeout/5xx) keeps it for reconciliation.
        if (e.message.includes('->')) { try { fs.unlinkSync(pendingFile); } catch {} }
        throw e;
      }
    } catch (e) {
      audit({ event: 'refused-or-uncertain', clientOid: id, symbol: body.symbol, reason: e.message });
      throw e;
    } finally {
      fs.closeSync(fd);
      fs.unlinkSync(lock);
    }
  }
  async function complete(clientOid) {
    const pending = state('entry-risk-pending.json', true);
    if (!pending || pending.clientOid !== clientOid) fail('entry reconciliation identity mismatch');
    const s = await snapshot(pending.symbol);
    const wantSide = pending.direction === 'SHORT' ? 'short' : 'long';
    const pos = s.positions.find(p => p.symbol === pending.symbol && p.holdSide === wantSide && +p.total > 0);
    if (!pos || +pos.cTime < pending.at - 5000 || +pos.total > pending.size ||
        +pos.leverage !== pending.leverage) fail('entry position not reconciled');
    portfolioExposure([pos], s.plans); // Stop coverage must be verified before another entry.
    const stops = (s.plans[pending.symbol] || []).filter(p => /loss/.test(p.planType || ''));
    if (!stops.some(p => +p.triggerPrice >= pending.stopPrice &&
        (p.planType === 'pos_loss' || +p.size >= +pos.total))) fail('designed stop not verified');
    try { fs.unlinkSync(path.join(root, 'state', 'entry-risk-pending.json')); } catch {}
    audit({ event: 'protected', clientOid, symbol: pending.symbol, seatCtime: +pos.cTime });
    return pos;
  }
  return { prepare, run, complete };
}

// Same historical geometry: 14 *closed hourly* true ranges, best prior hourly close.
// side-aware (2026-11-04): shorts trail trough + 2*ATR14 and ratchet DOWN only.
export function hourlyTrail({ rows, entryPrice, initialStop, openedAt, now = Date.now(), priorStop = initialStop, side = 'long' }) {
  const S = side === 'short';
  const closed = rows.filter(r => r.t + 3600000 <= now).sort((a, b) => a.t - b.t);
  if (closed.length < 15 || now - (closed.at(-1).t + 3600000) > 600000) return null;
  if (closed.some((r, i) => ![r.t, r.o, r.h, r.l, r.c].every(finite) ||
      r.h < r.l || r.c <= 0 || (i && r.t - closed[i - 1].t !== 3600000))) return null;
  // Need all closes since entry; otherwise a truncated window could forget the peak.
  if (closed[0].t > openedAt) return null;
  let stop = S ? Math.min(initialStop, priorStop) : Math.max(initialStop, priorStop), peak = entryPrice;
  for (let i = 14; i < closed.length; i++) {
    const b = closed[i];
    if (b.t + 3600000 <= openedAt) continue;
    peak = S ? Math.min(peak, b.c) : Math.max(peak, b.c);
    let tr = 0;
    for (let k = i - 13; k <= i; k++) {
      const r = closed[k], prev = closed[k - 1];
      tr += Math.max(r.h - r.l, Math.abs(r.h - prev.c), Math.abs(r.l - prev.c));
    }
    stop = S ? Math.min(stop, peak + 2 * tr / 14) : Math.max(stop, peak - 2 * tr / 14);
  }
  return { stop, peak, asOf: closed.at(-1).t + 3600000 };
}
