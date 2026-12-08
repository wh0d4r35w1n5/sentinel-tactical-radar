import fs from 'fs';
// SENTINEL_ONE_SIDE=1 — the book trades ONE direction at a time, and BTC
// calls it (operator order 2026-11-29): "if you would long btc everything
// is long; if you would short btc everything is short. If the thesis is
// invalidated we don't hold onto dogshit — on mass."
//
// btcDirection(): the book's committed direction, resolved in order:
//   1. an open BTCUSDT seat (committed capital = the strongest vote)
//   2. timeflow.json BTCUSDT.moneyBias — the engine's own BTC verdict
//      (same signal the deploy loop reads for its direction picks)
//   3. sector-scan.json CRYPTO-MAJOR lead BTC ch — tape truth fallback
// Direction persistence is tracked in state/btc-direction.json:
// {dir, sinceMs, at, src} — entries gate on `dir` live; the armor's
// flip-kill only mass-culls contra seats once the new dir has held
// ARMOR_FLIP_CONFIRM_MS (default 120s) so tape twitch can't whip the book.
const DIR_FILE = '/opt/sentinel/state/btc-direction.json';
const TF_FILE = '/opt/sentinel/state/timeflow.json';
const SS_FILE = '/opt/sentinel/state/sector-scan.json';
const FLOW_FILE = '/opt/sentinel/state/aggflow.json';

// SENTINEL_FLOW_GATE — aggregated taker-flow (aggr.trade signal, operator
// order 2026-11-29: "use aggr.trade for everything — demo and live").
// flowScore(sym): composite [-3..+3] from aggflow.json (d15 sign + big-clip
// skew + d5 agreement). |score|>=2 opposing a direction = hard veto; stale
// (>2min) or missing = neutral 0. flowConflicts(dir): BTC flow fights a
// resolved direction — non-seat resolutions get vetoed; committed capital
// still wins outright.
export function flowScore(sym) {
  try {
    const st = fs.statSync(FLOW_FILE);
    if (Date.now() - st.mtimeMs > 120e3) return 0;
    const c = (JSON.parse(fs.readFileSync(FLOW_FILE, 'utf8'))?.coins || {})[sym];
    return c ? (+c.score || 0) : 0;
  } catch { return 0; }
}
function flowConflicts(dir) {
  if (process.env.SENTINEL_FLOW_ORACLE !== '1') return false;
  const s = flowScore('BTCUSDT');
  return (dir === 'long' && s <= -2) || (dir === 'short' && s >= 2);
}
function flowHold(dir, src) {
  if (!flowConflicts(dir)) return writeDir(dir, src);
  try {
    const prev = JSON.parse(fs.readFileSync(DIR_FILE, 'utf8'));
    if ((prev.dir === 'long' || prev.dir === 'short') && prev.dir !== dir && Date.now() - (prev.at || 0) < 900e3)
      return { dir: prev.dir, sinceMs: prev.sinceMs };
  } catch {}
  return { dir: null, sinceMs: 0 };
}

function sideOf(p) {
  const s = String(p.holdSide || p.side || '').toLowerCase();
  return s === 'sell' || s === 'short' ? 'short' : s === 'buy' || s === 'long' ? 'long' : null;
}

function writeDir(dir, src) {
  try {
    const prev = JSON.parse(fs.readFileSync(DIR_FILE, 'utf8'));
    const since = prev.dir === dir ? (prev.sinceMs || Date.now()) : Date.now();
    fs.writeFileSync(DIR_FILE, JSON.stringify({ dir, sinceMs: since, at: Date.now(), src }));
    return { dir, sinceMs: since };
  } catch {
    try { fs.writeFileSync(DIR_FILE, JSON.stringify({ dir, sinceMs: Date.now(), at: Date.now(), src })); } catch {}
    return { dir, sinceMs: Date.now() };
  }
}

export async function btcDirection(X) {
  // 1) committed capital — an open BTC seat IS the direction
  try {
    const btc = (await X.getPos()).find(p => /^BTC/.test(p.symbol || '') && (+p.total || +p.size || 0) > 0);
    if (btc) { const s = sideOf(btc); if (s) return writeDir(s, 'btc-seat'); }
  } catch {}
  // cross-lane BTC seat: the other book may hold BTC this adapter can't see
  for (const f of ['/opt/sentinel/api/live-ledger.demo-bybit.json', '/opt/sentinel/api/live-ledger.demo.json', '/opt/sentinel/api/live-ledger.json']) {
    try {
      const d = JSON.parse(fs.readFileSync(f, 'utf8'));
      const btc = (d.positions || []).find(p => /BTC/.test(p.symbol || ''));
      if (btc) { const s = sideOf(btc); if (s) return writeDir(s, 'btc-seat@' + f.split('/').pop()); }
    } catch {}
  }
  // 2) the engine's own verdict — timeflow moneyBias for BTC AND ETH must
  //    agree (operator order 2026-11-30: "all trades same direction, matching
  //    direction of btc and eth, it's dynamic"). One-sided tape = no
  //    committed direction — the book waits for agreement instead of
  //    trading a coin-flip regime. Fresh <90s.
  try {
    const st = fs.statSync(TF_FILE);
    if (Date.now() - st.mtimeMs < 90e3) {
      const coins = JSON.parse(fs.readFileSync(TF_FILE, 'utf8'))?.coins || {};
      const mbB = coins?.BTCUSDT?.moneyBias, mbE = coins?.ETHUSDT?.moneyBias;
      // PATCH (2026-12-01): 'flat' is a lean, not a veto — BTC bull + ETH
      // flat = long (flat means the flow read is unconfirmed, not contra).
      // Only an ACTIVE opposite bias (bull vs bear) blocks direction.
      const bullB = mbB === 'bull', bearB = mbB === 'bear', bullE = mbE === 'bull', bearE = mbE === 'bear';
      if ((bullB && !bearE) || (bullE && !bearB))
        return flowHold('long', 'timeflow-btc+eth');
      if ((bearB && !bullE) || (bearE && !bullB))
        return flowHold('short', 'timeflow-btc+eth');
      if ((mbB === 'bull' || mbB === 'bear') && (mbE === 'bull' || mbE === 'bear') && mbB !== mbE) {
        // BTC/ETH disagree — hold the last committed dir for the same
        // 15min conflict window flowHold uses, then go neutral.
        try {
          const prev = JSON.parse(fs.readFileSync(DIR_FILE, 'utf8'));
          if ((prev.dir === 'long' || prev.dir === 'short') && Date.now() - (prev.at || 0) < 900e3)
            return { dir: prev.dir, sinceMs: prev.sinceMs };
        } catch {}
        return { dir: null, sinceMs: 0 };
      }
    }
  } catch {}
  // 3) tape fallback — sector-scan BTC lead change, deadband holds prior dir
  try {
    const ss = JSON.parse(fs.readFileSync(SS_FILE, 'utf8'));
    const lead = (ss?.sectors?.['CRYPTO-MAJOR']?.lead || []).find(l => /BTC/.test(l.s || ''));
    const ch = +(lead?.ch ?? 0);
    if (ch >= 0.15) return flowHold('long', 'sector-tape');
    if (ch <= -0.15) return flowHold('short', 'sector-tape');
    // neutral tape — hold the last committed direction if still fresh (<15m)
    const prev = JSON.parse(fs.readFileSync(DIR_FILE, 'utf8'));
    if (Date.now() - (prev.at || 0) < 900e3 && (prev.dir === 'long' || prev.dir === 'short'))
      return { dir: prev.dir, sinceMs: prev.sinceMs };
  } catch {}
  return { dir: null, sinceMs: 0 };
}

export function oneSideLedgers() {
  return (process.env.SENTINEL_ONE_SIDE_LEDGERS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
}

// legacy fallback: majority side of open seats when the BTC oracle is null
export async function bookSide(X, ledgerFiles = oneSideLedgers()) {
  const tally = { long: 0, short: 0 };
  try {
    for (const p of (await X.getPos()) || []) {
      if ((+p.total || +p.size || 0) <= 0) continue;
      const s = sideOf(p); if (s) tally[s]++;
    }
  } catch {}
  for (const f of ledgerFiles) {
    try {
      const d = JSON.parse(fs.readFileSync(f, 'utf8'));
      for (const p of (d.positions || [])) { const s = sideOf(p); if (s) tally[s]++; }
    } catch {}
  }
  if (!tally.long && !tally.short) return null;
  return tally.short > tally.long ? 'short' : 'long';
}

// the gate every open path calls: returns the direction entries must take
// (BTC oracle first, book majority fallback, null = flat/free)
export async function committedSide(X, ledgerFiles = oneSideLedgers()) {
  const b = await btcDirection(X);
  if (b.dir) return b.dir;
  return bookSide(X, ledgerFiles);
}
