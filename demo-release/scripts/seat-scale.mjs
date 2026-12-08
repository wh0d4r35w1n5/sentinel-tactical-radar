// seat-scale.mjs — the operator's scale hand on the DEMO books.
//
// usage: node seat-scale.mjs <sell|buy> <pct 1..75> [SYM1,SYM2,...]
//   sell = reduce every open demo seat by pct% (market reduceOnly close)
//   buy  = add pct% of the seat's own size (market, same side)
// Prints one JSON verdict line per seat. Never touches a live lane: every
// adapter is pinned to SENTINEL_EXEC=demo and the seat list comes from
// status.json's demo block only. :BG seats live on the Bitget demo book,
// the rest on the Bybit demo book — one adapter per seat's own lane.
// SENTINEL_SCALE_DRY=1 resolves + sizes every seat and prints what it
// WOULD do without sending an order (the test path).
import fs from 'node:fs';
process.env.SENTINEL_EXEC = 'demo';
// the operator's own hand — the hands-off gate protects manual seats from
// MACHINE lanes, not from the person clicking the button. The marker is a
// per-call extra on the order, never a process-wide flag.
process.env.SENTINEL_OPERATOR_CLOSE = '1';
process.env.SENTINEL_API_TIMEOUT_MS = process.env.SENTINEL_API_TIMEOUT_MS || '6000';

const DRY = process.env.SENTINEL_SCALE_DRY === '1';
const out = (o) => { try { fs.writeSync(1, JSON.stringify(o) + '\n'); } catch { console.log(JSON.stringify(o)); } };
const side = String(process.argv[2] || '').toLowerCase();
const pct = Math.floor(+(process.argv[3] || 0));
const want = String(process.argv[4] || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
if (!['sell', 'buy'].includes(side) || !(pct >= 1 && pct <= 75)) {
  out({ ok: false, err: 'usage: seat-scale.mjs <sell|buy> <pct 1..75> [SYMS]' }); process.exit(2);
}
const rd = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const round = (v, n) => { const m = Math.pow(10, n || 0); return Math.round(v * m) / m; };
const withTimeout = (pr, ms, tag) => Promise.race([
  pr,
  new Promise((_, rej) => {
    const t = setTimeout(() => rej(new Error(tag + ' timeout')), ms);
    if (t.unref) t.unref();
  }),
]);

const seats = (((rd('/opt/sentinel/state/status.json') || {}).demo || {}).positions || [])
  .filter((p) => String(p.sym || p.symbol || '').trim());
const targets = seats.filter((p) => {
  if (!want.length) return true;
  const sym = String(p.sym || p.symbol || '').toUpperCase();
  const raw = sym.replace(':BG', '');
  return want.includes(raw) || want.includes(sym);
});
if (!targets.length) { out({ ok: false, err: 'no open demo seats' }); process.exit(3); }

const { makeExchange } = await import('/opt/sentinel/scripts/exchange/index.mjs');
const exCache = {};
const cmCache = {};
const exFor = async (ex) => {
  if (!exCache[ex]) exCache[ex] = makeExchange({ ...process.env, SENTINEL_EXEC: 'demo', SENTINEL_EXCHANGE: ex });
  if (!cmCache[ex]) cmCache[ex] = exCache[ex].contractMap().catch(() => ({}));
  return { X: exCache[ex], cm: await cmCache[ex] };
};

for (const p of targets) {
  const sym = String(p.sym || p.symbol || '').toUpperCase();
  const isBg = sym.endsWith(':BG');
  const ex = isBg ? 'bitget' : 'bybit';
  const vsym = sym.replace(':BG', ''); // the venue never knows the :BG book tag
  let qty = +p.size || 0;
  let X, cm;
  try { ({ X, cm } = await exFor(ex)); }
  catch (e) { out({ ok: false, symbol: sym, err: 'adapter: ' + String((e && e.message) || e).slice(0, 90) }); continue; }

  // venue truth first: a seat closed since the last status write must not be
  // re-opened by a stale BUY, and a SELL should reduce what is really open.
  // A reduceOnly SELL on a stale size merely under-reduces (safe), but a
  // stale BUY would open a fresh position — so BUY is refused without truth.
  try {
    const pos = await withTimeout(X.getPos().catch(() => []), 6000, 'getPos');
    const live = (pos || []).find((q) => String(q.symbol || q.sym || '').replace(':BG', '').toUpperCase() === vsym && +q.total > 0);
    if (live) qty = +live.total;
    else if (side === 'buy') { out({ ok: false, symbol: sym, err: 'not open — nothing to add to' }); continue; }
  } catch { if (side === 'buy') { out({ ok: false, symbol: sym, err: 'venue truth down — BUY refused (a stale size would open a seat)' }); continue; } }
  if (!(qty > 0)) { out({ ok: false, symbol: sym, err: 'no size' }); continue; }

  const c = cm[vsym] || cm[sym] || null;
  const plc = c && Number.isFinite(c.sizePlace) ? c.sizePlace : 4;
  const m = Math.pow(10, plc);
  // floor to whole lots: ceil would turn a 25% slice of a 1-lot seat into a
  // 100% close (BTC 0.002 on the bybit demo is ONE lot — sizePlace 0). A
  // slice under one lot cannot be sent at all: say so instead of acting
  // wrongly or looking dead.
  let q = Math.floor(((qty * pct) / 100) * m + 1e-9) / m;
  if (q <= 0) { out({ ok: false, symbol: sym, err: `below one lot (seat ${qty}) — use CLOSE ALL` }); continue; }
  if (c) {
    const minSize = Math.max(+c.minTradeNum || 0,
      (+c.minTradeUSDT || 0) > 0 ? (+c.minTradeUSDT || 0) / Math.max(1e-9, +p.mark || 0) : 0);
    if (minSize > 0 && q < minSize) {
      out({ ok: false, symbol: sym, err: `below min ${round(minSize, plc)}` }); continue;
    }
  }
  const long = String(p.side || '').toUpperCase() === 'LONG';
  const orderSide = side === 'sell' ? (long ? 'sell' : 'buy') : (long ? 'buy' : 'sell');
  const tradeSide = side === 'sell' ? 'close' : 'open';
  if (DRY) { out({ ok: true, dry: true, symbol: sym, lane: 'demo-' + ex, side, pct, qty: q, orderSide, tradeSide }); continue; }
  try {
    // the per-call operator marker is Bybit's (its api() strips it); the
    // Bitget body spreads extra fields straight to the venue, so it gets
    // none — its operator hand is the env flag seat-scale sets above.
    const extra = ex === 'bybit' ? { operatorHand: true } : undefined;
    const r = await withTimeout(X.marketOrder(vsym, orderSide, q, tradeSide, extra), 20000, 'order');
    out({ ok: true, symbol: sym, lane: 'demo-' + ex, side, pct, qty: q, orderSide, tradeSide,
          orderId: (r && r.orderId) || (r && r.orderLinkId) || null });
  } catch (e) {
    out({ ok: false, symbol: sym, err: String((e && e.message) || e).slice(0, 140) });
  }
  await new Promise((r) => setTimeout(r, 120));
}
