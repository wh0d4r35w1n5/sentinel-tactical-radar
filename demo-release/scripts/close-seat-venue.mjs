// venue-authoritative close — looks up the seat on the venue itself (the
// ledger blind-drops live seats and 404'd real closes), then closes it.
//
// LANE-AWARE (operator 2026-12-04): the dashboard's close buttons are the
// money makers — they must close LIVE seats too, and they must be instant.
// The old copy hardcoded SENTINEL_EXEC=demo, so a live close looked up the
// demo book, found nothing, and fell back to cmd-close.json — which the
// aborting exec never drained. The adapter treats SENTINEL_EXEC as binary
// (exactly 'demo' = demo book, anything else = live), so every lane is an
// explicit exec+exchange pair. Order: explicit lane arg → all lanes, live
// books first. Market close, always: a close must happen now, not after a
// 6s maker attempt. Every lane is self-contained — one bad book (missing
// keys, venue outage) must never stop the others.
//
// usage: node close-seat-venue.mjs SYMBOL [live|demo]
import fs from 'node:fs';

// the operator's own hand: lets the bitget gate pass a reduceOnly
// close-positions flatten of a manual/boosted seat (this process only).
process.env.SENTINEL_OPERATOR_CLOSE = '1';
// tighter than the exec's 15s: this process only hunts seats, and one
// unresponsive venue must never eat the operator's whole click.
process.env.SENTINEL_API_TIMEOUT_MS = '4000';

const sym = (process.argv[2] || '').toUpperCase();
const want = (process.argv[3] || '').toLowerCase();
if (!sym) { console.log(JSON.stringify({ ok: false, err: 'symbol required' })); process.exit(2); }

const { makeExchange } = await import('/opt/sentinel/scripts/exchange/index.mjs');
const norm = (s) => String(s || '').toUpperCase().replace(/:BG$/, '');
const isBg = /:BG$/i.test(sym);
// synchronous write: console.log to a pipe is async on Linux and
// process.exit() can truncate the verdict the intake parses
const out = (o) => { try { fs.writeSync(1, JSON.stringify(o) + '\n'); } catch { console.log(JSON.stringify(o)); } process.exit(o.ok ? 0 : 3); };
const rd = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
// atomic: a torn live ledger would corrupt the exec's canonical book
const wr = (p, o) => { fs.writeFileSync(`${p}.tmp`, JSON.stringify(o)); fs.renameSync(`${p}.tmp`, p); };

// every book the dashboard can show. The dashboard's live rows are the
// bitget account (wealth-live.json), so bitget is the live book tried first.
const LANES = [
  { id: 'live-bitget', exec: 'live', ex: 'bitget' },
  { id: 'live-bybit', exec: 'live', ex: 'bybit' },
  { id: 'demo-bybit', exec: 'demo', ex: 'bybit' },
  { id: 'demo-bitget', exec: 'demo', ex: 'bitget' },
];
// A lane with no credentials must be skipped, not dialled: api.bybit.com
// from this box hung a whole 30s POST on a no-seat symbol (2026-12-04) and
// burned the browser's patience before any book was reached.
const hasKeys = (lane) => (lane.exec === 'live'
  ? (lane.ex === 'bybit' ? !!process.env.BYBIT_API_KEY : !!process.env.BITGET_API_KEY)
  : (lane.ex === 'bybit' ? !!process.env.BYBIT_DEMO_API_KEY : !!process.env.BITGET_DEMO_API_KEY));
// one poisoned venue must never eat the whole click
const withTimeout = async (pr, ms) => {
  let t;
  const timer = new Promise((r) => { t = setTimeout(() => r(null), ms); });
  try { return await Promise.race([pr, timer]); } finally { clearTimeout(t); }
};
// each book's OWN ledger only: a blind match on the wrong exchange would
// spend the lane's one close attempt on a seat it cannot see. live-ledger is
// the bybit live book (the exec's live mode), wealth-live is the bitget live
// account the dashboard's rows come from.
const ledgersFor = (lane) => lane.id === 'live-bybit'
  ? ['/opt/sentinel/api/live-ledger.json']
  : lane.id === 'live-bitget'
    ? ['/opt/sentinel/api/wealth-live.json']
    : [lane.ex === 'bybit'
      ? '/opt/sentinel/api/live-ledger.demo-bybit.json'
      : '/opt/sentinel/api/live-ledger.demo.json'];
// books disagree on shape: ledgers use {symbol,size,...}; the wealth book
// nests futures.positions as {k:'SYM:side', size, ...}.
const rowsOf = (ld) => {
  if (!ld) return [];
  if (Array.isArray(ld.positions)) return ld.positions;
  if (ld.futures && Array.isArray(ld.futures.positions))
    return ld.futures.positions.map((q) => {
      const [s0, s1] = String(q.k || '').split(':');
      return { symbol: s0, side: s1, size: q.size };
    });
  return [];
};
const rowFor = (ld, want) => rowsOf(ld).find((q) => norm(q.symbol || q.sym) === norm(want));

// the click knows its book: the dashboard sends the card's own lane id, so
// ONE venue call closes the seat instead of four blind probes (measured
// 2026-12-05: 28.8s to answer "not open" across all books, and a real AAPL
// demo close took 20s — the operator read that as a dead button). Unknown
// or absent hints keep the old order, and every lane stays a fallback: a
// close must never depend on the hint being right.
const laneById = (id) => LANES.find((l) => l.id === id);
const explicit = laneById(want);
let order = LANES;
if (explicit) order = [explicit, ...LANES.filter((l) => l !== explicit)];
else if (want === 'live') order = LANES.filter((l) => l.exec === 'live');
else if (want === 'demo') order = LANES.filter((l) => l.exec === 'demo');
// :BG IS the bitget demo seat — that book is hunted first, never last
if (isBg && !explicit) order = [
  ...order.filter((l) => l.id === 'demo-bitget'),
  ...order.filter((l) => l.id === 'live-bitget'),
  ...order.filter((l) => l.id !== 'demo-bitget' && l.id !== 'live-bitget'),
];
else if (isBg) order = [...order.filter((l) => l.ex === 'bitget'), ...order.filter((l) => l.ex !== 'bitget')];

const errors = [];
let liveTried = false; // a live book owns this symbol — never fall into demo afterwards
for (const lane of order) {
  if (lane.exec !== 'live' && liveTried) break;
  if (!hasKeys(lane)) continue;
  let X;
  let p = null;
  let blind = false;
  try {
    X = makeExchange({ ...process.env, SENTINEL_EXEC: lane.exec, SENTINEL_EXCHANGE: lane.ex });
    let pos = await withTimeout(X.getPos().catch(() => []), 3500);
    if (pos === null) {
      // a venue that did not answer in 3.5s will not answer in 7 more —
      // retrying a DEAD venue is how one click reached 30s (2026-12-04)
      errors.push(`${lane.id}: venue unresponsive`);
      if (lane.exec === 'live') { liveTried = true; continue; }
      continue;
    }
    p = (pos || []).find((q) => norm(q.symbol) === norm(sym) && +q.total > 0);
    for (let i = 0; !p && i < 2; i++) { // venue gets blind — one short retry, not 3x1.5s
      await new Promise((r) => setTimeout(r, 700));
      pos = await withTimeout(X.getPos().catch(() => []), 3500);
      if (pos === null) break; // blind is not dead — stop retrying
      p = (pos || []).find((q) => norm(q.symbol) === norm(sym) && +q.total > 0);
    }
    if (!p) {
      // blind fallback: the book's ledger is the fallback truth. A reduceOnly
      // close can never open a position, so closing on ledger-side/size is
      // safe even if the venue already lost sight of the seat.
      for (const L of ledgersFor(lane)) {
        const lp = rowFor(rd(L), sym);
        const total = +(lp?.size ?? lp?.total ?? 0);
        if (lp && total > 0) { p = { side: lp.side || lp.holdSide, total }; blind = true; break; }
      }
    }
  } catch (e) {
    errors.push(`${lane.id}: ${String(e.message || e).slice(0, 60)}`);
    continue;
  }
  if (!p) continue;

  const side = /short|sell/i.test(String(p.side)) ? 'short' : 'long';
  const vsym = norm(sym); // the venue never knows the :BG book tag
  // bybit: cancelAllPlans. bitget: getPlans + cancelPlanOrders (the plan
  // cancel is a gated machine write, so on a manual seat it throws and is
  // skipped — the venue's close-positions owns those plans).
  try {
    if (typeof X.cancelAllPlans === 'function') await X.cancelAllPlans(vsym);
    else if (typeof X.getPlans === 'function' && typeof X.cancelPlanOrders === 'function') {
      const plans = await X.getPlans(vsym).catch(() => []);
      const groups = new Map();
      for (const o of plans || []) {
        const t = o.planType || 'normal_plan';
        if (!o.orderId) continue;
        if (!groups.has(t)) groups.set(t, []);
        groups.get(t).push(String(o.orderId));
      }
      for (const [t, ids] of groups) await X.cancelPlanOrders(vsym, t, ids).catch(() => {});
    }
  } catch {}
  const t0 = Date.now();
  let cr = null;
  try {
    // a poisoned venue must not hang the click; 12s is generous for a
    // reduceOnly market flatten and well inside the intake's own limit
    cr = await withTimeout(X.closePosition(vsym, side), 12000);
    if (cr == null) {
      errors.push(`${lane.id} close: timed out`);
      if (lane.exec === 'live') { liveTried = true; continue; }
      continue;
    }
  } catch (e) {
    errors.push(`${lane.id} close: ${String(e.message || e).slice(0, 80)}`);
    if (lane.exec === 'live') { liveTried = true; continue; } // try the other live book, never demo
    continue;
  }
  // bybit resolves {ok:false,error} without throwing — a silent ✓ on a
  // close that never fired is the one answer the operator must never get.
  if (cr && cr.ok === false) {
    errors.push(`${lane.id} close: ${String(cr.error || 'refused').slice(0, 80)}`);
    if (lane.exec === 'live') { liveTried = true; continue; }
    continue;
  }
  const ms = Date.now() - t0;

  // display update. demo books: journal the fill + patch the book's ledger so
  // the dashboard's position and equity move on the same click. live books:
  // the exec owns its journal (root-owned), so only the live ledger's position
  // list is patched best-effort — the seat disappears from the dashboard even
  // while the exec is between cycles.
  let net = null;
  try {
    if (lane.exec === 'live') {
      for (const L of ledgersFor(lane)) {
        const ll = rd(L);
        if (!ll) continue;
        let hit = false;
        if (Array.isArray(ll.positions)) {
          const before = ll.positions.length;
          ll.positions = ll.positions.filter((q) => norm(q.symbol) !== norm(sym));
          hit = before !== ll.positions.length;
        }
        if (ll.futures && Array.isArray(ll.futures.positions)) {
          const before = ll.futures.positions.length;
          ll.futures.positions = ll.futures.positions.filter((q) => norm(String(q.k || '').split(':')[0]) !== norm(sym));
          hit = hit || before !== ll.futures.positions.length;
        }
        if (!hit) continue;
        ll.actions = [...(ll.actions || []).slice(-60), `🔴 ${sym} closed — dashboard close (market, ${ms}ms)`];
        wr(L, ll);
      }
    } else {
      await new Promise((r) => setTimeout(r, 800));
      const fills = await X.getFills({ limit: 60 }).catch(() => []);
      const mine = (fills || []).filter((x) => String(x.symbol || '').toUpperCase() === norm(sym) && String(x.tradeSide || '') === 'close' && +x.cTime >= t0 - 90e3);
      const F = `/opt/sentinel/state/demo-fills-${lane.ex}.json`;
      const fj = rd(F) || { fills: [] };
      fj.fills = fj.fills || [];
      const have = new Set(fj.fills.map((x) => String(x.tradeId || '')));
      let prof = 0, fee = 0;
      for (const x of mine) {
        if (have.has(String(x.tradeId || ''))) continue;
        const f = (x.feeDetail || []).reduce((a, d) => a + Math.abs(+d.totalFee || 0), 0);
        const pr = +(x.closedPnl || x.profit || 0) || 0;
        fee += f; prof += pr;
        fj.fills.push({ tradeId: x.tradeId, orderId: x.orderId, symbol: sym, side: side === 'long' ? 'sell' : 'buy', price: +x.price, size: +x.baseVolume, notionalUsd: +x.quoteVolume, fee: f, profit: pr, tradeSide: 'close', ts: +x.cTime || Date.now(), src: 'manual-close' });
      }
      wr(F, fj);
      if (prof || fee) {
        const L = ledgersFor(lane)[0];
        const ll = rd(L);
        if (ll) {
          const dn = +(prof - fee).toFixed(4);
          net = dn;
          if (ll.equityUsd != null) ll.equityUsd = +(ll.equityUsd + dn).toFixed(4);
          if (ll.epochNetUsd != null) ll.epochNetUsd = +(ll.epochNetUsd + dn).toFixed(4);
          wr(L, ll);
        }
      }
    }
  } catch {}

  out({ ok: true, symbol: sym, lane: lane.id, side, mode: blind ? 'blind-ledger' : 'market', ms, ...(net != null ? { net } : {}) });
}

out({ ok: false, symbol: sym, err: `${sym} not an open position on any book`, tried: errors });
