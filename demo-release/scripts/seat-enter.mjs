// seat-enter.mjs — dashboard "INSTANT ENTER" (DEMO books only).
//
// usage: node seat-enter.mjs <SYM|SYM:BG> <long|short> [notionalUsd]
//   One market order on the seat's demo lane with leverage. The stop and the
//   2R target ride the ENTRY ORDER itself (Bybit create accepts
//   stopLoss/takeProfit), so the seat is never naked — and the seat stays the
//   operator's: NO ownership pin is written. A pin is lane-blind and shared
//   with the live lane, so a demo click must never mint one.
//   SENTINEL_INSTANT_DRY=1 resolves price/size/stop and prints the verdict
//   WITHOUT sending anything (the test path).
//
// The lane is the seat's own book: :BG → Bitget demo, everything else →
// Bybit demo — except a Bybit TradFi contract (stock/ETF/commodity). Bybit's
// master agreement gate answers 110126 on this demo key for those, while the
// Bitget demo book lists the same names with no gate at all, so they route to
// the :BG book automatically. Live is unreachable here — SENTINEL_EXEC is
// pinned to demo.
// The size is ONE normal seat: SENTINEL_INSTANT_NOTIONAL_PCT (10% of the demo
// equity — the lane's own slot size) at SENTINEL_INSTANT_LEV (10x); an explicit
// notional overrides it. The stop
// is SENTINEL_INSTANT_STOP_PCT (1.5%) and the target SENTINEL_INSTANT_RR (2R).
import fs from 'node:fs';
import '/opt/sentinel/scripts/load-env.mjs';
process.env.SENTINEL_EXEC = 'demo';
// the operator's own hand — the per-call marker below is Bybit's proof;
// Bitget's operator hand is this env flag (set only by operator scripts)
process.env.SENTINEL_OPERATOR_CLOSE = '1';
process.env.SENTINEL_API_TIMEOUT_MS = process.env.SENTINEL_API_TIMEOUT_MS || '8000';

const out = (o) => { try { fs.writeSync(1, JSON.stringify(o) + '\n'); } catch { console.log(JSON.stringify(o)); } };
const round = (v, n) => { const m = Math.pow(10, n || 0); return Math.round(v * m) / m; };
const rd = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const PARK_FILE = process.env.SENTINEL_PARK_BITGET || '/opt/sentinel/state/park-bitget.json';
const parkStateNow = () => {
  if (!fs.existsSync(PARK_FILE)) return { parked: false, reason: null };
  const p = rd(PARK_FILE);
  if (p && typeof p === 'object' && p.parked === false) return { parked: false, reason: p.reason ?? null };
  return { parked: true, reason: (p && typeof p === 'object' && p.reason) || 'park state incomplete or unreadable \u2014 failing closed' };
};

const raw = String(process.argv[2] || '').toUpperCase().trim();
const side = String(process.argv[3] || '').toLowerCase();
if (!raw || !['long', 'short'].includes(side)) {
  out({ ok: false, err: 'usage: seat-enter.mjs <SYM> <long|short> [notionalUsd]' });
  process.exit(2);
}
const closeFreeze = rd('/opt/sentinel/state/close-all.json');
if (closeFreeze && closeFreeze.active && Date.now() < (+closeFreeze.until || 0)) {
  out({ ok: false, err: 'CLOSE ALL in progress — entries frozen while flattening' });
  process.exit(6);
}
const resetLock = rd('/opt/sentinel/state/reset.lock');
if (resetLock && resetLock.active && Date.now() < (+resetLock.until || 0)) {
  out({ ok: false, err: 'ROUND RESET in progress — entries frozen' });
  process.exit(6);
}
const isBg = raw.endsWith(':BG'); // explicit Bitget lane (stocks/indices/metals)
const wantBy = raw.endsWith(':BY'); // explicit Bybit lane (legacy paper book)
const sym = raw.replace(/:(BG|BY)$/, '');
const lev = Math.max(1, Math.min(25, Math.floor(+(process.env.SENTINEL_INSTANT_LEV || 10))));
const stopPct = Math.min(6, Math.max(0.4, +(process.env.SENTINEL_INSTANT_STOP_PCT || 1.5)));
const rr = Math.max(1, Math.min(4, +(process.env.SENTINEL_INSTANT_RR || 2)));
const long = side === 'long';
let execLong = long; // the side the BOOK holds: a proxy may invert it (SQQQ)

// the operator's standing mode binds even their own hand: a SHORT is refused
// while LONGS ONLY stands (and the mirror). The buttons never outvote the mode.
const ctlMode = (() => {
  try { return String((JSON.parse(fs.readFileSync('/opt/sentinel/state/operator-controls.json', 'utf8')) || {}).mode || 'mixed').toLowerCase(); }
  catch { return 'mixed'; }
})();
if ((ctlMode === 'longs-only' && side === 'short') || (ctlMode === 'shorts-only' && side === 'long')) {
  out({ ok: false, err: `mode ${ctlMode} \u2014 ${side.toUpperCase()} instant entry refused` });
  process.exit(4);
}

// one instant entry at a time: a double-click must never stack two seats.
const LOCK = '/opt/sentinel/state/instant-enter.lock';
let lockFd = null;
try {
  lockFd = fs.openSync(LOCK, 'wx');
  fs.writeSync(lockFd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
} catch {
  let stale = true;
  try { stale = Date.now() - fs.statSync(LOCK).mtimeMs > 15000; } catch {}
  if (!stale) { out({ ok: false, err: 'entry already in flight \u2014 wait a moment' }); process.exit(5); }
  try { fs.unlinkSync(LOCK); } catch {}
  try { lockFd = fs.openSync(LOCK, 'wx'); fs.writeSync(lockFd, JSON.stringify({ pid: process.pid, ts: Date.now() })); } catch {}
}
process.on('exit', () => { try { if (lockFd != null) fs.closeSync(lockFd); } catch {} try { fs.unlinkSync(LOCK); } catch {} });

const { makeExchange } = await import('/opt/sentinel/scripts/exchange/index.mjs');
let Y, G; // bybit demo, bitget demo
const mk = (which) => makeExchange({ ...process.env, SENTINEL_EXEC: 'demo', SENTINEL_EXCHANGE: which });
try { Y = mk('bybit'); G = mk('bitget'); }
catch (e) { out({ ok: false, err: 'adapter: ' + String((e && e.message) || e).slice(0, 120) }); process.exit(1); }
const cmY = await Y.contractMap().catch(() => ({}));
const cmG = await G.contractMap().catch(() => ({}));
// Venue naming lives in ONE place — /opt/sentinel/venue-alias.js, which the
// dashboard also loads as /venue-alias.js — so the board's ⚡ and this entry can
// never disagree about what Bybit calls a symbol.
await import('/opt/sentinel/venue-alias.js');
const names = globalThis.SENTINEL_VENUE.candidates(sym);
const ySym = names.find((s) => cmY[s]) || null;
const gSym = names.find((s) => cmG[s]) || null;
// Bybit's linear catalog carries symbolType stock|ETF|commodity|forex for the
// tokenised TradFi book — exactly the contracts its one-time agreement (110126)
// gates — plus 'innovation', which is a CRYPTO zone (B2, ELSA, SAPIEN…) and is
// NOT gated. Only the TradFi types move to Bitget's ungated demo book; an
// innovation perp keeps trading on Bybit like any other crypto contract.
const yType = String((ySym && cmY[ySym] && cmY[ySym].symbolType) || '');
const yTradFi = /^(stock|etf|commodity|forex)$/i.test(yType);
// A name Bybit doesn't list at all but the Bitget demo book does (SP500 indexes)
// has no Bybit contract to send, so route it to Bitget rather than refuse.
// instant seats land on the FUNDED book by default (2026-12-07): the Bybit
// paper lane is bust (epoch net -740 on a 666 base), so a click there was
// opening on venue funds the ledger did not count. Bitget demo is the $65.83
// book. ':BY' still forces the old lane deliberately.
// A$100 round: Bitget paper lane is parked, so the default click lane is Bybit; ':BG' still forces Bitget.
const LANE_DEFAULT = String(process.env.SENTINEL_INSTANT_LANE || 'bybit').toLowerCase();
let ex = wantBy ? 'bybit'
  : (isBg || yTradFi || (!ySym && !!gSym) || (LANE_DEFAULT === 'bitget' && !!gSym)) ? 'bitget' : 'bybit';
let venueSym = ex === 'bitget' ? (gSym || sym) : (ySym || sym);
// PROXY (2026-12-07): TQQQ and SQQQ are 3x Nasdaq ETFs and neither book carries
// a demo contract for them, so their signals reach Nasdaq exposure through
// NDX100USDT on the Bitget demo book. The map lives in venue-alias.js — the same
// file the dashboard loads — so a board button and this entry can never disagree.
// SQQQ is the inverse fund: a long SQQQ signal is a SHORT NDX100, not a long.
const proxy = (globalThis.SENTINEL_PROXY || {})[sym] || null;
if (proxy) {
  if (!cmG[proxy.sym]) {
    out({ ok: false, err: sym + ' is proxied to ' + proxy.sym + ', which the Bitget demo book does not list' });
    process.exit(3);
  }
  ex = 'bitget';
  venueSym = proxy.sym;
  if (proxy.invert) execLong = !long;
  // the operator mode binds the side the BOOK holds, not the ETF label: under
  // longs-only a long SQQQ signal would still open a SHORT NDX100 position.
  if ((ctlMode === 'longs-only' && !execLong) || (ctlMode === 'shorts-only' && execLong)) {
    out({ ok: false, err: 'mode ' + ctlMode + ' — ' + sym + ' ' + side + ' would hold ' + venueSym + ' ' + (execLong ? 'long' : 'short') });
    process.exit(4);
  }
}
if (ex === 'bitget' && !gSym && !proxy) {
  out({ ok: false, err: sym + (yTradFi ? ' is a Bybit ' + yType + ' perp behind the TradFi agreement' : '') + ' and is not on the Bitget demo book' });
  process.exit(3);
}
if (ex === 'bybit' && !ySym) {
  out({ ok: false, err: sym + ' has no Bybit perp \u2014 instant \u26a1 sends demo perp orders' });
  process.exit(3);
}
{
  const parkState = parkStateNow();
  if (ex === 'bitget' && parkState.parked) {
    // A$100 round: one Bybit book. Say WHY this name cannot use Bybit instead
    // of suggesting a route the venue does not have: Bybit's demo refuses its
    // stock/ETF/commodity perps behind the one-time TradFi agreement, so the
    // Bitget demo book is their only demo venue while that lane is parked.
    const reason = String(parkState.reason || 'A$100 round - single Bybit book');
    const bybitRoute = !!ySym && !yTradFi;
    const why = yTradFi
      ? `Bybit's demo refuses its TradFi ${yType === 'etf' ? 'ETF' : (yType || 'stock/ETF')} perps behind the one-time agreement, so the Bitget demo book is its only demo venue`
      : (!ySym ? `only the Bitget demo book lists ${sym}` : `Bybit lists ${sym}, so use that lane`);
    const tail = bybitRoute
      ? ' — enter again without :BG to use Bybit'
      : '; unpark and re-seed the Bitget demo book to re-enable it';
    out({ ok: false, err: `Bitget demo lane is parked (${reason}): ${why}${tail}` });
    process.exit(0);
  }
}
const X = ex === 'bitget' ? G : Y;
const cm = ex === 'bitget' ? cmG : cmY;
const c = cm[venueSym] || null;
if (!c) { out({ ok: false, err: sym + ' has no demo contract on ' + ex }); process.exit(3); }
// Bitget's account is hedge-mode and per-symbol margin mode is real: an order
// placed while the adapter still assumes one-way position mode is rejected
// 40774, and a plan written against the wrong margin mode is silently voided.
if (ex === 'bitget') {
  try { X.setPosMode(await X.getPosMode(venueSym)); } catch {}
  try { await X.setIsolated(venueSym); } catch (e) { /* leverage below reports a real block */ }
}

const tick = await X.ticker(venueSym).catch(() => null);
const tr = Array.isArray(tick) ? tick[0] : tick;
const mark = +((tr && (tr.markPr || tr.lastPr)) || 0);
if (!(mark > 0)) { out({ ok: false, err: 'no mark price for ' + venueSym }); process.exit(3); }

const entryLedger = rd('/opt/sentinel/api/live-ledger.' + (ex === 'bitget' ? 'demo' : 'demo-bybit') + '.json') || {};
// status.demo is the Bybit book; a Bitget lane must read only its own ledger,
// or a parked/empty :BG lane would borrow the Bybit equity for its risk checks.
const eqUsd = +(entryLedger.equityUsd || (ex === 'bybit' ? (((rd('/opt/sentinel/state/status.json') || {}).demo || {}).equityUsd) : 0) || 0);
if (entryLedger.bookBust) {
  out({ ok: false, err: 'paper book is bust — reset the round before entering' });
  process.exit(8);
}
// The ledger can lag the venue after a fill. A same-symbol add is exactly how
// 38 clicks became seven ZETA seats; refuse if EITHER source already holds it.
let venueSeats = [];
try { venueSeats = await X.getPos(); }
catch (e) { out({ ok: false, err: 'cannot verify existing venue seats — entry refused (' + String((e && e.message) || e).slice(0, 90) + ')' }); process.exit(7); }
const venueSame = (venueSeats || []).find((p) => String(p.symbol || '').toUpperCase() === venueSym.toUpperCase() && +((p.total ?? p.size) || 0) > 0);
if (venueSame) {
  out({ ok: false, err: `symbol ${venueSym} already has an open demo-${ex} seat on the venue — stacking/duplicate seats are disabled` });
  process.exit(7);
}
const notionalPct = Math.min(50, Math.max(1, +(process.env.SENTINEL_INSTANT_NOTIONAL_PCT || 10)));
let notional = +(process.argv[4] || 0);
if (!(notional > 0)) notional = Math.max(20, (eqUsd || 0) * notionalPct / 100); // one seat, not the book
// a proxied seat keeps its normal size unless the operator asks for true
// ETF-equivalence (NDX carries a third of a 3x ETF's exposure).
if (proxy) notional *= Math.max(1, Math.min(5, +(process.env.SENTINEL_PROXY_MULT || 1)));

const statusNow = rd('/opt/sentinel/state/status.json') || {};
const statusDemo = statusNow.demo || {};
// The status tape and demo-round-fx are Bybit-demo fields. A :BG entry must
// not compare Bitget equity against the Bybit A$100 seed, or a parked/unparked
// Bitget lane would false-trip the drawdown brake. Scope the risk snapshot to
// the selected lane; the lane ledger is authoritative for both.
const laneStatusEq = ex === 'bybit' ? +(statusDemo.equityUsd || 0) : 0;
const fx = rd('/opt/sentinel/state/demo-round-fx.json') || {};
const roundSeed = ex === 'bybit'
  ? +(fx.seed_usd || entryLedger.equityBase || 0)
  : +(entryLedger.equityBase || 0);
// Use the lower of the executor ledger and the status tape: during a close
// fill-ingest lag one can still show the pre-close NAV, and a brake must never
// be blinded by a stale positive.
const trueEq = Math.min(...[eqUsd, laneStatusEq].filter((v) => v > 0)) || eqUsd;
// A lane that has been unparked must be funded before it can take a seat: a
// zero ledger sizes at the $20 floor and computes a 0% round-DD brake.
if (ex === 'bitget' && (!(eqUsd > 0) || !(roundSeed > 0))) {
  out({ ok: false, err: `Bitget demo book is not funded (equity $${round(eqUsd, 2)}, base $${round(roundSeed, 2)}) \u2014 re-seed the lane before entering` });
  process.exit(8);
}
const roundDdPct = roundSeed > 0 && trueEq > 0 ? Math.max(0, ((roundSeed - trueEq) / roundSeed) * 100) : 0;
const dayDdPct = Math.max(0, +(entryLedger.dayDDPct || 0), +(entryLedger.dd24Pct || 0), +(entryLedger.autoRearm?.eff?.dd24Pct || 0));
// .env intentionally carries the old 9999/99.9 global values (live scripts);
// never let that local file disarm the demo Instant Enter brake. Dedicated
// defaults keep the click path at 15% round / 8% rolling-24h.
const maxRoundDd = Math.max(0, +(process.env.SENTINEL_INSTANT_DD_KILL_PCT || 15));
const maxDayDd = Math.max(0, +(process.env.SENTINEL_INSTANT_DAILY_HALT_PCT || 8));
// The auto executor's hard latch is the authoritative demo survival stop. It
// must bind a human click too; a circuit-breaker retry alone is not a reset.
const survivalLatch = /auto-rearm hard stop|kill-switch|drawdown brake|daily-loss brake/i.test(String(entryLedger.entriesBlocked || ''));
if (survivalLatch) {
  const reason = `demo survival latch: ${String(entryLedger.entriesBlocked).slice(0, 180)}`;
  try { fs.writeFileSync('/opt/sentinel/state/demo-risk-brake.json', JSON.stringify({ active: true, by: 'seat-enter', at: new Date().toISOString(), reason, roundSeedUsd: roundSeed, equityUsd: trueEq, roundDdPct: round(roundDdPct, 2), dayDDPct: round(dayDdPct, 2), reset: 'stop sentinel-demo-bybit, flatten demo, then run scripts/reset-demo-round.mjs' }, null, 2)); } catch {}
  out({ ok: false, err: reason + ' - new demo entries require a documented round reset' });
  process.exit(9);
}
if (maxRoundDd > 0 && roundDdPct >= maxRoundDd) {
  const reason = `demo drawdown brake: round ${roundDdPct.toFixed(2)}% >= ${maxRoundDd}% (seed $${round(roundSeed, 2)}, equity $${round(trueEq, 2)})`;
  try { fs.writeFileSync('/opt/sentinel/state/demo-risk-brake.json', JSON.stringify({ active: true, by: 'seat-enter', at: new Date().toISOString(), reason, roundSeedUsd: roundSeed, equityUsd: trueEq, roundDdPct: round(roundDdPct, 2), dayDDPct: round(dayDdPct, 2), reset: 'stop sentinel-demo-bybit, flatten demo, then run scripts/reset-demo-round.mjs' }, null, 2)); } catch {}
  out({ ok: false, err: reason + ' - new demo entries halted; reset the round after flattening' });
  process.exit(9);
}
if (maxDayDd > 0 && dayDdPct >= maxDayDd) {
  const reason = `demo daily loss brake: 24h ${dayDdPct.toFixed(2)}% >= ${maxDayDd}% (equity $${round(trueEq, 2)})`;
  try { fs.writeFileSync('/opt/sentinel/state/demo-risk-brake.json', JSON.stringify({ active: true, by: 'seat-enter', at: new Date().toISOString(), reason, roundSeedUsd: roundSeed, equityUsd: trueEq, roundDdPct: round(roundDdPct, 2), dayDDPct: round(dayDdPct, 2), reset: 'stop sentinel-demo-bybit, flatten demo, then run scripts/reset-demo-round.mjs' }, null, 2)); } catch {}
  out({ ok: false, err: reason + ' - new demo entries halted; reset the round after flattening' });
  process.exit(9);
}
const openPositions = Array.isArray(entryLedger.positions) ? entryLedger.positions : [];
const same = openPositions.find((p) => String(p.symbol || p.sym || '').toUpperCase() === venueSym.toUpperCase() && +((p.size ?? p.total) || 0) > 0);
if (same) {
  out({ ok: false, err: `symbol ${venueSym} already has an open demo-${ex} seat - stacking/duplicate seats are disabled; close or resize the existing seat` });
  process.exit(7);
}
const openGross = openPositions.reduce((a, p) => a + (Math.abs(+(p.notional || 0)) || Math.abs(+((p.size ?? p.total) || 0) * +((p.entry ?? p.openPriceAvg) || 0)) || 0), 0);
const bookCapX = Math.max(1, +(process.env.SENTINEL_MAX_BOOK_NOTIONAL_X || 5));
if (trueEq > 0 && bookCapX > 0 && openGross + notional > trueEq * bookCapX + 1e-6) {
  out({ ok: false, err: `book cap ${bookCapX}x: open $${round(openGross, 2)} + new $${round(notional, 2)} > $${round(trueEq * bookCapX, 2)} - no new demo seat` });
  process.exit(7);
}
const capX = +(process.env.SENTINEL_MAX_POS_NOTIONAL_X || 5);
const capUsd = trueEq > 0 ? trueEq * capX : 0;
if (capX > 0 && capUsd > 0 && notional > capUsd) {
  out({ ok: false, err: `position cap ${capX}x: requested $${round(notional, 2)} > $${round(capUsd, 2)} (round equity $${round(eqUsd, 2)})` });
  process.exit(7);
}

const sizePlace = Number.isFinite(c.sizePlace) ? c.sizePlace : 4;
// the venue's lot step is authoritative: 1000x perps step in 100s (PEPE/SHIB/
// BONK) while 10^-sizePlace would round to 1 and get the order rejected.
const step = +c.qtyStep > 0 ? +c.qtyStep : Math.pow(10, -sizePlace);
let qty = Math.floor(notional / mark / step + 1e-9) * step;
const minQty = Math.max(+c.minTradeNum || 0,
  (+c.minTradeUSDT || 0) > 0 ? (+c.minTradeUSDT || 0) / mark : 0);
let floored = false;
if (minQty > 0 && qty < minQty) { qty = Math.ceil(minQty / step) * step; floored = true; }
qty = round(qty, sizePlace + 2);
if (!(qty > 0)) { out({ ok: false, err: 'size below contract minimum' }); process.exit(3); }
if (capUsd > 0 && qty * mark > capUsd + 1e-6) {
  out({ ok: false, err: `position cap ${capX}x: rounded size $${round(qty * mark, 2)} > $${round(capUsd, 2)}` });
  process.exit(7);
}

const pricePlace = Number.isFinite(c.pricePlace) ? c.pricePlace : 4;
const stopPx = +(execLong ? mark * (1 - stopPct / 100) : mark * (1 + stopPct / 100)).toFixed(pricePlace);
const tpPx = +(execLong ? mark * (1 + (stopPct * rr) / 100) : mark * (1 - (stopPct * rr) / 100)).toFixed(pricePlace);
const entrySide = execLong ? 'buy' : 'sell';
const execSide = execLong ? 'long' : 'short';

const res = { ok: true, symbol: ex === 'bitget' ? venueSym + ':BG' : venueSym, lane: 'demo-' + ex, side, lev,
  qty, notional: round(qty * mark, 2), entry: mark, stop: stopPx, tp: tpPx, floored,
  stopPct, rr };
if (proxy) {
  res.proxy = { requested: sym, traded: venueSym, inverted: !!proxy.invert, mult: proxy.mult };
  res.execSide = execSide;
  res.note = (res.note ? res.note + ' · ' : '') + sym + ' has no demo contract on either book — '
    + 'this seat holds ' + venueSym + ' on the Bitget demo book (Nasdaq-100 index)'
    + (proxy.invert ? ', inverted because SQQQ is the bear fund' : '') + '.';
}

// the exec re-arms/adopts the seat next cycle; surface a down rail as a note
try {
  const led = rd('/opt/sentinel/api/live-ledger.demo-bybit.json') || {};
  if (led.entriesBlocked) res.note = 'rail: ' + String(led.entriesBlocked).slice(0, 140);
} catch {}

if (venueSym !== sym) { res.requested = sym; res.alias = 'traded as ' + venueSym; }
try {
  // read the ledger of the lane this seat actually trades, not a sibling's
  const ledPath = '/opt/sentinel/api/live-ledger.' + (ex === 'bitget' ? 'demo' : 'demo-bybit') + '.json';
  const led = rd(ledPath) || {};
  const eq = +led.equityUsd;
  res.equityAtEntry = eq > 0 ? eq : null;
  res.equityBlind = !(eq > 0);
  const rej = (led.rejects || []).filter((r) => String(r.symbol).toUpperCase() === sym.toUpperCase());
  res.botContext = { lane: 'demo-' + ex, equityUsd: led.equityUsd ?? null, bookBust: !!led.bookBust,
    sameSymbolRejects: rej.slice(0, 3) };
} catch {}
if (process.env.SENTINEL_INSTANT_DRY === '1') { out({ ...res, dry: true }); process.exit(0); }

try { await X.setLeverage(venueSym, lev); }
catch (e) { out({ ...res, ok: false, err: 'leverage: ' + String((e && e.message) || e).slice(0, 120) }); process.exit(1); }

// PROTECTION-FIRST: the stop and the 2R target ride the ENTRY ORDER itself
// (Bybit's create accepts stopLoss/takeProfit), so the seat is never naked.
// No ownership pin is written: the seat stays the operator's, and the pin
// store is shared with the LIVE lane — a demo click must never touch it.
const prot = ex === 'bybit'
  ? { operatorHand: true, stopLoss: String(stopPx), slTriggerBy: 'MarkPrice', takeProfit: String(tpPx), tpTriggerBy: 'MarkPrice' }
  : undefined;
let o;
try {
  o = await X.marketOrder(venueSym, entrySide, qty, 'open', prot);
} catch (e) {
  out({ ...res, ok: false, err: 'order: ' + String((e && e.message) || e).slice(0, 140) });
  process.exit(1);
}
res.orderId = (o && o.orderId) || (o && o.orderLinkId) || null;
if (res.orderId) {
  try {
    const MF = '/opt/sentinel/state/instant-seats.json';
    const mj = rd(MF) || { seats: [] };
    mj.seats = (mj.seats || []).filter((s) => String(s.orderId) !== String(res.orderId))
      .concat([{ orderId: res.orderId, symbol: res.symbol, requested: sym, side, ts: Date.now(), notional: res.notional, status: 'open',
        source: 'instant', reason: process.env.SENTINEL_INSTANT_REASON || null,
        equityAtEntry: res.equityAtEntry ?? null, equityBlind: !!res.equityBlind,
        // what the bot was seeing at the moment the human pulled the trigger —
        // without this the manual seat cannot be compared with skipped signals
        botContext: res.botContext ?? null }]).slice(-200);
    fs.writeFileSync(MF + '.tmp', JSON.stringify(mj));
    fs.renameSync(MF + '.tmp', MF);
    try {
      fs.appendFileSync('/opt/sentinel/api/manual-journal.jsonl', JSON.stringify({
        ts: Date.now(), orderId: res.orderId, symbol: res.symbol, requested: sym,
        side, qty: res.qty, notional: res.notional, entry: res.entry, stop: res.stop, tp: res.tp,
        reason: process.env.SENTINEL_INSTANT_REASON || null, source: 'instant',
        equityBlind: !!res.equityBlind, botContext: res.botContext ?? null,
      }) + '\n');
    } catch {}
  } catch {}
}

// verify the protection the VENUE holds (an accepted order may have ignored
// the stop fields). One retry through the plan rail; then the seat is
// flattened and the verdict says so — never a silent naked seat.
const readStop = async () => {
  const ps = await X.getPos().catch(() => []);
  const row = (ps || []).find((q) => String(q.symbol || '').toUpperCase() === venueSym && +q.total > 0);
  return Math.abs(+((row && row.stopLoss) || 0));
};
let held = 0;
for (let i = 0; i < 4 && !held; i++) {
  held = await readStop();
  if (!held) await new Promise((r) => setTimeout(r, 800));
}
if (held) res.stopOnEntry = true;
if (held) {
  const stopDistPct = mark > 0 ? (Math.abs(held - mark) / mark) * 100 : 0;
  res.stopDistPct = round(stopDistPct, 3);
  if (stopDistPct > Math.max(2.0, stopPct * 1.75)) {
    res.stopErr = `stop too wide: ${round(stopDistPct, 2)}% from mark, expected ~${stopPct}%`;
    held = 0;
  }
}
if (!held) {
  try { await X.planOrder(venueSym, 'pos_loss', stopPx, '0', execSide, 'isolated'); }
  catch (e) { res.stopErr = String((e && e.message) || e).slice(0, 140); }
  for (let i = 0; i < 3 && !held; i++) {
    held = await readStop();
    if (!held) await new Promise((r) => setTimeout(r, 800));
  }
}
// best-effort target for the lane whose entry cannot carry one (Bitget)
if (ex === 'bitget' && held) {
  try { await X.planOrder(venueSym, 'pos_profit', tpPx, '0', execSide, 'isolated'); }
  catch (e) { res.tpErr = String((e && e.message) || e).slice(0, 120); }
}

if (!held) {
  res.ok = false; // a stop failure is NEVER a success, whatever the flatten does
  try {
    await X.marketOrder(venueSym, execLong ? 'sell' : 'buy', qty, 'close', ex === 'bybit' ? { operatorHand: true } : undefined);
    res.closed = true;
    res.err = 'stop not armed \u2014 seat flattened' + (res.stopErr ? ': ' + res.stopErr : '');
  } catch (e) {
    res.closeErr = String((e && e.message) || e).slice(0, 120);
    res.err = 'stop NOT armed AND flatten failed \u2014 SEAT IS NAKED' + (res.stopErr ? ': ' + res.stopErr : '');
  }
}

out(res);
