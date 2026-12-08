// hands-off.mjs — the ONE ownership classifier every machine lane shares.
//
// Operator order 2026-12-04: ALL manual trades and ALL boosted voucher trades
// (Bitget grant/coupon margin) are NEVER touched — no SL, no TP, no plan
// cancel, no trim, no close, no leverage change. The machine's OWN seats
// (proven api provenance) stay fully covered. The MSTR boosted-voucher long
// (2026-12-04) was written to by a machine lane and the voucher credit
// burned; unknown ownership therefore fails CLOSED — a seat is covered only
// when its machine ownership is PROVEN. Operator order 2026-12-05: NO
// symbol is hands-off — only MANUAL trades (a seat the machine cannot
// prove) and BOOSTED voucher trades. Symbol holds are retired.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

// operator-declared hands-off: manual-book (exec fill attribution),
// cmd-manual-hold (operator command), env — minus cmd-machine-manage
// (explicit handover to the machine).
export function declaredManual(root = ROOT) {
  // operator order 2026-12-05: NO symbol is ever hands-off. The
  // symbol-level declaration paths (manual-book, cmd-manual-hold, env) are
  // retired — they no longer block entries, management or protection by
  // symbol. Only a MANUAL trade (a seat the machine cannot prove) and a
  // BOOSTED voucher trade are hands-off, decided per seat.
  void root;
  return new Set();
}

// Bitget voucher/coupon seat: the boost credit backs the margin and only the
// realised PROFIT is kept — a machine close or trim at a loss burns it.
// The venue has shipped the credit under `grant` and under `coupon` (and both
// at once, one of them zero); reading only the first present field missed it.
export const isBoosted = (p) =>
  +(((p && p.grant) ?? 0)) > 0 || +(((p && p.coupon) ?? 0)) > 0;

export function seatSide(p) {
  const s = String(p?.holdSide ?? p?.side ?? '').toLowerCase();
  if (s === 'long' || s === 'buy') return 'long';
  if (s === 'short' || s === 'sell') return 'short';
  return '';
}

// local proof sources, cached 2s — a lane calling handsOff() without passing
// context still gets the engine ledger and the seat proofs, not a blind guess.
let stateCache = { at: 0, root: null, seats: {}, ledger: [] };
export function stateTruth(root = ROOT) {
  if (stateCache.root === root && Date.now() - stateCache.at < 2000) return stateCache;
  stateCache = {
    at: Date.now(), root,
    seats: read(path.join(root, 'state', 'machine-seats.json')) || {},
    ledger: read(path.join(root, 'api', 'live-ledger.json'))?.entriesLog || [],
  };
  return stateCache;
}

// Operator instant-entry seats are hands-off by CONSTRUCTION: the bybit exec
// stamps every fill enterPointSource:'api', so a fresh seat's own api fills
// "prove" it machine even when the operator opened it. The instant marker is
// the only seat-instance record of his entry — match symbol + cTime (entry ts
// is within ~1s of the venue cTime) and veto, regardless of marker status:
// a transient position-gone read has wrongly flipped a live seat to 'closed'
// (WOOUSDT 2026-12-06 — the armor then runged it and BE-closed it).
const instantMarkers = { at: 0, mtime: 0, list: [] };
function declaredInstantSeat(sym, ct) {
  if (!sym || !(ct > 0)) return false;
  try {
    const file = path.join(ROOT, "state", "instant-seats.json");
    const mtime = +fs.statSync(file).mtimeMs;
    if (instantMarkers.at === 0 || mtime !== instantMarkers.mtime) {
      const j = JSON.parse(fs.readFileSync(file, "utf8"));
      instantMarkers.list = Array.isArray(j.seats) ? j.seats : [];
      instantMarkers.mtime = mtime;
      instantMarkers.at = Date.now();
    }
    return instantMarkers.list.some((s) => s && s.symbol &&
      String(s.symbol).toUpperCase() === sym &&
      +s.ts > 0 && Math.abs(+s.ts - ct) <= 5000);
  } catch { return false; }
}

// machine ownership proof, strongest first:
//   seat      — state/machine-seats.json pinned to this exact cTime
//   ledger    — the engine journaled this exact seat (its own fill's cTime)
//   fills     — this seat's own open fills (same side, ±2s of its cTime) are
//               all api-sourced (enterPointSource)
//   fresh     — OPT-IN (freshAdd window ms, demo armorer only): a FRESH
//               same-side api open fill on the EXISTING seat, at/after its
//               cTime and inside the window
//
// There is deliberately NO loose or one-sided time-window match: a machine
// fill after a hand open (or on the other side) must never prove the hand's
// seat as the machine's — that is the exact MSTR boosted-voucher burn.
// No proof = the seat belongs to the operator.
export function machineProof(p, { seats = {}, ledger = [], fills = null, freshAdd = 0 } = {}) {
  const sym = String(p?.symbol || '').toUpperCase();
  const ct = +p?.cTime || 0;
  const side = seatSide(p);
  // A declared instant seat is NEVER machine, whatever the fills say.
  if (declaredInstantSeat(sym, ct)) return null;
  // A pin is only trusted in the v2 shape written by pinMachineSeat /
  // pinOwnOpenSeat. Legacy numeric pins were written by the loose,
  // side-blind rule (exactly the MSTR-burn pins), so they are IGNORED —
  // fail closed; the fixed writers re-pin genuine machine seats.
  const pin = ct > 0 && seats ? seats[`${sym}:${side}`] : undefined;
  if (pin && typeof pin === 'object' && +pin.v === 2 && +pin.ct === ct) return 'seat';
  if (ct > 0 && Array.isArray(ledger) && ledger.some((e) =>
    e && String(e.symbol).toUpperCase() === sym && +e.seatCtime === ct)) return 'ledger';
  // A seat whose cTime is unknown is NEVER proven by fills: `opens.slice(0,1)`
  // used to prove any seat the machine had ever opened on the symbol.
  if (Array.isArray(fills) && ct > 0) {
    // the seat's OWN open fills: same symbol AND same side, at/after its
    // cTime. A side-blind match proved a manual short on a machine long's
    // api fill a second earlier — the MSTR burn, one hedge away.
    const opens = fills.filter((f) => f &&
      String(f.symbol).toUpperCase() === sym &&
      String(f.tradeSide || '').toLowerCase() === 'open' &&
      seatSide(f) === side &&
      Math.abs(+(f.cTime || f.ts || 0) - ct) <= 2000);
    if (opens.length && opens.every((f) => String(f.enterPointSource || '').toLowerCase() === 'api')) return 'fills';
  }
  // Opt-in (`freshAdd` = window ms) for the demo armorer: a FRESH api fill on
  // an EXISTING position also proves machine ownership. An instant ⚡ or a
  // lane add lands on a seat whose cTime is much older, so the ±2s own-open
  // rule above can never match it (ICNTUSDT: cTime 11-05, fill 12-07) and the
  // seat sat hands-off with no BE, trail or rungs. Still side-scoped, still
  // open-side, still api-sourced, still at/after the seat's cTime, and the
  // fill must be inside the window — the loose later-fill rule that burned
  // the MSTR voucher stays dead for every caller that does not ask for this.
  if (freshAdd > 0 && Array.isArray(fills) && ct > 0) {
    const now = Date.now();
    const add = fills.some((f) => {
      const ts = +(f?.cTime || f?.ts || 0);
      return f &&
        String(f.symbol).toUpperCase() === sym &&
        String(f.tradeSide || '').toLowerCase() === 'open' &&
        seatSide(f) === side &&
        String(f.enterPointSource || '').toLowerCase() === 'api' &&
        ts > ct && now - ts <= freshAdd;
    });
    if (add) return 'fresh';
  }
  return null;
}

// The ONE writer of state/machine-seats.json. The watcher, liq-guard and
// demo-armor each decided a pin locally with a side-blind, later-fill,
// cTime-0-fallback rule: a manual LONG at cTime 1000 was pinned as the
// machine's by a machine api SHORT fill at 2000, and a machine lane then
// closed the operator's trade (the MSTR voucher burn) — live on the box.
// A pin is written only when machineProof proves the seat by its OWN
// same-side api fills, and a pin that a looser rule left for this exact
// seat's cTime is REMOVED (fail closed) — never kept.
const writeAtomic = (file, obj) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(obj));
  fs.renameSync(file + '.tmp', file);
};

export function pinMachineSeat(p, fills, root = ROOT, { freshAdd = 0 } = {}) {
  const sym = String(p?.symbol || '').toUpperCase();
  const side = seatSide(p);
  const ct = +p?.cTime || 0;
  if (!sym || !side || !(ct > 0)) return false;
  const file = path.join(root, 'state', 'machine-seats.json');
  const seats = read(file) || {};
  const key = `${sym}:${side}`;
  const proof = machineProof(p, { seats, fills, freshAdd });
  if (proof === 'fills' || proof === 'seat' || proof === 'fresh') {
    const cur = seats[key];
    if (cur && typeof cur === 'object' && +cur.v === 2 && +cur.ct === ct) return true;
    seats[key] = { ct, v: 2 };
    try {
      writeAtomic(file, seats);
      stateCache.at = 0; // a pin written is truth now, not 2s from now
      return true;
    } catch { return false; }
  }
  // Unproven: drop a pin a looser rule left for this exact cTime. Only
  // when the venue answered with this symbol's fills (a manual seat proof);
  // a failed fetch must not wipe a genuine machine pin.
  const hasFills = Array.isArray(fills) &&
    fills.some((f) => f && String(f.symbol).toUpperCase() === sym);
  // Drop ONLY a legacy numeric pin (the loose rule's output). A v2 pin at
  // this exact cTime already proves the seat above, so a v2 pin reaches
  // here only for a DIFFERENT seat's cTime (inert) and is never touched.
  if (hasFills && typeof seats[key] === 'number' && +seats[key] === ct) {
    delete seats[key];
    try { writeAtomic(file, seats); stateCache.at = 0; } catch { }
  }
  return false;
}

// Drop a pin for a seat that must never carry one (a boosted voucher seat).
// The exec used to write the file itself from a stale in-memory copy, which
// could clobber pins written earlier in the same cycle.
export function unpinMachineSeat(p, root = ROOT) {
  const sym = String(p?.symbol || '').toUpperCase();
  const side = seatSide(p);
  if (!sym || !side) return false;
  const file = path.join(root, 'state', 'machine-seats.json');
  const seats = read(file) || {};
  const key = `${sym}:${side}`;
  if (!(key in seats)) return false;
  delete seats[key];
  try { writeAtomic(file, seats); stateCache.at = 0; return true; } catch { return false; }
}

// The loop opened the seat itself — the one pin proof that needs no fills.
export function pinOwnOpenSeat(symbol, side, cTime, root = ROOT) {
  const sym = String(symbol || '').toUpperCase();
  const s = String(side || '').toLowerCase();
  const ct = +cTime || 0;
  if (!sym || (s !== 'long' && s !== 'short') || !(ct > 0)) return false;
  const file = path.join(root, 'state', 'machine-seats.json');
  const seats = read(file) || {};
  const key = `${sym}:${s}`;
  const cur = seats[key];
  if (cur && typeof cur === 'object' && +cur.v === 2 && +cur.ct === ct) return true;
  seats[key] = { ct, v: 2 };
  try { writeAtomic(file, seats); stateCache.at = 0; return true; } catch { return false; }
}

// Async proof for lanes with their own transport: the seat's own per-symbol
// fills (2s cache) then the shared classifier — lanes missing this fetch
// treated every machine seat as unproven and skipped its protection.
const fillCache = new Map();
export async function handsOffAsync(p, transport, ctx = {}) {
  const ct = +p?.cTime || 0;
  const sym = String(p?.symbol || '').toUpperCase();
  let fills = null;
  if (ct > 0 && sym) {
    const since = ct - 5000;
    const key = `${sym}:${since}`;
    const hit = fillCache.get(key);
    if (hit && Date.now() - hit.at < 2000) fills = hit.rows;
    else {
      const d = await transport('GET', '/api/v2/mix/order/fills', {
        qs: `productType=USDT-FUTURES&symbol=${sym}&startTime=${since}&limit=100`,
      }).catch(() => null);
      const l = d?.fillList || d?.fills || d;
      fills = Array.isArray(l) ? l : [];
      fillCache.set(key, { at: Date.now(), rows: fills });
    }
  }
  return handsOff(p, { ...ctx, fills });
}

// The operator's EXPLICIT hold: cmd-manual-hold + env, minus cmd-machine-manage.
// Symbol-absolute — an explicit hold is never overridden by a proof.
export function explicitHold(root = ROOT) {
  // retired with declaredManual (operator order 2026-12-05): no symbol holds.
  void root;
  return new Set();
}

// Returns the reason a seat is hands-off, or false when the machine owns it.
// Order matters: boosted voucher (absolute) -> explicit hold (absolute) ->
// machine proof. A DERIVED manual-book label (fill-source attribution) only
// suppresses an unproven seat — it must never disarm the machine's own proven
// seat: the MSTR machine short must keep its SL/TP even after a hand/ios fill
// put MSTR in manual-book.
export function handsOff(p, ctx = {}) {
  // seat size: bitget carries `total`, bybit carries `size` — a guard that
  // read only `total` returned false ("machine owns it") for EVERY bybit
  // seat, which silently disarmed the whole bybit gate.
  const size = +((p && (p.total ?? p.size ?? p.qty)) || 0);
  if (!p || !(size > 0)) return false;
  if (isBoosted(p)) return 'boosted';
  const root = ctx.root || ROOT;
  const t = stateTruth(root);
  if (machineProof(p, { seats: ctx.seats ?? t.seats, ledger: ctx.ledger ?? t.ledger, fills: ctx.fills ?? null }))
    return false;
  // operator order 2026-12-05: no SYMBOL is ever hands-off. A seat the
  // machine cannot prove is the operator's MANUAL trade — hands-off to the
  // machine (the operator's own dashboard close still passes with
  // SENTINEL_OPERATOR_CLOSE). ctx.declared/ctx.explicit are ignored.
  return 'manual';
}

// The bybit adapter's own money paths — kept beside the bitget list so a
// path can never drift from what the adapter actually calls (the first cut
// listed switch-mode, which no call site used, and missed switch-isolated,
// the path setLeverage really fires).
export const BYBIT_MUTATING = Object.freeze([
  '/v5/order/create',
  '/v5/order/cancel',
  '/v5/order/cancel-all',
  '/v5/position/trading-stop',
  '/v5/position/switch-isolated',
  '/v5/position/set-leverage',
  // moving collateral can starve a manual seat's margin just as surely as a
  // close can lose it, and it names no symbol — the gate refuses it outright.
  '/v5/asset/transfer/inter-transfer',
]);

// The blocking set of mutations every lane shares (spot writes carry no seat).
export const MUTATING_PATHS = Object.freeze([
  '/api/v2/mix/order/place-order',
  '/api/v2/mix/order/place-tpsl-order',
  '/api/v2/mix/order/cancel-order',
  '/api/v2/mix/order/cancel-plan-order',
  '/api/v2/mix/order/close-positions',
  '/api/v2/mix/account/set-leverage',
  '/api/v2/mix/account/set-margin-mode',
  '/api/v2/mix/account/set-margin',
  // the futures→spot sweep: it names no symbol, so it can starve a manual
  // seat's margin without ever touching the seat itself
  '/api/v2/spot/wallet/transfer',
  // a spot order spends the same USDT that backs a manual seat's margin; it
  // is gated by symbol, so a manual BTCUSDT seat blocks a spot BTCUSDT buy
  '/api/v2/spot/trade/place-order',
]);
