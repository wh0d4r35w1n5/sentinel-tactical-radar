// sentinel-demo-armor v5 — demo-book seat manager:
//  FAST 5s:  noise-aware red cull + press-mode + breakeven/trailing stop mgmt
//  SLOW 30s: exactly TP_RUNGS (5) TP rungs per seat (reconciled), stop backstop
// Doctrine (operator 2026-11-24): no laggards, fees paid ASAP, seats moved
// to breakeven zero-risk ASAP, trailing stops bank the max, realized PnL
// rises as fast as possible on every open trade.
import '/opt/sentinel/scripts/load-env.mjs';
import { makeExchange } from '/opt/sentinel/scripts/exchange/index.mjs';
import { btcDirection } from '/opt/sentinel/scripts/one-side.mjs';
import { machineProof, pinMachineSeat, isBoosted } from '/opt/sentinel/scripts/hands-off.mjs';
import fs from 'fs';

const EXCHANGE = process.env.SENTINEL_EXCHANGE || 'bybit';
const TAG = process.env.ARMOR_TAG || '';
const X = makeExchange({ ...process.env, SENTINEL_EXEC: process.env.ARMOR_EXEC || 'demo', SENTINEL_EXCHANGE: EXCHANGE });
const STOP_PCT = +(process.env.ARMOR_STOP_PCT || 2.5) / 100;
const RED_CULL_USD = +(process.env.ARMOR_RED_CULL_USD || 0.15);
const RED_CULL_PCT = +(process.env.ARMOR_RED_CULL_PCT || 0.0015);
const DEAD_MIN = +(process.env.ARMOR_DEAD_MIN || 12); // dead weight can't waste seats — operator order 2026-11-26
const BIG_DEAD_MIN = +(process.env.ARMOR_BIG_DEAD_MIN || 45); // exec seats get a longer dead clock — structure trades need time, dead weight still dies
const CULL_CAP_PCT = +(process.env.ARMOR_CULL_CAP_PCT || 0.003); // cap ATR-wide cull floors — unbounded ATR floors cost -$0.45+ per cull
// exec-managed seats are risk-sized (~$500-2500 notional vs deploy-loop's
// $50-100) with their own structure stops + exit machinery — armor's
// noise-seat rules must not touch them (the 12min dead-cull killed an exec
// seat 7min after entry at -$7.9 on 2026-11-26).
const EXEC_SEAT_MIN = +(process.env.ARMOR_EXEC_SEAT_MIN || 300);
const ARM_PCT = +(process.env.ARMOR_ARM_PCT || 0.0022); // BE-arm at +0.22% — converts -$0.30 culls into +$0.15 BE-locked scratches
const PRESS_UPL = +(process.env.ARMOR_PRESS_UPL || 0.25);
const PRESS_FRAC = +(process.env.ARMOR_PRESS_FRAC || 0.5);
const PRESS_MAKER = process.env.ARMOR_PRESS_MAKER === '1';
const FEE_RT = +(process.env.ARMOR_FEE_RT || 0.0012);   // round-trip fee ~0.12% notional
const BE_BUF = +(process.env.ARMOR_BE_BUF || 0.0015);   // stop placed entry*(1+buf) — net-of-fee breakeven
const TRAIL_PCT = +(process.env.ARMOR_TRAIL_PCT || 0.005); // trail giveback 0.5% of price
const LOCK_BUF = +(process.env.ARMOR_LOCK_BUF || 0.0004); // ratchet floor sits this far under a passed rung
const TP_RUNGS = +(process.env.ARMOR_TP_RUNGS || 6);
// OPERATOR ORDER 2026-12-07 — six staggered targets, ONE fixed stop, set at
// entry and never touched: no trailing, no breakeven, no ratchet, no skims.
// ARMOR_FIXED_EXITS=0 restores the old adaptive armour.
const FIXED_EXITS = process.env.ARMOR_FIXED_EXITS !== '0';
const BANK_FRAC = +(process.env.ARMOR_BANK_FRAC || 0.5); // legacy compat (unused post-PATCH27)
// PATCH27 — ratchet-skim profit engine (operator order 2026-11-29 —
// "improve taking profit intelligence by 1000x"). One-shot giveback-bank
// banked once at 50%-of-peak then never again — re-rallies, tiered peaks,
// stalls all round-tripped unbanked. Now every peak prints a ratcheting
// floor that only rises; touching a floor banks a tier-scaled slice; the
// engine re-arms only when the peak extends SKIM_REARM past the last
// banked peak. Stall-time tightens the floor toward the peak — stalled
// winners get skimmed harder, extending runners ride loose.
//   [minPeakUpl$, floorFracOfPeak, closeFrac]
const SKIM_TIERS = [
  [2.50, 0.62, 0.50],  // monster peak: bank half at 62% floor
  [1.20, 0.68, 0.35],
  [0.60, 0.72, 0.30],
  [0.30, 0.75, 0.25],
];
const SKIM_STALL_MS = +(process.env.ARMOR_SKIM_STALL_MS || 240e3); // grace before decay starts
const SKIM_DECAY = +(process.env.ARMOR_SKIM_DECAY || 0.05);        // floor += this per stalled minute
const SKIM_REARM = +(process.env.ARMOR_SKIM_REARM || 1.15);        // re-arm needs peak*this past banked peak
const SKIM_MIN_PROFIT = +(process.env.ARMOR_SKIM_MIN_PROFIT || 0.05); // slice's realized must beat fees+this
// PATCH22 — equity-curve rules (operator order 2026-11-28):
//   ATH bank: new account high -> bank a slice of every green seat
//   ATL recovery: equity < seed -> emergency mode (tighter bank, earlier press)
//   auto-rearm: equity back >= seed -> normal mode, no manual intervention
const ATH_STEP = +(process.env.ARMOR_ATH_STEP || 1.0);    // new high must clear last banked peak by this to refire
const ATH_UPL = +(process.env.ARMOR_ATH_UPL || 0.30);     // seat must be up this much to contribute
const ATH_FRAC = +(process.env.ARMOR_ATH_FRAC || 0.25);   // close this fraction of each green seat
const REC_BANK_MIN = +(process.env.ARMOR_REC_BANK_MIN || 0.30);  // recovery-mode bank arms earlier
const REC_BANK_KEEP = +(process.env.ARMOR_REC_BANK_KEEP || 0.40); // and tolerates less giveback
const REC_PRESS_UPL = +(process.env.ARMOR_REC_PRESS_UPL || 0.15); // presses earlier too
const HEAT_MAX = +(process.env.ARMOR_HEAT_MAX_PCT || 0.10); // total open-risk <= 10% equity (Tharp cluster cap)
const HEAT_OVERSHOOT = +(process.env.ARMOR_HEAT_OVERSHOOT || 1.25); // governor only culls past cap×overshoot — borderline breaches self-resolve as BE arms (PATCH31)
const MIN_HOLD_MS = +(process.env.ARMOR_MIN_HOLD_MS || 0);  // PATCH29 — seats held this long before churn-culls (claude c=122)
const CLUSTER_MAX = +(process.env.ARMOR_CLUSTER_MAX || 2);  // seats per beta class
const BETA = { // demo-universe cluster map — shorts+longs of one factor are one bet
  L1: ['SOL','UNI','ETH','BTC','ADA','LINK','NEAR','TRX','DOT','AVAX','BCH','LTC','XRP','BNB','SEI','TAO','SUI','APT','ARB','OP','INJ','FIL','AAVE','GALA','ATOM'],
  MEME: ['PEPE','DOGE','SHIB','WIF','PUMP','WLFI','BONK','FLOKI'],
  EQUITY: ['COIN','META','AMZN','AAPL','MSFT','GOOGL','NVDA','AMD','MRVL','CRCL','HOOD','TSLA','PLTR','MSTR','SNDK','WDC','MU','NFLX','DELL','SMCI','ORCL','TTWO'],
  INDEX: ['SP500','KORU','SAMSUNG','SKHY','SPY','QQQ','SOXL','SOXS','SQQQ','MSPU','MSTU','SSPC','NVDL','TSLL'],
  CMDTY: ['BZ','XAU','XAG','XAUT','PAXG','WTI','OIL','NG'],
};
// unclassified → its own class, not a shared 'OTHER' bucket: on the bybit
// book ~450 names would pile into ONE OTHER class capped at 2 seats and the
// governor massacred any diversified book the deployer built (8 GOV-CULLs
// in 3min verified 2026-11-29). Per-symbol class means the cap binds real
// correlated families (SEMI/EQUITY/L1/MEME), never "everything else".
const betaOf = (sym) => { const b = sym.replace(/USDT$/, ''); for (const [k, arr] of Object.entries(BETA)) if (arr.includes(b)) return k; return 'U:' + b; };
const EQP_FILE = process.env.ARMOR_EQP_FILE || '/opt/sentinel/state/equity-peak-demo.json';     // exec publishes lastEq every cycle
const RFX_FILE = process.env.ARMOR_RFX_FILE || '/opt/sentinel/state/aud-base.json';  // {equity} = real baseline at reset        // {seed_usd} set at round reset
const eqOf = (o) => +o?.lastEq || +o?.equityUsd || +o?.futures?.equityUsd || +o?.equity || 0; // live wealth-live.json carries futures.equityUsd
const RMODE_FILE = `/opt/sentinel/state/round-mode${TAG}.json`;   // flag other lanes can read
// ATR-scaled ladder: distances in 15m-ATR units, front-loaded sizing so
// realized PnL banks early and the tail rides the trail. Mults tuned so
// rung1 ~= 4x ATR15m (~0.5-1.2% on alts, ~0.15% BTC) — never dust.
const RUNG_MULTS = [4, 7, 10, 15, 20, 28, 38, 52, 70];
// excursion-fit bands: replaces ATR-mult ladder — unreachable by any
// observed winner (max MFE +1.64% vs rung1 +1.6-2.8%)
// PATCH20 (FX02 payoff-floor >=1.5): weighted-mean TP distance was ~1.22%
// vs ~2.5% stop = 0.49x payoff — the dust-harvesting leak. Scaled to ~3.7%
// mean (1.46x stop); BE-arm at +0.22% still scratches non-runners.
// PATCH24 — front rung at the modal excursion: winners' p25 MFE is +0.48%
// while rung1 sat at +0.8% — most wins banked NOTHING. Bands now start at
// +0.25% (banks ~15% of seat at the modal peak) and still reach +8.1% for
// real runners. Weighted mean ~2.15% vs 1% stop = 2.15x payoff (>=1.5 floor).
// PATCH46 (operator 2026-12-06) — 5 rungs, not 9. Weighted-mean exit is
// ~1.94% at ATR scale 1.0 (~1.55x a 1.25% seat stop) versus ~2.15% for the
// 9-rung ladder, with 4 fewer plan orders and no cancel-batch overflow
// (>8 orderIds partial-fails). 50% of the seat banks by +1.2%; the 4.5%
// tail rides the trail. Bands are ATR-scaled x0.6-1.8 and floored at
// round-trip fee + 2 spreads, so a quiet name never quotes a fee-dust rung.
const RUNG_BANDS = [0.005, 0.010, 0.016, 0.024, 0.034, 0.048];
const RUNG_W = [0.22, 0.20, 0.18, 0.16, 0.14, 0.10]; // six rungs (sum 1.0): front-loaded hit-rate, tail left to run
const ATR_CACHE = new Map(); // sym -> {t, atrPct}
const STATE = `/opt/sentinel/state/demo-armor-v5${TAG}.json`;
const log = (...a) => console.log(new Date().toISOString(), ...a);

const cm = await X.contractMap();
try { if (X.getPosMode && X.setPosMode) X.setPosMode(await X.getPosMode('BTCUSDT')); } catch {}
const stepOf = (s) => +(cm[s]?.qtyStep ?? cm[s]?.sizeMultiplier ?? 0.001);
const floorQ = (s, q) => +(Math.floor(q / stepOf(s)) * stepOf(s)).toFixed(8);
const pxOf = (s, v) => +(+v).toFixed(cm[s]?.pricePlace ?? 6); // trigger prices must align to the symbol's tick or Bitget 40808s
const loadState = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { peak: {}, be: {} }; } };
const saveState = (o) => { try { fs.writeFileSync(STATE, JSON.stringify(o)); } catch {} };
const PRESS_FILE = `/opt/sentinel/state/demo-armor-press${TAG}.json`;
const LEDGER_FILE = process.env.ARMOR_LEDGER || '/opt/sentinel/api/live-ledger.demo-bybit.json';
const loadPress = () => { try { return JSON.parse(fs.readFileSync(PRESS_FILE, 'utf8')); } catch { return {}; } };
const savePress = (o) => { try { fs.writeFileSync(PRESS_FILE, JSON.stringify(o)); } catch {} };
const belowBreakeven = () => {
  try { return (+JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8')).epochNetUsd || 0) < 0; }
  catch { return false; }
};

// spread cache — a seat can't be culled for less than its own spread cost,
// else we churn paying spread forever (the -A$35 leak). Refresh 60s.
let SPREADS = {}; let SPREAD_T = 0;
async function refreshSpreads() {
  if (Date.now() - SPREAD_T < 60000) return;
  SPREAD_T = Date.now();
  try {
    const m = {};
    if (EXCHANGE === 'bitget') {
      const r = await fetch('https://api.bitget.com/api/v2/mix/market/tickers?productType=USDT-FUTURES', { headers: { paptrading: '1' }, signal: AbortSignal.timeout(15000) });
      const j = await r.json();
      for (const t of j.data || []) {
        const bid = +t.bidPr, ask = +t.askPr, mid = (+t.lastPr || (bid + ask) / 2);
        if (mid > 0 && ask > bid) m[t.symbol] = (ask - bid) / mid;
      }
    } else {
      const r = await fetch('https://api.bybit.com/v5/market/tickers?category=linear', { signal: AbortSignal.timeout(15000) });
      const j = await r.json();
      for (const t of j.result?.list || []) {
        const bid = +t.bid1Price, ask = +t.ask1Price, mid = (bid + ask) / 2;
        if (mid > 0 && ask > bid) m[t.symbol] = (ask - bid) / mid;
      }
    }
    SPREADS = m;
  } catch {}
}
const spreadOf = (s) => SPREADS[s] || 0;
// Fee-floor doctrine (PATCH26, operator order 2026-11-29 — "lock it in forever"):
// no take-profit rung may sit below net break-even = round-trip fee + both-side
// spread + margin. The 28s BTC flip (+0.044% gross, -0.045 net) is the leak this
// kills — exits under this floor convert winners into fee losses.
const TP_FEE_FLOOR = (s) => FEE_RT + 2 * spreadOf(s) + 0.0004;
const FLIP_CONFIRM_MS = +(process.env.ARMOR_FLIP_CONFIRM_MS || 120e3); // new dir must hold this long before the contra book dies
// REGIME GATE (operator order 2026-12-02 — PERMANENT UNTIL REMOVED):
// press/pyramid adds are entries too. On flat tape the armor continues all
// protective management (culls/stops/rungs/skim/trail) but may not add new
// exposure. Fail-CLOSED when the tape read is stale/missing.
const REGIME_R1H = +(process.env.SENTINEL_REGIME_R1H_PCT || 0.8);
const REGIME_R4H = +(process.env.SENTINEL_REGIME_R4H_PCT || 1.2);
const regimeFlat = () => {
  try {
    const d = JSON.parse(fs.readFileSync('/opt/sentinel/state/klines-1h.json', 'utf8'));
    const cl = (x) => d?.[x]?.payload?.closes || [];
    const mag = (c, n) => c.length > n ? Math.abs((c[c.length - 1] / c[c.length - 1 - n] - 1) * 100) : 0;
    const bat = +d?.BTCUSDT?.at || 0;
    if (!bat || Date.now() - bat > 10 * 60e3) return true;
    return !(mag(cl('BTCUSDT'), 1) >= REGIME_R1H || mag(cl('BTCUSDT'), 4) >= REGIME_R4H
      || mag(cl('ETHUSDT'), 1) >= REGIME_R1H * 1.25 || mag(cl('ETHUSDT'), 4) >= REGIME_R4H * 1.25);
  } catch { return true; }
};
const seatSideOf = (p) => { const s = String(p.holdSide || p.side || '').toLowerCase(); return s === 'sell' || s === 'short' ? 'short' : 'long'; };

// PATCH33 manual-seat exemption (operator order 2026-11-29 — "turn off all
// management for manually placed trades"; extends the exec's MANUAL-ZERO-
// CONTACT contract 2026-10-19 to the armor): a seat is machine-managed only
// when its own opens prove enterPointSource 'api' — via machine-seats.json
// (persistent, seat+cTime scoped) or a live fills check. manual-book.json
// syms are always manual. Unproven = manual = ZERO exchange writes: no culls,
// no BE-arm, no trail, no skim, no press, no flip-kill, no governor
// eligibility, no SL/TP orders. A display-only rung plan (armed:false) is still
// published for the speedo — it is never sent to the venue.
// operator order 2026-12-05: manual-book.json is retired and never read.
const MACHINE_SEATS = '/opt/sentinel/state/machine-seats.json';
// Operator 2026-12-07 — a FRESH api fill on an EXISTING position proves machine
// ownership (an instant ⚡ or a lane add lands on an older seat, so the ±2s
// own-open rule never matches). Proven seats get the full stack — 5 rungs, BE,
// trail — instead of sitting hands-off. 0 disables.
const PROOF_ADD_MS = Math.max(0, +(process.env.ARMOR_PROOF_ADD_MS ?? 6 * 3600e3));
// Operator 2026-12-07 — adoption hold floor: a seat the armor starts managing
// (one adopted mid-life by the fresh-fill proof, or a lane's own brand-new
// entry) gets this long before the churn-culls (red / dead / heat) may touch
// it, so the 5 rungs, the BE arm and the trail have time to run. Stops, BE,
// trail, skim, flip-kill and the governor still fire from cycle one.
const ADOPT_HOLD_MS = Math.max(0, +(process.env.ARMOR_ADOPT_HOLD_MS ?? 15 * 60e3));
// The freshest api open fill that can prove this seat (same symbol + side, at
// or after its cTime). Its SIZE is what separates the two cases: a fill that
// accounts for the whole seat opened it ("own opening fill"), a smaller one
// added to a position that already existed ("adopted mid-life"). cTime cannot
// answer this — Bybit keeps a symbol's first-ever position cTime, so a seat
// opened today on an old symbol still reports an October cTime.
function proofFill(fills, p, side) {
  const ct = +p.cTime || 0;
  let best = null, bestTs = Infinity;
  for (const f of fills || []) {
    if (!f || String(f.symbol).toUpperCase() !== String(p.symbol).toUpperCase()) continue;
    if (String(f.tradeSide || '').toLowerCase() !== 'open') continue;
    if (seatSideOf(f) !== side) continue;
    if (String(f.enterPointSource || '').toLowerCase() !== 'api') continue;
    const ts = +(f.cTime || f.ts || 0);
    if (ts > ct && ts < bestTs) { best = f; bestTs = ts; }
  }
  return best;
}
async function manualSeats(posAll) {
  const manual = new Set();
  const kind = new Map(); // key -> how the seat was proved (for MANAGE-START)
  let mseats = {};
  try { mseats = JSON.parse(fs.readFileSync(MACHINE_SEATS, 'utf8')) || {}; } catch {}
  let fills = [];
  if (posAll.length) { try { fills = (await X.getFills({ limit: 100 })) || []; } catch {} }
  for (const p of posAll) {
    const side = seatSideOf(p), key = `${p.symbol}:${side}`;
    // ONE shared rule (hands-off.mjs machineProof): the seat's OWN opens,
    // same side, ±2s of its cTime, all api — plus, for this demo book only, a
    // FRESH same-side api open fill on the existing seat (PROOF_ADD_MS). The
    // local rule proved any open on the symbol (side-blind) — the MSTR burn:
    // a manual LONG pinned by a machine api SHORT fill a second later, live.
    if (isBoosted(p)) { manual.add(key); continue; } // voucher seat is his
    const proof = machineProof(p, { seats: mseats, fills, freshAdd: PROOF_ADD_MS });
    if (proof === 'fills' || proof === 'seat' || proof === 'fresh') {
      const f = proof === 'fresh' ? proofFill(fills, p, side) : null;
      const fillQty = +(f?.baseVolume ?? f?.size ?? 0);
      const own = proof === 'fills' || (f && fillQty > 0 && fillQty >= (+p.total || 0) * 0.99);
      kind.set(key, proof === 'seat' ? 'adopted (operator pin)'
        : own ? 'own opening fill'
          : 'adopted mid-life (fresh add)');
      pinMachineSeat(p, fills, undefined, { freshAdd: PROOF_ADD_MS });
      continue;
    }
    manual.add(key); // unproven provenance → hands off
  }
  return { manual, kind };
}

async function fastCycle() {
  await refreshSpreads();
  const st = loadState();
  const press = loadPress();
  const pressing = belowBreakeven() || +(process.env.ARMOR_PRESS_ALWAYS || 1); // clickfunnels double-down, operator order
  const regFlat = regimeFlat();
  const posAll = (await X.getPos()).filter((p) => +p.total > 0);
  const { manual: _manual, kind: _proofKind } = await manualSeats(posAll);
  const pos = posAll.filter(p => !_manual.has(`${p.symbol}:${seatSideOf(p)}`));
  if (posAll.length !== pos.length && (st._manN !== posAll.length - pos.length)) { st._manN = posAll.length - pos.length; log('manual-hold', posAll.length - pos.length, 'seat(s) exempt:', posAll.filter(p => _manual.has(`${p.symbol}:${seatSideOf(p)}`)).map(p => p.symbol).join(',')); }
  // PATCH32 flip-kill — BTC calls the book's direction (operator order
  // 2026-11-29: "if thesis is invalidated we don't hold onto dogshit — on
  // mass"). Once the committed direction has held >= FLIP_CONFIRM_MS, every
  // contra seat dies regardless of P&L. A thesis event, not churn — bypasses
  // min-hold; seats closed here are removed from `pos` so downstream culls
  // never see a dying seat.
  try {
    const { dir, sinceMs } = await btcDirection(X);
    if (process.env.ARMOR_FLIP_KILL !== '0' && dir && Date.now() - sinceMs >= FLIP_CONFIRM_MS) {
      // PATCH34 red-only flip-kill (devin decision 2026-11-30, operator
      // delegated "you decide - zerotouch"): doctrine kills dogshit, and a
      // green seat is not dogshit. Mass-culling winners converted unrealized
      // profit into fee churn, fed streak-breaker trips, zeroed kelly and
      // emptied the board (11-seat cull -> 6 losers -> kelly $3.46 ->
      // mandate stood down). Contra seats with upl >= 0 now ride — the full
      // armor stack (SL, rungs, skim, bank, trail) still manages them; a
      // real flip exits them at profit via trail, a whipsaw keeps the seat.
      // ARMOR_FLIP_RED_ONLY=0 restores mass-cull. Demo lanes only.
      const FLIP_RED_ONLY = process.env.ARMOR_FLIP_RED_ONLY !== '0';
      if (!FIXED_EXITS) for (const p of pos.slice()) {
        if (seatSideOf(p) === dir) continue;
        const _upl = +p.unrealizedPL || +p.upl || 0;
        if (FLIP_RED_ONLY && _upl >= 0) { continue; }
        try {
          const r = await X.closePosition(p.symbol, p.holdSide || p.side);
          if (r && r.ok === false) { log('flip-defer', p.symbol, (r.error || 'unconfirmed').slice(0, 60)); continue; }
          log('FLIP-CULL', p.symbol, seatSideOf(p), 'book', dir, 'upl', (+p.unrealizedPL || +p.upl || 0).toFixed(2));
          const _i = pos.indexOf(p); if (_i >= 0) pos.splice(_i, 1);
        } catch (e) { log('flip-fail', p.symbol, e.message.slice(0, 60)); }
      }
    }
  } catch {}
  // PATCH23 heat+cluster governor — portfolio invariants the armor enforces
  // post-entry: total stop-risk <= HEAT_MAX of equity; <= CLUSTER_MAX seats
  // per beta class. Violations cull the worst-upl seat in the offender set.
  try {
    const eqp0 = JSON.parse(fs.readFileSync(EQP_FILE, 'utf8'));
    const eq0 = eqOf(eqp0);
    // PATCH30 — real risk, not assumed risk: a BE-armed seat's stop sits at
    // entry+buffer so it carries ~zero heat. Charging every seat full
    // STOP_PCT made 100% deployment structurally impossible (deploy →
    // heat-trip → cull → refill churn loop, verified 2026-11-29 GOV-CULL
    // spam). And victims must respect the min-hold — a heat breach gets
    // handled by the oldest eligible seat, or logged and waited out if the
    // whole book is young.
    const riskOf = (p) => st.be?.[`${p.symbol}:${p.side}`] ? 0
      : Math.abs((+p.total || 0) * (+p.markPrice || 0)) * STOP_PCT;
    const release = async (victim, why) => {
      if (FIXED_EXITS) return; // fixed-exit mode: only the 6 TPs or the SL may close a seat
      try {
        const r = await X.closePosition(victim.symbol, victim.holdSide || victim.side);
        if (r && r.ok === false) { log('gov-cull-defer', victim.symbol, why, (r.error || 'unconfirmed').slice(0, 60)); return; }
        pos.splice(pos.indexOf(victim), 1);
        log('GOV-CULL', victim.symbol, why, 'upl', (+victim.unrealizedPL || 0).toFixed(2));
      } catch (e) { log('gov-cull-fail', victim.symbol, e.message.slice(0, 50)); }
    };
    const eligible = () => pos.filter((x) => {
      const k = `${x.symbol}:${x.side}`;
      return Date.now() - (st.seen?.[k] || 0) >= MIN_HOLD_MS;
    });
    // PATCH31 — publish live heat so the deploy-loop gates on the risk
    // budget instead of feeding the governor victims (verified 2026-11-29:
    // deploy→GOV-CULL→refill oscillation booking close-fee slices ~3s).
    const heat = pos.reduce((a, x) => a + riskOf(x), 0);
    try { fs.writeFileSync(`/opt/sentinel/state/heat${TAG}.json`, JSON.stringify({ heatPct: eq0 > 0 ? +(heat / eq0).toFixed(4) : null, heatUsd: +heat.toFixed(2), eq: eq0, seats: pos.length, ts: Date.now() })); } catch {}
    if (eq0 > 0) {
      let heatLeft = heat;
      // overshoot hysteresis: borderline breaches self-resolve as BE arms;
      // the governor is a backstop for true pile-ups, not a border patrol.
      while (heatLeft > eq0 * HEAT_MAX * HEAT_OVERSHOOT && pos.length) {
        const pool = eligible();
        if (!pool.length) { log('GOV-WAIT heat', (heatLeft / eq0 * 100).toFixed(1) + '%>' + (HEAT_MAX * HEAT_OVERSHOOT * 100) + '% — all seats in hold'); break; }
        const worst = pool.reduce((a, b) => (+a.unrealizedPL || 0) <= (+b.unrealizedPL || 0) ? a : b);
        heatLeft -= riskOf(worst);
        await release(worst, 'heat ' + (heatLeft / eq0 * 100).toFixed(1) + '%>' + (HEAT_MAX * HEAT_OVERSHOOT * 100) + '%');
      }
    }
    const byBeta = {};
    for (const x of pos) (byBeta[betaOf(x.symbol)] ||= []).push(x);
    for (const [cls, arr] of Object.entries(byBeta)) {
      while (arr.length > CLUSTER_MAX) {
        const worst = arr.reduce((a, b) => (+a.unrealizedPL || 0) <= (+b.unrealizedPL || 0) ? a : b);
        arr.splice(arr.indexOf(worst), 1);
        await release(worst, 'cluster ' + cls + ' >' + CLUSTER_MAX);
      }
    }
  } catch (e) { log('gov-fail', e.message.slice(0, 60)); }

  let dirty = false;
  for (const p of pos) {
    const mark = +p.markPrice, qty = +p.total || +p.size || 0, side = p.side; // bybit rows carry size; total can be 0
    const entry = +p.openPriceAvg || mark;
    const upl = +p.unrealizedPL || 0;
    const sgn = side === 'long' ? 1 : -1;
    const notional = qty * mark;
    const key = `${p.symbol}:${side}`;
    const _ga = (() => { try { return JSON.parse(fs.readFileSync('/opt/sentinel/state/grid-active.demo.json', 'utf8')); } catch { return null; } })();
    if (_ga && _ga.active && p.symbol === _ga.sym) continue; // grid owns its seats' lifecycle
    const bigSeat = notional > EXEC_SEAT_MIN; // exec-sized seat — scaled management, not a free pass
    const deadMs = (bigSeat ? BIG_DEAD_MIN : DEAD_MIN) * 60e3;
    // PATCH19 — absolute cap on the red floor: a $2,301 seat's floor
    // was $6.90 (notional-scaled) so it bled -$7.57 before dying. A seat
    // dies at a bounded loss regardless of size (env ARMOR_CULL_ABS_USD).
    // PATCH19b — cap = 1R (~1% equity $6.5): a flat $2 floor kills
    // proven-tier >$1k seats at birth (entry cost ~0.2% = -$3 on $1.3k).
    const cullAt = Math.min(Math.max(RED_CULL_USD, notional * Math.max(RED_CULL_PCT, Math.min(0.75 * ((ATR_CACHE.get(p.symbol) || {}).atrPct || 0.003), CULL_CAP_PCT)), notional * spreadOf(p.symbol) * 0.6), +(process.env.ARMOR_CULL_ABS_USD || 6.5));

    // close first — on bybit reduceOnly fires regardless of armed plans and
    // the plans die with the seat. Cancelling plans BEFORE a ghosted close
    // strips a still-open seat's protection. Only Bitget's close-positions
    // semantic actually needs plan-free (40757) — sweep on that reject.
    const freeAndClose = async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const r = await X.closePosition(p.symbol, p.holdSide || side);
          if (r && r.ok === false) { log('free-close-defer', p.symbol, (r.error || 'unconfirmed').slice(0, 60)); }
          return;
        } catch (e) {
          if (!/40757/.test(e.message || '') || attempt === 2) throw e;
          const plans = await X.getPlans(p.symbol).catch(() => []);
          const byType = {};
          for (const o of (plans || [])) { const t = o.planType || o.orderType; if (t && o.orderId) (byType[t] ||= []).push(o.orderId); }
          for (const [t, ids] of Object.entries(byType)) { try { await X.cancelPlanOrders(p.symbol, t, ids); } catch {} }
        }
      }
    };

    // PATCH29 — minimum hold (claude c=122, operator order 2026-11-29):
    //    seats live MIN_HOLD_MS before churn-culls may touch them. The
    //    minute-scale bleed (33 fills/6min, -A$7.02 at 70% fees) was
    //    fill→red-flicker→cull→refill; a hold floor makes that loop
    //    impossible. Stops/BE/trails/governor still fire — only the
    //    churn-kills wait out the hold.
    const firstSight = !(st.seen && st.seen[key]);
    const born = ((st.seen ||= {})[key] ||= Date.now());
    const holdMs = Math.max(MIN_HOLD_MS, ADOPT_HOLD_MS);
    const young = Date.now() - born < holdMs;
    if (firstSight) log('MANAGE-START', p.symbol, side, _proofKind.get(key) || 'own opening fill', 'churn-cull floor', Math.round(holdMs / 60e3) + 'm');

    // 1) noise-aware red cull — laggards die fast but must PERSIST red
    //    3 consecutive cycles (~15s): spread flicker != laggard (v5.1)
    if (!FIXED_EXITS && !young && upl < -cullAt) {
      st.red = st.red || {};
      st.red[key] = (st.red[key] || 0) + 1;
      dirty = true;
      if (st.red[key] < 3) { /* flicker — survive this cycle */ }
      else {
        try {
          await freeAndClose();
          log('CULL-RED', p.symbol, side, upl.toFixed(2));
          delete press[p.symbol]; delete st.peak[key]; delete st.be[key]; delete st.red[key]; delete st.dred?.[key]; delete st.bank?.[key]; delete st.seen?.[key];
          savePress(press); saveState(st);
        } catch (e) { log('cull-fail', p.symbol, e.message.slice(0, 80)); }
        continue;
      }
    } else if (st.red && st.red[key] && upl > -cullAt * 0.5) { delete st.red[key]; dirty = true; }
    // PATCH18 — half-floor no-man's-land: upl between -cullAt and -cullAt/2
    // neither increments nor resets. A laggard oscillating around the floor
    // (USUAL -5.4 bleed) kept resetting on flicker samples and ground to
    // its stop; only a real recovery above half-floor clears the count.

    // 1.5) dead-entry cull — a seat that never armed BE within DEAD_MIN is
    //    dead weight: red at 12min means the entry's momentum never showed
    //    up. Recycle it — the seat belongs to a live tape (operator order:
    //    dead weight can't waste seats). BE-armed seats never dead-cull.
    // PATCH28 — seen-clock: bybit's cTime keeps the symbol's FIRST-EVER
    //    position stamp across re-opens — fresh seats were stamped 27-57d
    //    and murdered as corpses (verified 2026-11-29: XMR/SIREN/WLD culled
    //    'dead' minutes after deployment while journal net ran green).
    //    Age = armor's own first-observation of THIS seat instance; an
    //    exchange stamp can never make a seat look older than we've watched
    //    it live.
    if (!FIXED_EXITS && !st.be[key] && Date.now() - born > Math.max(deadMs, MIN_HOLD_MS)) {
      if (upl < 0) {
        st.dred = st.dred || {};
        st.dred[key] = (st.dred[key] || 0) + 1;
        dirty = true;
        if (st.dred[key] >= 3) {
          try {
            await freeAndClose();
            log('CULL-DEAD', p.symbol, side, upl.toFixed(2), 'age', Math.round((Date.now() - born) / 6e4) + 'm');
            delete press[p.symbol]; delete st.peak[key]; delete st.be[key]; delete st.red?.[key]; delete st.dred[key]; delete st.bank?.[key]; delete st.seen?.[key];
            savePress(press); saveState(st);
          } catch (e) { log('dead-fail', p.symbol, e.message.slice(0, 80)); }
          continue;
        }
      } else if (st.dred && st.dred[key]) { delete st.dred[key]; dirty = true; }
    }

    // 2) track favorable peak for trailing
    const fav = sgn > 0 ? mark : -mark; // higher = better for the seat
    if (!st.peak[key] || fav > st.peak[key].fav) { st.peak[key] = { fav, px: mark, upl, t: Date.now() }; dirty = true; }

    // 3) breakeven zero-risk: excursion-fit — losers' p60 peak is +0.30%
    //    (they retrace to the floor from there), winners' p25 MFE +0.48%.
    //    Arm at +0.22% (ARM_PCT): every seat that peaks in the 0.22-0.30%
    //    band and retraces now exits at the BE-locked stop (+$0.15) instead
    //    of eating the full cull (-$0.30) — ~-$0.45 expectancy swing per
    //    converted seat. Rung-ratchet still lets real runners run past it.
    const feeBuf = notional * FEE_RT + 0.02;
    const aPct0 = (ATR_CACHE.get(p.symbol) || {}).atrPct || 0.003;
    const armUsd = Math.max(feeBuf, notional * ARM_PCT);
    const beStop = +(entry * (1 + sgn * BE_BUF)).toPrecision(8);
    // structure-ratchet floor: each excursion rung the favorable peak has
    // passed is banked structure — the stop ratchets up under the highest
    // passed rung instead of sitting at breakeven dust. A peak that passed
    // rung1 also earns the arm even below armUsd (quiet names: rung1 can
    // sit under the arm point — a filled rung IS the excursion proof).
    const peakPx = st.peak[key].px;
    const volScale0 = Math.min(1.8, Math.max(0.6, aPct0 / 0.005));
    let lockPx = beStop;
    let rungPassed = false;
    for (const b of RUNG_BANDS.slice(0, TP_RUNGS)) {
      const rp = entry * (1 + sgn * Math.max(b * volScale0, TP_FEE_FLOOR(p.symbol)));
      if (sgn > 0 ? peakPx >= rp : peakPx <= rp) {
        rungPassed = true;
        lockPx = sgn > 0 ? Math.max(lockPx, rp * (1 - LOCK_BUF)) : Math.min(lockPx, rp * (1 + LOCK_BUF));
      }
    }
    if (!FIXED_EXITS && !st.be[key] && (upl > armUsd || rungPassed)) { st.be[key] = true; dirty = true; log('BE-ARM', p.symbol, side, 'upl', upl.toFixed(2), rungPassed ? 'rung-passed' : ''); }

    // 4) trailing stop: once BE armed, trail peak minus giveback; never below BE.
    //    Giveback scales with volatility (>=2.5x ATR15m) so a normal pullback
    //    can't shake a runner out — fixed 0.5% was a noise-exit on alts.
    if (!FIXED_EXITS && st.be[key]) {
      // RUNNER mode (operator order 2026-11-30 — "massively increase balance"):
      // once peak upl >= ARMOR_RUNNER_PCT of notional, widen trail giveback to
      // ARMOR_RUNNER_GIVEBACK so proven runners survive normal pullbacks
      // (EVAA: +60% runner exited 13% off peak). lockPx still floors the stop
      // at banked structure — wide trail can't exit below it. Skim keeps
      // banking slices. Env-gated, demo lanes only (live never sets vars).
      const RUNNER_PCT = +(process.env.ARMOR_RUNNER_PCT || 0);
      const RUNNER_GIVEBACK = +(process.env.ARMOR_RUNNER_GIVEBACK || 0.15);
      const peakUplNow = +(st.peak[key]?.upl || 0);
      const isRunner = RUNNER_PCT > 0 && peakUplNow >= notional * RUNNER_PCT;
      const trailPct = isRunner && RUNNER_GIVEBACK > 0
        ? Math.max(TRAIL_PCT, 2.5 * aPct0, RUNNER_GIVEBACK)
        : Math.max(TRAIL_PCT, 2.5 * aPct0);
      const trailRaw = sgn > 0 ? peakPx * (1 - trailPct) : peakPx * (1 + trailPct);
      const want = sgn > 0
        ? Math.max(lockPx, Math.min(trailRaw, mark * 0.999))
        : Math.min(lockPx, Math.max(trailRaw, mark * 1.001));
      // 40917 race: the wanted stop can't exist beyond mark — price
      // retraced through BE faster than the 5s cycle, so the BE exit is
      // overdue. Close at market; that's what the stop meant.
      if (sgn > 0 ? want >= mark * 0.999 : want <= mark * 1.001) {
        try {
          const r = await X.closePosition(p.symbol, p.holdSide || (sgn > 0 ? 'long' : 'short'));
          if (r && r.ok === false) { log('be-close-defer', p.symbol, (r.error || 'unconfirmed').slice(0, 60)); }
          else log('BE-CLOSE', p.symbol, side, 'mark', mark, 'past stop', want.toPrecision(6));
        } catch (e) { log('be-close-fail', p.symbol, e.message.slice(0, 60)); }
        continue;
      }
      // a live pos_loss blocks a fresh duplicate (43059) — compare against
      // the ACTUAL armed trigger and cancel-replace, never blind-place
      try {
        const plans = await X.getPlans(p.symbol).catch(() => []);
        const losses = (plans || []).filter((o) => /loss|moving/i.test(o.planType || o.orderType || ''));
        const cur = losses.map((o) => +(o.triggerPrice ?? o.stopPrice ?? o.price)).filter(Number.isFinite)
          .reduce((a, b) => (sgn > 0 ? Math.max(a, b) : Math.min(a, b)), null);
        const better = cur === null || (sgn > 0 ? want > cur * 1.0005 : want < cur * 0.9995);
        if (better) {
          const byType = {};
          for (const o of losses) { const t = o.planType || o.orderType; if (t && o.orderId) (byType[t] ||= []).push(o.orderId); }
          for (const [t, ids] of Object.entries(byType)) { try { await X.cancelPlanOrders(p.symbol, t, ids); } catch {} }
          await X.planOrder(p.symbol, 'pos_loss', pxOf(p.symbol, want), null, side, p.marginMode || 'crossed');
          log('TRAIL', p.symbol, side, 'sl->', (+want).toPrecision(6));
        }
      } catch (e) { log('trail-fail', p.symbol, e.message.slice(0, 70)); }
    }

    // 4b) PATCH27 ratchet-skim — replaces the one-shot giveback-bank.
    //     Floor ratchets up with every new peak (never down); a touch banks
    //     a tier-scaled slice; re-arms only on SKIM_REARM extension; stall
    //     time decays the floor toward the peak so dying momentum pays out
    //     instead of round-tripping.
    const peakUpl = +st.peak[key]?.upl || 0;
    const peakT = +st.peak[key]?.t || Date.now();
    const bk = st.bank?.[key];
    const reArmed = !bk?.peakAtBank || peakUpl > bk.peakAtBank * SKIM_REARM;
    if (!FIXED_EXITS && peakUpl >= SKIM_TIERS[SKIM_TIERS.length - 1][0] && reArmed) {
      let tier = null;
      for (const [minP, floorF, closeF] of SKIM_TIERS) if (peakUpl >= minP) { tier = { minP, floorF, closeF }; break; }
      // short-side skim tightening (operator order 2026-11-30): shorts face
      // squeeze + oracle-flip risk — bank ~TIGHT pp earlier on giveback.
      // Env-gated, demo lanes only; live armor never sets the var.
      const SHORT_SKIM_TIGHT = +(process.env.ARMOR_SHORT_SKIM_TIGHT || 0);
      if (tier && side === "short" && SHORT_SKIM_TIGHT > 0) tier.floorF = Math.min(0.95, tier.floorF + SHORT_SKIM_TIGHT);
      if (tier && st.recovery) tier.floorF = Math.max(0.55, tier.floorF - 0.08);
      if (tier) {
        const stallMin = Math.max(0, (Date.now() - peakT - SKIM_STALL_MS) / 60000);
        const floorF = Math.min(0.95, tier.floorF + stallMin * SKIM_DECAY);
        if (upl > 0 && upl <= peakUpl * floorF) {
          const cq = floorQ(p.symbol, qty * tier.closeF);
          const sliceProfit = upl * tier.closeF;
          if (cq > 0 && cq * mark >= 5.5 && sliceProfit >= SKIM_MIN_PROFIT + cq * mark * FEE_RT) {
            try {
              await X.marketOrder(p.symbol, sgn > 0 ? 'sell' : 'buy', cq, 'close');
              (st.bank ||= {})[key] = { peakAtBank: peakUpl, at: Date.now() }; dirty = true;
              log('SKIM', p.symbol, side, cq, 'peak', peakUpl.toFixed(2), '->', upl.toFixed(2), 'floor', (floorF * 100).toFixed(0) + '%', stallMin > 0 ? 'stall ' + stallMin.toFixed(0) + 'm' : '');
            } catch (e) { log('skim-fail', p.symbol, e.message.slice(0, 60)); }
          }
        }
      }
    }


    // 4c) PATCH22 equity-curve rules — read exec equity, publish round-mode,
    //     ATH-bank green seats, tighten behavior in recovery.
    try {
      const eqp = JSON.parse(fs.readFileSync(EQP_FILE, 'utf8'));
      const rfx = JSON.parse(fs.readFileSync(RFX_FILE, 'utf8'));
      const eq = eqOf(eqp), seed = +rfx.equity || 0;
      if (eq > 0 && seed > 0) {
        st.athPeak = Math.max(st.athPeak || 0, eq);
        const rec = eq < seed;
        if (rec !== !!st.recovery) {
          st.recovery = rec; dirty = true;
          log(rec ? 'RECOVERY-ON' : 'RECOVERY-OFF (auto-rearm)', p.symbol, 'eq', eq.toFixed(2), 'seed', seed);
        }
        try { fs.writeFileSync(RMODE_FILE, JSON.stringify({ recovery: !!st.recovery, eq, seed, athPeak: st.athPeak, at: Date.now() })); } catch {}
        // ATH bank — once per new-high episode
        if (eq - (st.athBankAt || 0) >= ATH_STEP && upl >= ATH_UPL) {
          const aq = floorQ(p.symbol, qty * ATH_FRAC);
          // the banked slice must pay its own round trip, not just look green
          const sliceUpl = qty > 0 ? upl * (aq / qty) : 0;
          if (aq > 0 && aq * mark >= 5.5 && sliceUpl >= aq * mark * FEE_RT + SKIM_MIN_PROFIT) {
            await X.marketOrder(p.symbol, sgn > 0 ? 'sell' : 'buy', aq, 'close');
            st.athBankAt = eq; dirty = true;
            log('ATH-BANK', p.symbol, side, aq, 'eq', eq.toFixed(2), 'seat upl', upl.toFixed(2));
          }
        }
      }
    } catch (e) { /* equity files absent — rules off */ }

    // 5) press-mode always-on (funnel: feed winners, starve losers)
    if (!FIXED_EXITS && pressing && !regFlat && upl >= (st.recovery ? REC_PRESS_UPL : PRESS_UPL) && !press[p.symbol]) {
      let add = floorQ(p.symbol, qty * PRESS_FRAC);
      const minQ = floorQ(p.symbol, 5.5 / mark);
      if (add > 0 && add * mark < 5.5) add = minQ;
      if (add > 0) {
        try {
          await X.setLeverage(p.symbol, +(process.env.ARMOR_PRESS_LEV || 10)).catch(() => {});
          if (PRESS_MAKER) {
            const before = (await X.getPos()).find(x => x.symbol === p.symbol && seatSideOf(x) === seatSideOf(p));
            if (!(+before?.total > 0)) throw new Error('pre-order position unavailable');
            const q = await X.ticker(p.symbol);
            const tk = Array.isArray(q) ? q[0] : q;
            const price = +(side === 'long' ? tk?.bidPr : tk?.askPr);
            if (!(price > 0)) throw new Error('own-side quote unavailable');
            const order = await X.limitOrder(p.symbol, side === 'long' ? 'buy' : 'sell', add, price);
            const orderId = String(order?.orderId || '');
            if (!orderId) throw new Error('order id unavailable');
            let filled = false;
            try {
              for (let i = 0; i < 8; i++) {
                await new Promise(r => setTimeout(r, 1000));
                const positions = await X.getPos().catch(() => []);
                const current = positions.find(x => x.symbol === p.symbol && seatSideOf(x) === seatSideOf(p));
                if (+current?.total > +before.total) { filled = true; break; }
              }
            } finally {
              await X.cancelOrder(p.symbol, orderId).catch(() => {});
            }
            if (!filled) {
              const positions = await X.getPos().catch(() => []);
              const current = positions.find(x => x.symbol === p.symbol && seatSideOf(x) === seatSideOf(p));
              if (+current?.total > +before.total) filled = true;
            }
            if (filled) {
              press[p.symbol] = Date.now(); savePress(press);
              log('PRESS-maker', p.symbol, side, 'add', add, 'on upl', upl.toFixed(2));
            } else log('press-maker-miss', p.symbol, side, 'add', add);
          } else {
            await X.marketOrder(p.symbol, side === 'long' ? 'buy' : 'sell', add, 'open');
            press[p.symbol] = Date.now(); savePress(press);
            log('PRESS', p.symbol, side, 'add', add, 'on upl', upl.toFixed(2));
          }
        } catch (e) { log(PRESS_MAKER ? 'press-maker-miss' : 'press-fail', p.symbol, e.message.slice(0, 80)); }
      }
    }
  }
  // prune dead keys
  const live = new Set(pos.map(p => `${p.symbol}:${p.side}`));
  for (const k of Object.keys(st.peak)) if (!live.has(k)) { delete st.peak[k]; delete st.be[k]; delete st.seen?.[k]; dirty = true; }
  for (const k of Object.keys(press)) if (![...live].some(l => l.startsWith(k + ':'))) { delete press[k]; }
  savePress(press);
  if (dirty) saveState(st);
  return { pos, posAll, manual: _manual };
}

async function atrPct(sym) {
  const hit = ATR_CACHE.get(sym);
  if (hit && Date.now() - hit.t < 300e3) return hit.atrPct;
  try {
    let cs;
    if (EXCHANGE === 'bitget') {
      const r = await fetch(`https://api.bitget.com/api/v2/mix/market/candles?symbol=${sym}&productType=USDT-FUTURES&granularity=15m&limit=26`, { headers: { paptrading: '1' }, signal: AbortSignal.timeout(10000) });
      const j = await r.json();
      cs = (j.data || []).map(k => ({ h: +k[2], l: +k[3], c: +k[4] })).reverse();
    } else {
      const r = await fetch(`https://api.bybit.com/v5/market/kline?category=linear&symbol=${sym}&interval=15&limit=26`, { signal: AbortSignal.timeout(10000) });
      const j = await r.json();
      cs = (j.result?.list || []).map(k => ({ h: +k[2], l: +k[3], c: +k[4] })).reverse();
    }
    if (cs.length < 15) return hit?.atrPct || 0.003;
    let trs = [];
    for (let i = 1; i < cs.length; i++) {
      const pc = cs[i - 1].c;
      trs.push(Math.max(cs[i].h - cs[i].l, Math.abs(cs[i].h - pc), Math.abs(cs[i].l - pc)));
    }
    const atr = trs.slice(-20).reduce((a, b) => a + b, 0) / 20;
    const px = cs[cs.length - 1].c || 1;
    const v = +(atr / px).toFixed(5);
    ATR_CACHE.set(sym, { t: Date.now(), atrPct: v });
    return v;
  } catch { return hit?.atrPct || 0.003; }
}

const RUNGS_FILE = `/opt/sentinel/state/armor-rungs${TAG}.json`;
async function slowCycle(pos, posAllIn, manualSetIn) {
  const rungs = {};
  for (const p of pos) {
    const _ga = (() => { try { return JSON.parse(fs.readFileSync('/opt/sentinel/state/grid-active.demo.json', 'utf8')); } catch { return null; } })();
    if (_ga && _ga.active && p.symbol === _ga.sym) continue; // grid owns its seats' lifecycle
    const mark = +p.markPrice, qty = +p.total || +p.size || 0, side = p.side; // bybit rows carry size; total can be 0
    const entry = +p.openPriceAvg || mark;
    const sgn = side === 'long' ? 1 : -1;
    // stop backstop if somehow naked — field may be blank while a pos_loss
    // plan exists, so check plans too (blind re-place -> 43059 dup reject)
    if (!+p.stopLoss) {
      const hasLossPlan = ((await X.getPlans(p.symbol).catch(() => [])) || [])
        .some((o) => /loss/i.test(o.planType || o.orderType || ''));
      if (!hasLossPlan) {
        const sl = pxOf(p.symbol, mark * (1 - sgn * STOP_PCT));
        try { await X.planOrder(p.symbol, 'pos_loss', sl, null, side, p.marginMode || 'crossed'); log('SL armed', p.symbol, side, sl); }
        catch (e) { log('SL fail', p.symbol, e.message.slice(0, 80)); }
      }
    }
    // reconcile exactly TP_RUNGS ATR-scaled profit_plan rungs on CURRENT qty
    try {
      const plans = await X.getPlans(p.symbol);
      const tps = (plans || []).filter((o) => /profit/i.test(o.planType || o.orderType || ''));
      const aPct = await atrPct(p.symbol);
      const volScale = Math.min(1.8, Math.max(0.6, aPct / 0.005));
      // diff live plans vs wanted rungs — keep px+size matches, cancel
      // stale/dupes in small batches (orderIdList >~8 silently partial-
      // fails — the 16-18 plan pileups), place only what's missing.
      // excursion-fit bands sit ON the winner-MFE curve (forensic
      // 2026-11-25: p25 +0.48/p50 +0.77/p90 +1.42/max +1.64).
      const ladder = [];
      for (let i = 0; i < TP_RUNGS; i++) {
        ladder.push(pxOf(p.symbol, entry * (1 + sgn * Math.max(RUNG_BANDS[i] * volScale, TP_FEE_FLOOR(p.symbol)))));
      }
      // LOT-AWARE ladder (audit 2026-12-07): a coarse qtyStep silently dropped
      // rungs, so a 6-rung display became 3 real orders. Merge the weight of
      // any rung too small to size into the next one, and let the final rung
      // absorb the remainder so the ladder always covers the whole position.
      const wanted = [];
      let carry = 0, used = 0;
      for (let i = 0; i < TP_RUNGS; i++) {
        const tp = ladder[i];
        if (sgn > 0 ? mark >= tp : mark <= tp) continue; // rung already passed
        carry += qty * RUNG_W[i];
        const q = floorQ(p.symbol, carry);
        if (q <= 0) continue;
        wanted.push({ tp, q });
        carry -= q; used += q;
      }
      if (wanted.length) {
        const rest = floorQ(p.symbol, qty - used);
        if (rest > 0) wanted[wanted.length - 1].q = floorQ(p.symbol, wanted[wanted.length - 1].q + rest);
      }
      // Small seats cannot be split into TP_RUNGS lots (per-rung qty floors to
      // zero) — never leave the position naked: fall back to ONE whole-position
      // TP at the first unpassed rung. The full 6-rung ladder resumes as soon
      // as the seat is big enough to size each tranche.
      if (!wanted.length && qty > 0) {
        const firstTp = ladder.find((tp) => (sgn > 0 ? mark < tp : mark > tp));
        if (firstTp) { wanted.push({ tp: firstTp, q: 0 }); log('TP-fallback', p.symbol, side, 'whole-position @', firstTp); }
      }
      const tpPx = (o) => +(o.triggerPrice ?? o.price);
      const oQty = (o) => +o.size || +o.quantity || 0;
      const keep = new Set();
      for (const w of wanted) {
        let best = null, bestD = 0.0006;
        for (const o of tps) {
          if (keep.has(o.orderId)) continue;
          const d = Math.abs(tpPx(o) - w.tp) / w.tp;
          if (d < bestD && Math.abs(oQty(o) - w.q) <= w.q * 0.4) { best = o; bestD = d; }
        }
        if (best) keep.add(best.orderId);
      }
      const stale = tps.filter((o) => !keep.has(o.orderId)).map((o) => o.orderId).filter(Boolean);
      const kept = [...keep].map((id) => {
        const o = tps.find((x) => x.orderId === id);
        return o ? { px: tpPx(o), size: oQty(o) || null } : null;
      }).filter(Boolean);
      const keptPx = kept.map((x) => x.px);
      const missing = wanted.filter((w) => !keptPx.some((px) => Math.abs(px - w.tp) / w.tp < 0.0006));
      if (stale.length || missing.length) {
        for (let i = 0; i < stale.length; i += 8) {
          try { await X.cancelPlanOrders(p.symbol, 'profit_plan', stale.slice(i, i + 8)); }
          catch (e) { log('tp-cancel fail', p.symbol, e.message.slice(0, 60)); }
        }
        let placed = 0;
        for (const w of missing) {
          try { await X.planOrder(p.symbol, 'profit_plan', w.tp, w.q, side, p.marginMode || 'crossed'); placed++; }
          catch (e) { log('TP fail', p.symbol, w.tp, e.message.slice(0, 60)); }
        }
        if (placed !== missing.length) log('TP-SHORT', p.symbol, side, 'placed', placed, 'of', missing.length, 'wanted', wanted.length, 'qty', qty);
        log('TP-' + wanted.length, p.symbol, side, 'stale', stale.length, 'kept', keep.size, '→ placed', placed, 'of', wanted.length, 'rungs', 'atr%', (aPct * 100).toFixed(2));
      }
      // PATCH42 — publish the converged armed ladder so VIP fill-cards can
      // draw real TP geometry for non-setup opens (carry/never-empty seats
      // have no setup entry to borrow tps from).
      const _lp = (plans || []).find((o) => /loss/i.test(o.planType || o.orderType || ""));
      const _slPx = +p.stopLoss || +(_lp && (_lp.triggerPrice ?? _lp.price)) || null;
      rungs[p.symbol] = { side, entry, mark, slPx: _slPx, tps: ladder,
        tpLevels: kept,
        armed: true, at: Date.now() };
    } catch (e) { log('plans fail', p.symbol, e.message.slice(0, 60)); }
  }
  // PATCH44 display-only rungs for manual (exempt) demo seats — operator
  // 2026-12-05 "speedos missing for demo trades": the exemption still keeps
  // ZERO exchange writes (no culls / BE / trail / rungs / orders), but the
  // rung geometry is published so the paper-book card can draw its speedo.
  // armed:false tells the dashboard these levels are a plan, not live orders.
  for (const p of (posAllIn || [])) {
    const key = `${p.symbol}:${seatSideOf(p)}`;
    if (!manualSetIn || !manualSetIn.has(key) || rungs[p.symbol]) continue;
    const mark = +p.markPrice, side = String(p.holdSide || p.side || '');
    const sgn = side.toLowerCase() === 'sell' || side.toLowerCase() === 'short' ? -1 : 1;
    const entry = +p.openPriceAvg || mark;
    if (!mark || !entry) continue;
    try {
      const aPct = await atrPct(p.symbol);
      const volScale = Math.min(1.8, Math.max(0.6, aPct / 0.005));
      const sl = pxOf(p.symbol, mark * (1 - sgn * STOP_PCT));
      const tps = [];
      for (let i = 0; i < TP_RUNGS; i++) {
        // the full ladder is published (passed rungs included) so statusd can
        // still draw the speedo on a seat that ran past every profit rung
        tps.push(pxOf(p.symbol, entry * (1 + sgn * Math.max(RUNG_BANDS[i] * volScale, TP_FEE_FLOOR(p.symbol)))));
      }
      rungs[p.symbol] = { side, entry, mark, slPx: sl, tps,
        tpLevels: [], armed: false, at: Date.now() };
    } catch (e) { log('plan-rung fail', p.symbol, e.message.slice(0, 60)); }
  }
  try {
    // merge prior entries — blind position reads drop seats for a cycle and the
    // dashboard speedo dies with them. keep last-known rung state ~3min; seats
    // that actually closed can not render anyway (status.py maps rungs->open pos).
    let prev = {};
    try { prev = (JSON.parse(fs.readFileSync(RUNGS_FILE, "utf8")).seats) || {}; } catch {}
    for (const k of Object.keys(prev)) {
      // ~3min retention, as promised: a blind venue read that misses a seat for
      // one cycle keeps its speedo; older rungs die (a closed seat never maps
      // onto an open position in statusd, so its gauge is gone anyway).
      if (!(k in rungs) && Date.now() - (+prev[k].at || 0) < 3 * 60e3) rungs[k] = prev[k];
    }
    fs.writeFileSync(RUNGS_FILE, JSON.stringify({ at: Date.now(), seats: rungs }));
  } catch {}
}

log('demo-armor v6 live [' + EXCHANGE + TAG + '] — cull 5s / BE+trail / ' + TP_RUNGS + ' rungs');
let n = 0;
let _manPrev = '';
for (;;) {
  // hung-cycle watchdog — same failure mode as deploy-loop: a stalled
  // fetch freezes the loop while systemd reports 'active'. Exit and let
  // Restart=always bring back a live one.
  const hang = setTimeout(() => { log('cycle hung >4min — exiting for restart'); process.exit(42); }, 4 * 60e3);
  try {
    const _fc = await fastCycle();
    // a seat that just opened / just became manual has no published rungs until
    // the slow cycle — run it on the set change so its speedo exists from this
    // cycle instead of ~35s later (the complaint's exact gap).
    const _manSig = [..._fc.manual].sort().join(',');
    if (++n % 6 === 0 || _manSig !== _manPrev) { _manPrev = _manSig; await slowCycle(_fc.pos, _fc.posAll, _fc.manual); }
  } catch (e) { log('cycle err', e.message.slice(0, 100)); } finally { clearTimeout(hang); }
  await new Promise(r => setTimeout(r, 5000));
}
