// auto-rearm.mjs — shared auto re-arm controller for every SENTINEL entry trigger.
// Operator order 2026-11-22: "the bot must re-arm itself automatically after it
// gets triggered — for everything". Replaces hand epoch resets / cmd-override
// re-arms with one mechanical lifecycle:
//
//   trip -> cooldown (60m, x2 per repeat trip inside 24h, cap 24h)
//        -> re-arm: rolling-window breakers re-base (per-breaker epoch),
//           survival rails re-base their baseline, file latches are acked
//        -> probation (risk x0.5) until 3 consecutive net-positive closes;
//           a re-trip during probation doubles the cooldown again.
//   per symbol: a losing close benches the symbol 30m x2 per consecutive
//   loss (cap 24h) — the DGAI open->trim->close->re-open loop stops here.
//
// ENTRIES ONLY. Nothing in this module closes, loosens or delays an exit, a
// stop or a TP. Every public call is fail-safe: on any internal error a gate
// returns the raw trigger verdict (pre-patch behaviour); the symbol gate FAILS
// CLOSED (blocked). No state write ever happens without the lock.
//
// State: state/auto-rearm.json (demo books pass their own file). Shared by
// sentinel-live-exec, sentinel-rapid, sentinel-bitget-watch-live and
// sentinel-deploy-manager: every write = O_EXCL lock -> re-read -> per-key
// mutate -> tmp file + rename, so concurrent writers never lose each other's
// keys and readers never see a torn file.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_FILE = path.join(HERE, '..', 'state', 'auto-rearm.json');

const num = (v, d) => (v === undefined || v === null || String(v).trim() === '' || !Number.isFinite(+v) ? d : +v);
// unset = OFF for the master switch and the operator/survival scopes (opt-in via the drop-in only)
const flag = (v, d = true) => (v === undefined || v === null || String(v).trim() === '' ? d : !/^(0|false|off|no)$/i.test(String(v).trim()));
const sleepSync = (ms) => {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch { const e = Date.now() + ms; while (Date.now() < e) { /* spin */ } }
};

export function rearmKnobs(env = process.env) {
  return {
    enabled: flag(env.AUTO_REARM, false),                                        // master switch
    baseMs: num(env.AUTO_REARM_COOLDOWN_MIN, 60) * 60e3,                  // first-trip cooldown
    capMs: num(env.AUTO_REARM_CAP_MIN, 1440) * 60e3,                      // cooldown ceiling
    repeatWindowMs: num(env.AUTO_REARM_REPEAT_WINDOW_MIN, 1440) * 60e3,   // repeat trips inside this double
    rebase: flag(env.AUTO_REARM_REBASE),                                  // per-breaker epoch on re-arm
    probation: flag(env.AUTO_REARM_PROBATION),
    probationMul: num(env.AUTO_REARM_PROBATION_RISK_MUL, 0.5),
    probationWins: num(env.AUTO_REARM_PROBATION_WINS, 3),
    probationRetripMul: num(env.AUTO_REARM_PROBATION_RETRIP_MUL, 2),
    survival: flag(env.AUTO_REARM_SURVIVAL, false),                              // kill-switch / daily halt / floor / massacre
    cmdHalt: flag(env.AUTO_REARM_CMD_HALT, false),                               // telegram cmd-halt latch
    maintenance: flag(env.AUTO_REARM_MAINTENANCE),                        // execution-maintenance latch
    minSeatEquityUsd: num(env.AUTO_REARM_MIN_SEAT_EQUITY_USD, 0),         // 0 = derive from min notional / lev
    minNotionalUsd: num(env.AUTO_REARM_MIN_NOTIONAL_USD, 5),              // Bitget USDT-M minTradeUSDT
    maxLev: num(env.AUTO_REARM_MAX_LEV, num(env.SENTINEL_MAX_LEV, 15)),
    // absolute, NON-rebasing survival stop: a sticky latch no re-arm clears
    // (manual only: delete "hardLatch" from the state file, or set
    // AUTO_REARM_HARD_LATCH_ACK=<hardLatch.at>). Trips when equity < hard floor
    // or equity sits AUTO_REARM_MAX_CUM_DD_PCT below the all-time anchor peak.
    hardFloorUsd: num(env.AUTO_REARM_HARD_FLOOR_USD, 0.5),
    maxCumDdPct: num(env.AUTO_REARM_MAX_CUM_DD_PCT, 75),
    anchorUsd: num(env.AUTO_REARM_ANCHOR_USD, 0),                         // 0 = first equity seen, then running max
    hardLatchAck: String(env.AUTO_REARM_HARD_LATCH_ACK || ''),
    contractsFile: env.AUTO_REARM_CONTRACTS_FILE || '',
    floorRebaseFrac: num(env.AUTO_REARM_FLOOR_REBASE_FRAC, 0.5),          // re-based floor = equity x frac
    sym: flag(env.AUTO_REARM_SYMBOL),                                     // per-symbol loss backoff
    symBaseMs: num(env.AUTO_REARM_SYM_COOLDOWN_MIN, 30) * 60e3,
    symCapMs: num(env.AUTO_REARM_SYM_CAP_MIN, 1440) * 60e3,
    symResetMs: num(env.AUTO_REARM_SYM_RESET_MIN, 1440) * 60e3,           // loss streak forgets after this
    symGroupMs: num(env.AUTO_REARM_SYM_GROUP_SEC, 90) * 1e3,              // rung partials = one close event
    symScratchFrac: num(env.AUTO_REARM_SYM_SCRATCH_FRAC, 0),              // |net| <= frac x notional = scratch
    lockMs: num(env.AUTO_REARM_LOCK_MS, 750),
    staleLockMs: num(env.AUTO_REARM_STALE_LOCK_MS, 5000),
  };
}

const blank = () => ({ v: 1, triggers: {}, probation: { active: false }, symbols: {}, seen: {}, log: [], updatedAt: 0 });

// normalise exchange fills (raw Bitget v2), real-fills.json rows and
// trade-chain rows into { id, sym, side:'open'|'close', ts, net, notional }
export function normFill(f) {
  if (!f || typeof f !== 'object') return null;
  const sym = String(f.symbol || f.sym || '').toUpperCase();
  const side = String(f.tradeSide || '').toLowerCase();
  if (!sym || (side !== 'open' && side !== 'close')) return null;
  const ts = +f.ts || +f.cTime || +f.uTime || 0;
  if (!(ts > 0)) return null;
  let fee = f.fee;
  if (fee === undefined && Array.isArray(f.feeDetail)) fee = f.feeDetail.reduce((a, d) => a + (+d.totalFee || +d.fee || 0), 0);
  const pnl = +(f.profit ?? f.pnl ?? 0) || 0;
  const size = +(f.size ?? f.qty ?? f.baseVolume ?? 0) || 0;
  const px = +(f.price ?? f.px ?? f.priceAvg ?? 0) || 0;
  return {
    id: String(f.tradeId || f.id || `${sym}:${ts}:${side}:${size}`),
    sym, side, ts,
    net: side === 'close' ? pnl - Math.abs(+fee || 0) : 0,
    notional: Math.abs(size * px),
  };
}

export function createAutoRearm({ file = DEFAULT_FILE, now = () => Date.now(), env = process.env, proc } = {}) {
  const K = rearmKnobs(env);
  const who = proc || env.AUTO_REARM_PROC || path.basename(process.argv[1] || 'node');
  const lockPath = `${file}.lock`;

  // strict reads (inside mutate) never fall back to a blank state on a
  // transient error — that would overwrite every other process's keys.
  const read = ({ strict = false } = {}) => {
    for (let i = 0; ; i++) {
      try {
        const s = JSON.parse(fs.readFileSync(file, 'utf8'));
        return s && s.v === 1 ? { ...blank(), ...s } : blank();
      } catch (e) {
        if (e.code === 'ENOENT') return blank();
        if (i < 40) { sleepSync(2 + (i % 5)); continue; }
        if (strict && e instanceof SyntaxError) { // persistently corrupt: set aside (never deleted), start clean
          try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`); } catch {}
          return blank();
        }
        if (strict) throw e;
        return blank();
      }
    }
  };
  const lock = () => {
    const end = Date.now() + K.lockMs; // real clock: lock waits are physical, not simulated
    for (;;) {
      try { const fd = fs.openSync(lockPath, 'wx'); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); return true; }
      catch (e) {
        if (e.code === 'ENOENT') { try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch {} continue; }
        // EPERM/EACCES/EBUSY = lock file in delete-pending state (Windows) — contended, not broken
        if (!/^(EEXIST|EPERM|EACCES|EBUSY)$/.test(e.code || '')) return false;
        try { if (e.code === 'EEXIST' && Date.now() - fs.statSync(lockPath).mtimeMs > K.staleLockMs) { fs.unlinkSync(lockPath); continue; } } catch { /* raced: retry */ }
        if (Date.now() > end) return false;
        sleepSync(2 + Math.floor(Math.random() * 6));
      }
    }
  };
  const unlock = () => { try { fs.unlinkSync(lockPath); } catch {} };
  const write = (s) => {
    s.updatedAt = now(); s.by = who;
    if (s.log.length > 200) s.log = s.log.slice(-200);
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s));
    for (let i = 0; ; i++) {
      try { fs.renameSync(tmp, file); return; }
      catch (e) { // EPERM/EBUSY only on Windows hosts (open reader); Linux rename is atomic
        if (i >= 300 || !/EPERM|EBUSY|EACCES/.test(e.code || '')) { try { fs.unlinkSync(tmp); } catch {} throw e; }
        sleepSync(2 + (i % 4));
      }
    }
  };
  // read-modify-write under the lock; the mutator only touches its own keys
  // of a FRESH read, which is the per-key merge across processes.
  // FAIL CLOSED: no lock = no read-modify-write. The caller's catch then
  // returns the raw verdict (gates) or treats the symbol as blocked (fills).
  function mutate(fn) {
    if (!lock()) { const e = new Error('auto-rearm: state lock not acquired, write skipped'); e.code = 'AR_NOLOCK'; throw e; }
    try { const s = read({ strict: true }); const r = fn(s); write(s); return r; }
    finally { unlock(); }
  }
  // symbols whose close fills could not be recorded (lock/IO failure): blocked
  // until a later ingest succeeds. A lost loss record never lets a symbol re-enter.
  const failClosed = new Map(); // sym -> until

  // seat minimum PER SYMBOL from Bitget public contracts (minTradeUSDT,
  // maxLever), capped by the unit's own leverage (SENTINEL_MAX_LEV). Without
  // contracts data: env min notional at the unit leverage.
  let contracts = null, contractsAt = 0;
  const contractsPath = K.contractsFile || path.join(path.dirname(file), 'auto-rearm-contracts.json');
  const loadContracts = () => {
    if (contracts && now() - contractsAt < 600e3) return contracts;
    try { const j = JSON.parse(fs.readFileSync(contractsPath, 'utf8')); if (j && j.bySym) { contracts = j.bySym; contractsAt = +j.at || now(); } } catch {}
    return contracts;
  };
  function setContracts(list) { // raw /api/v2/mix/market/contracts data[] or {SYM:{minTradeUSDT,maxLever}}
    const bySym = {};
    for (const c of Array.isArray(list) ? list : Object.entries(list || {}).map(([symbol, v]) => ({ symbol, ...v }))) {
      const sym = String(c?.symbol || '').toUpperCase(); const mn = +c?.minTradeUSDT; const ml = +c?.maxLever;
      if (sym && mn > 0 && ml > 0) bySym[sym] = { minTradeUSDT: mn, maxLever: ml };
    }
    if (!Object.keys(bySym).length) return 0;
    contracts = bySym; contractsAt = now();
    try { const tmp = contractsPath + '.' + process.pid + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ at: now(), bySym })); fs.renameSync(tmp, contractsPath); } catch {}
    return Object.keys(bySym).length;
  }
  /** refreshContracts(fetchImpl) — PUBLIC market data only, at most once an hour. */
  async function refreshContracts(fetchImpl = globalThis.fetch) {
    try {
      loadContracts();
      if (contracts && now() - contractsAt < 3600e3) return Object.keys(contracts).length;
      const r = await fetchImpl('https://api.bitget.com/api/v2/mix/market/contracts?productType=USDT-FUTURES');
      if (!r?.ok) return 0;
      const j = await r.json();
      return setContracts(j?.data);
    } catch { return 0; }
  }
  const seatFor = (mn, ml) => (mn / Math.max(1, Math.min(ml, K.maxLev))) * 1.0012 + 0.05;
  const minSeatEquity = (symbol, contract) => {
    if (K.minSeatEquityUsd > 0) return K.minSeatEquityUsd;
    const c = loadContracts();
    const sym = String(symbol || '').toUpperCase();
    if (+contract?.minTradeUSDT > 0) return seatFor(+contract.minTradeUSDT, +contract.maxLever > 0 ? +contract.maxLever : (+c?.[sym]?.maxLever || K.maxLev));
    if (sym && c?.[sym]) return seatFor(c[sym].minTradeUSDT, c[sym].maxLever);
    if (!sym && c) { let m = Infinity; for (const v of Object.values(c)) m = Math.min(m, seatFor(v.minTradeUSDT, v.maxLever)); if (Number.isFinite(m)) return m; }
    return seatFor(K.minNotionalUsd, K.maxLev);
  };
  const hardLatched = (s) => (s?.hardLatch && !(K.hardLatchAck && K.hardLatchAck === String(s.hardLatch.at)) ? s.hardLatch : null);
  const hardOut = (hl) => ({ blocked: true, state: 'hard-latched', reason: hl.reason + ' — HARD STOP, manual re-arm only', rearmAt: null, epoch: 0, base: null, hard: true });
  const symBackoff = (losses) => Math.min(K.symCapMs, K.symBaseMs * 2 ** Math.max(0, losses - 1));
  const kindOn = (kind) => K.enabled && (kind !== 'survival' || K.survival) && (kind !== 'operator' || K.cmdHalt) && (kind !== 'maintenance' || K.maintenance);
  const mins = (ms) => Math.max(1, Math.ceil(ms / 6e4));
  const blockedOut = (r, t, extra = '') => ({
    blocked: true, state: r.state, reason: `${r.reason} — auto re-arm in ${mins(r.rearmAt - t)}m (trip ${(r.trips || []).length}/24h${extra})`,
    rearmAt: r.rearmAt, epoch: r.epoch || 0, base: r.base ?? null,
  });

  /**
   * gate(key, tripped, opts) — call every cycle at the trigger site with the
   * RAW trip verdict. Returns { blocked, reason, epoch, base, rearmed }.
   * opts.kind: 'breaker' | 'survival' | 'operator' | 'maintenance'
   * opts.reason: human text when tripped
   * opts.sig: identity of a file latch (halt/maintenance record) — after a
   *   served cooldown the SAME latch is acked; only a NEW latch re-trips.
   * opts.equityUsd: survival rails never re-arm below the seat minimum.
   * opts.rebaseValue: baseline stored at re-arm (survival re-base).
   */
  function gate(key, tripped, opts = {}) {
    const kind = opts.kind || 'breaker';
    const reason = String(opts.reason || key);
    const raw = { blocked: !!tripped, reason: tripped ? reason : null, epoch: 0, base: null, passthrough: true };
    if (!kindOn(kind)) return raw;
    try {
      const t = now();
      const sig = opts.sig == null ? null : String(opts.sig);
      const s0 = read();
      if (kind === 'survival') {
        const hl = hardLatched(s0);
        if (hl) return hardOut(hl);
        const eq = +opts.equityUsd;
        if (Number.isFinite(eq) && eq > 0) {
          const pk = +s0.anchor?.peak || 0;
          const cum = pk > 0 ? ((pk - eq) / pk) * 100 : 0;
          const hit = eq < K.hardFloorUsd ? 'equity $' + eq.toFixed(2) + ' < hard floor $' + K.hardFloorUsd.toFixed(2)
            : (pk > 0 && cum >= K.maxCumDdPct ? 'cumulative drawdown ' + cum.toFixed(1) + '% >= ' + K.maxCumDdPct + '% off anchor $' + pk.toFixed(2) + ' (never re-based)' : null);
          if (hit || !(pk > 0) || eq > pk) {
            const hr = mutate((s) => {
              const a = (s.anchor ||= { peak: 0 });
              if (!(+a.peak > 0)) { a.peak = K.anchorUsd > 0 ? Math.max(K.anchorUsd, eq) : eq; a.since = t; }
              else if (eq > a.peak) a.peak = eq;
              if (hit && !hardLatched(s)) { s.hardLatch = { at: t, reason: 'auto-rearm hard stop: ' + hit, equityUsd: eq, anchor: a.peak }; s.log.push([t, 'hard-latch', key, who]); }
              return hardLatched(s);
            });
            if (hr) return hardOut(hr);
          }
        }
      }
      const r0 = s0.triggers[key];
      // fast paths — no write
      if (r0?.state === 'tripped' && t < r0.rearmAt) return blockedOut(r0, t);
      if (r0?.state !== 'tripped') {
        const eff = !!tripped && !(sig && r0?.ackSig === sig);
        if (!eff) return { blocked: false, reason: null, epoch: r0?.epoch || 0, base: r0?.base ?? null, state: 'armed' };
      }
      return mutate((s) => {
        const r = (s.triggers[key] ||= { kind, state: 'armed', trips: [], epoch: 0, base: null });
        r.kind = kind;
        if (r.state === 'tripped') {
          if (t < r.rearmAt) return blockedOut(r, t);
          const minEq = minSeatEquity(); // cheapest seat in the universe; risk-entry checks the actual symbol
          if (kind === 'survival' && Number.isFinite(opts.equityUsd) && opts.equityUsd < minEq) {
            r.deferred = `equity $${(+opts.equityUsd).toFixed(2)} < seat minimum $${minEq.toFixed(2)}`;
            r.deferredAt = t;
            return { blocked: true, state: 'deferred', reason: `${r.reason} — re-arm deferred: ${r.deferred}`, rearmAt: r.rearmAt, epoch: r.epoch || 0, base: r.base ?? null };
          }
          r.state = 'armed'; r.lastRearmAt = t; r.rearms = (r.rearms || 0) + 1; delete r.deferred;
          if (K.rebase) {
            r.epoch = t;
            if (opts.rebaseValue !== undefined) r.base = typeof opts.rebaseValue === 'function' ? opts.rebaseValue() : opts.rebaseValue;
            r.peak = Number.isFinite(+r.base) && typeof r.base !== 'object' ? +r.base : null; // running peak since re-arm (survival DD re-base)
          }
          r.ackSig = sig ?? r.tripSig ?? null;
          if (K.probation) s.probation = { active: true, since: t, wins: 0, origin: key, mul: K.probationMul, retrips: 0 };
          s.log.push([t, 'rearm', key, who]);
          // the verdict passed in this call was computed on PRE-rebase data —
          // it is not a new trip; the next cycle evaluates on the new epoch.
          return { blocked: false, rearmed: true, reason: null, epoch: r.epoch || 0, base: r.base ?? null, state: 'armed' };
        }
        const eff = !!tripped && !(sig && r.ackSig === sig);
        if (!eff) return { blocked: false, reason: null, epoch: r.epoch || 0, base: r.base ?? null, state: 'armed' };
        r.trips = (r.trips || []).filter((x) => t - x < K.repeatWindowMs);
        r.trips.push(t);
        let cd = K.baseMs * 2 ** (r.trips.length - 1);
        let extra = '';
        if (K.probation && s.probation?.active) {
          cd *= K.probationRetripMul; extra = ', probation re-trip x2';
          s.probation.wins = 0; s.probation.retrips = (s.probation.retrips || 0) + 1;
        }
        cd = Math.min(cd, K.capMs);
        Object.assign(r, { state: 'tripped', trippedAt: t, cooldownMs: cd, rearmAt: t + cd, reason, tripSig: sig });
        s.log.push([t, 'trip', key, who, mins(cd)]);
        return { ...blockedOut(r, t, extra), tripped: true };
      });
    } catch (e) { return { ...raw, error: String(e?.message || e).slice(0, 120) }; }
  }

  // trig(key): the trigger record ONLY while its re-base is live (master switch,
  // AUTO_REARM_REBASE and the kind's own switch all on) — so AUTO_REARM=0 is the
  // exact pre-patch behaviour even after earlier re-arms left epochs on disk.
  const trig = (key) => { try { const r = read().triggers[key]; return r && K.rebase && kindOn(r.kind || 'breaker') ? r : null; } catch { return null; } };
  const epoch = (key) => +(trig(key)?.epoch) || 0;
  const base = (key) => trig(key)?.base ?? null;
  /** peak(key, value) — running max since the key's last re-arm (writes only on a new high). */
  function peak(key, value) {
    try {
      const r0 = trig(key);
      if (!r0?.epoch || !Number.isFinite(+value)) return r0 && r0.peak !== null && Number.isFinite(+r0.peak) ? +r0.peak : null;
      if (Number.isFinite(+r0.peak) && r0.peak !== null && +value <= +r0.peak) return +r0.peak;
      return mutate((s) => { const r = s.triggers[key]; if (!r) return null; r.peak = Math.max(Number.isFinite(+r.peak) ? +r.peak : 0, +value); return r.peak; });
    } catch { return null; }
  }

  function riskMul() {
    if (!K.enabled || !K.probation) return 1;
    try { const p = read().probation; return p?.active ? (Number.isFinite(+p.mul) ? +p.mul : K.probationMul) : 1; } catch { return 1; }
  }

  const classify = (ev) => (ev.net < 0 && !(K.symScratchFrac > 0 && Math.abs(ev.net) <= K.symScratchFrac * ev.notional) ? 'loss'
    : ev.net > 0 ? 'win' : 'scratch');
  const addLoss = (y, ts) => {
    if (ts - (y.lastLossAt || 0) > K.symResetMs) y.losses = 0;
    y.losses = (y.losses || 0) + 1; y.lastLossAt = ts;
    y.until = Math.max(y.until || 0, ts + symBackoff(y.losses));
  };
  const probCount = (s, ts, from, to) => {
    const p = s.probation;
    if (!p?.active || ts < (p.since || 0)) return;
    if (to === 'win' && from !== 'win') p.wins = (p.wins || 0) + 1;
    else if (to === 'loss' || (from === 'win' && to !== 'win')) p.wins = 0;
    if (p.wins >= K.probationWins) { p.active = false; p.restoredAt = ts; s.log.push([ts, 'probation-restored', p.origin, who]); }
  };

  /** ingestFills(list) — idempotent (tradeId seen-set), any fill shape. */
  function ingestFills(list) {
    if (!K.enabled || (!K.sym && !K.probation)) return { events: 0 };
    try {
      const t = now();
      const horizon = t - Math.max(K.symResetMs, K.symCapMs) - 3600e3;
      const rows = (Array.isArray(list) ? list : []).map(normFill).filter((f) => f && f.ts >= horizon && f.ts <= t + 60e3);
      if (!rows.length) return { events: 0 };
      const seen0 = read().seen || {};
      if (rows.every((f) => seen0[f.id])) return { events: 0 };
      rows.sort((a, b) => a.ts - b.ts || (a.side === 'open' ? -1 : 1));
      return mutate((s) => {
        let events = 0;
        for (const f of rows) {
          if (s.seen[f.id]) continue;
          s.seen[f.id] = f.ts;
          const y = (s.symbols[f.sym] ||= { losses: 0, until: 0 });
          if (f.side === 'open') { y.lastOpenTs = Math.max(y.lastOpenTs || 0, f.ts); continue; }
          y.lastCloseAt = Math.max(y.lastCloseAt || 0, f.ts);
          const ev = y.ev;
          if (ev && f.ts - ev.lastTs <= K.symGroupMs && f.ts >= ev.lastTs - K.symGroupMs && !((y.lastOpenTs || 0) > ev.lastTs)) {
            const was = ev.cls;
            ev.net += f.net; ev.notional += f.notional; ev.n++; ev.lastTs = Math.max(ev.lastTs, f.ts);
            ev.cls = classify(ev);
            if (was === 'loss' && ev.cls === 'loss') y.until = Math.max(y.until || 0, ev.lastTs + symBackoff(y.losses));
            else if (was === 'loss') y.losses = Math.max(0, (y.losses || 1) - 1); // flipped to win/scratch: block already served stays (never shortened)
            else if (ev.cls === 'loss') addLoss(y, ev.lastTs);
            else if (ev.cls === 'win') y.losses = 0;
            probCount(s, ev.lastTs, was, ev.cls);
          } else {
            y.ev = { startTs: f.ts, lastTs: f.ts, net: f.net, notional: f.notional, n: 1 };
            y.ev.cls = classify(y.ev);
            events++;
            if (y.ev.cls === 'loss') addLoss(y, f.ts);
            else if (y.ev.cls === 'win') y.losses = 0;
            probCount(s, f.ts, null, y.ev.cls);
          }
          y.ev.net = +y.ev.net.toFixed(8);
        }
        for (const [id, ts] of Object.entries(s.seen)) if (ts < horizon) delete s.seen[id];
        for (const [sym, y] of Object.entries(s.symbols))
          if ((y.until || 0) < horizon && (y.lastCloseAt || 0) < horizon && (y.lastOpenTs || 0) < horizon) delete s.symbols[sym];
        for (const f of rows) failClosed.delete(f.sym);
        return { events };
      });
    } catch (e) {
      // record lost -> fail closed on every symbol in this batch that closed
      try { const t = now(); for (const f of (Array.isArray(list) ? list : []).map(normFill)) if (f && f.side === 'close') failClosed.set(f.sym, Math.max(failClosed.get(f.sym) || 0, t + K.symBaseMs)); } catch {}
      return { events: 0, error: String(e?.message || e).slice(0, 120), failClosed: [...failClosed.keys()] };
    }
  }

  /** symbolBlock(sym, {equityUsd}) — per-symbol loss backoff + per-symbol seat minimum.
   *  FAIL CLOSED: unreadable state or an unrecorded close batch = blocked. */
  function symbolBlock(symbol, opts = {}) {
    const sym = String(symbol || '').toUpperCase();
    if (!K.enabled || !sym) return { blocked: false };
    try {
      const t = now();
      const eq = +opts.equityUsd;
      if (K.survival && Number.isFinite(eq) && eq > 0) {
        const ms = minSeatEquity(sym, opts.contract);
        if (eq < ms) return { blocked: true, until: t + 5 * 60e3, seat: true, reason: 'auto-rearm seat minimum — ' + sym + ' needs equity $' + ms.toFixed(2) + ' (minTradeUSDT / min(maxLever, unit lev)), have $' + eq.toFixed(2) };
      }
      if (!K.sym) return { blocked: false };
      const fc = failClosed.get(sym) || 0;
      if (fc > t) return { blocked: true, until: fc, failClosed: true, reason: 'auto-rearm fail-closed — ' + sym + ' close fill not recorded (state lock/IO), re-check in ' + mins(fc - t) + 'm' };
      const y = read({ strict: true }).symbols[sym];
      if (!y || !((y.until || 0) > t)) return { blocked: false, losses: y?.losses || 0 };
      return { blocked: true, until: y.until, losses: y.losses || 0,
        reason: `auto-rearm loss backoff — ${sym} ${y.losses || 0} consecutive losing close(s), re-arms in ${mins(y.until - t)}m` };
    } catch (e) { return { blocked: true, until: now() + K.symBaseMs, failClosed: true, reason: 'auto-rearm fail-closed — state unreadable (' + String(e?.message || e).slice(0, 60) + ')' }; }
  }

  function status() {
    try {
      const s = read(); const t = now();
      return {
        on: K.enabled,
        tripped: Object.entries(s.triggers).filter(([, r]) => r.state === 'tripped')
          .map(([k, r]) => ({ key: k, reason: String(r.reason || '').slice(0, 140), rearmAt: r.rearmAt, inMin: mins(r.rearmAt - t), trips24: (r.trips || []).filter((x) => t - x < K.repeatWindowMs).length, deferred: r.deferred || null })),
        epochs: Object.fromEntries(Object.entries(s.triggers).filter(([, r]) => r.epoch).map(([k, r]) => [k, r.epoch])),
        probation: s.probation?.active ? { since: s.probation.since, wins: s.probation.wins || 0, need: K.probationWins, mul: s.probation.mul ?? K.probationMul, origin: s.probation.origin } : null,
        symbols: Object.entries(s.symbols).filter(([, y]) => (y.until || 0) > t).map(([k, y]) => ({ symbol: k, losses: y.losses || 0, inMin: mins(y.until - t) })),
        minSeatEquityUsd: +minSeatEquity().toFixed(3),
        hardLatch: s.hardLatch || null, anchor: s.anchor || null, failClosed: [...failClosed.keys()],
      };
    } catch (e) { return { on: K.enabled, error: String(e?.message || e).slice(0, 120) }; }
  }

  return { knobs: K, file, read, mutate, gate, trig, epoch, base, peak, riskMul, ingestFills, symbolBlock, status, minSeatEquity, setContracts, refreshContracts };
}
