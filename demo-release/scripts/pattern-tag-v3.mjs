// pattern-tag.mjs v3 — Bulkowski pattern classifier gated by a MEASURED crypto-perp matrix.
//
// classifyPattern(rows, opts) where rows = [{h,l,c,v}] ascending CLOSED bars ->  {
//   tag, conf, prior, target, invalidate, note, mtf,      // legacy v2 fields (same names/types)
//   pHit, expNetPct, n, cell, gate, why,                  // v3 measured-matrix verdict
//   runUp, atrPct, vol, riskPct, rewardPct, cands, version
// }
// opts: { tf='15m', htfTrend=null ('up'|'none'|'down'), btcRegime=null ('btcUp'|'btcDn'),
//         strict (default: PATTERN_MATRIX_STRICT!=='0'), runUpVeto=true, matrix, matrixPath }
// tag   : best-expectancy detector that fired ('clone-mom' = none fired)
// conf  : posterior P(target hit) of the matrix cell (0 when no measured cell)
// gate  : 'allow' only if a measured cell (n_oos>=30) passes the matrix gate; else 'block'
// expNetPct: shrunk out-of-sample net % per trade after taker costs for that cell
//
// v3 vs v2 (2026-11-22, measured in F:/claude-research/bulkowski):
//  - ALL detectors run (v2 first-match: b-flag swallowed b-run-up, b-dtb hid rect/triangle);
//    the match with the best posterior expectancy wins (gate-passing cells ranked first).
//  - conf is measured, not hand-set (v2 0.68-0.85 did not predict outcome).
//  - dtb / inv-H&S / asc-triangle / rectangle need a FRESH break (close crossed the level within
//    the last FRESH_BARS bars); v2 kept firing long after the break with targets at/below entry.
//  - plans with target <= entry, reward < 3x round-trip cost or reward < MIN_RR x risk are dropped.
//  - stops floored at max(3x round-trip, 1 ATR) below entry (v2 flag/pennant/triangle stops sat
//    inside the fee+noise band).
//  - thresholds in ATR units of the window (v2 fixed % for every TF and volatility).
//  - prices keep 10 significant digits (v2 +toFixed(6) turned sub-5e-7 stops into 0 = no stop).
//  - only the last WINDOW=30 bars are read (the matrix was measured on 30-bar closed windows);
//    non-{h,l,c} input is rejected (v2 silently returned clone-mom for an array of closes).
//  - b-run-up is detected independently (runUp) and vetoes the gate (ENSO-loss class).
//  - volConfirm uses positional windows (v2 dropped zero-volume bars before slicing).
//  - the matrix is bound to DETECTOR_SIG: editing a detector without re-measuring fails closed.
//  - CLI runs only when executed directly and no longer .reverse()s ascending history-candles.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const VERSION = 'pattern-tag/v3.0';
export const WINDOW = 30;           // bars read: _open-seat history-candles limit=30 = matrix window
export const COST_RT_PCT = 0.18;    // taker round trip incl. slippage (matrix cost model)
export const MIN_STOP_PCT = 0.54;   // 3x round trip — a tighter stop is mostly fees + noise
export const FRESH_BARS = 3;        // neckline/top break must be within the last 3 closed bars
export const MIN_RR = 0.5;          // reward >= 0.5 x risk
export const MIN_REWARD_PCT = 0.54; // reward >= 3x round trip
const TH = { atrStop: 1.0, poleAtr: 4, pennantPoleAtr: 3, dtbTolAtr: 1.0, hsTolAtr: 1.5, triFlatAtr: 0.75, triRiseAtr: 0.25, rectAtr: 4, runUpAtr: 6 };

const PCT = (a, b) => (b ? ((a - b) / b) * 100 : 0);
const rp = x => (Number.isFinite(x) ? +x.toPrecision(10) : null);

// swing highs/lows over a +/- k bar window — structure, not smoothing. Needs k bars on BOTH
// sides, so the newest k bars are never pivots (no lookahead inside a closed-bar window).
function swings(rows, k = 3) {
  const pts = [];
  for (let i = k; i < rows.length - k; i++) {
    let isH = true, isL = true;
    for (let j = 1; j <= k; j++) {
      if (rows[i].h < rows[i - j].h || rows[i].h < rows[i + j].h) isH = false;
      if (rows[i].l > rows[i - j].l || rows[i].l > rows[i + j].l) isL = false;
    }
    if (isH) pts.push({ i, px: rows[i].h, t: 'H' });
    if (isL) pts.push({ i, px: rows[i].l, t: 'L' });
  }
  return pts;
}

// recent-6 / prior-6 volume, positional (zero-volume bars count as zero, not skipped)
function volConfirm(rows, win = 6) {
  if (rows.length < win * 2) return null;
  const vs = rows.slice(-win * 2).map(r => (Number.isFinite(r.v) && r.v > 0 ? r.v : 0));
  const prior = vs.slice(0, win).reduce((a, b) => a + b, 0) / win;
  const recent = vs.slice(win).reduce((a, b) => a + b, 0) / win;
  return prior > 0 ? recent / prior : null;
}

function atrPctOf(rows) {
  const n = rows.length;
  if (n < 2) return null;
  let s = 0;
  for (let i = 1; i < n; i++) { const r = rows[i], pc = rows[i - 1].c; s += Math.max(r.h - r.l, Math.abs(r.h - pc), Math.abs(r.l - pc)); }
  const last = rows[n - 1].c;
  return last > 0 ? (s / (n - 1)) / last * 100 : null;
}

function okRow(r) {
  return r != null && typeof r === 'object' && Number.isFinite(r.h) && Number.isFinite(r.l) && Number.isFinite(r.c) && r.c > 0 && r.l > 0 && r.h >= r.l;
}

// index of the most recent close that crossed ABOVE level after bar `after`; -1 if the last
// close is not above level or no cross happened after `after` (i.e. the break is old).
function freshBreak(rows, level, after) {
  const n = rows.length;
  if (!(rows[n - 1].c > level)) return -1;
  for (let j = n - 1; j > Math.max(0, after); j--) if (rows[j - 1].c <= level && rows[j].c > level) return j;
  return -1;
}

// trade plan: stop floored to max(MIN_STOP_PCT, 1 ATR) below entry; reward floors enforced.
function plan(tag, last, target, sStop, span, note, minStopPct) {
  const stop = Math.min(Number.isFinite(sStop) ? sStop : Infinity, last * (1 - minStopPct / 100));
  const riskPct = PCT(last, stop), rewardPct = PCT(target, last);
  if (!(target > last) || !(stop > 0) || rewardPct < MIN_REWARD_PCT || rewardPct < MIN_RR * riskPct)
    return { tag, drop: `reward ${rewardPct.toFixed(2)}% vs risk ${riskPct.toFixed(2)}% fails floor (>=${MIN_REWARD_PCT}% and >=${MIN_RR}x risk)` };
  const floored = !(sStop <= stop);
  return { tag, target, invalidate: stop, structStop: sStop, riskPct, rewardPct, span,
    note: note + (floored ? ` | stop floored to ${riskPct.toFixed(2)}% (structural ${PCT(last, sStop).toFixed(2)}%)` : '') };
}

// detectAll: every detector on the last WINDOW closed bars. Pure function of its input.
export function detectAll(rowsIn) {
  const rows = Array.isArray(rowsIn) ? rowsIn.slice(-WINDOW) : [];
  const res = { n: rows.length, last: null, atrPct: null, volQ: null, vol: 'neutral', runUp: false, cands: [], dropped: [], bad: null };
  if (rows.length < 26) { res.bad = 'insufficient bars (' + rows.length + ' < 26)'; return res; }
  if (!rows.every(okRow)) { res.bad = 'invalid rows — need [{h,l,c,v}] objects, got ' + (typeof rows.find(r => !okRow(r))); return res; }
  const n = rows.length, last = rows[n - 1].c;
  const atrPct = atrPctOf(rows), atr = last * atrPct / 100;
  const minStopPct = Math.max(MIN_STOP_PCT, TH.atrStop * atrPct);
  res.last = last; res.atrPct = atrPct; res.volQ = volConfirm(rows);
  res.vol = res.volQ == null ? 'neutral' : res.volQ >= 1.3 ? '+vol' : res.volQ <= 0.7 ? '-vol' : 'neutral';
  const add = p => { if (p.drop) res.dropped.push({ tag: p.tag, why: p.drop }); else res.cands.push(p); };
  const sw = swings(rows, 3);
  const swH = sw.filter(p => p.t === 'H'), swL = sw.filter(p => p.t === 'L');
  const hiOf = a => Math.max(...a.map(r => r.h)), loOf = a => Math.min(...a.map(r => r.l));

  // ---- pole (shared by flag + pennant): base = lowest low of rows[n-24..n-9], top = highest high of the last 9
  const s0 = Math.max(0, n - 24), i8 = Math.max(0, n - 9);
  let pbI = s0; for (let j = s0; j <= i8; j++) if (rows[j].l < rows[pbI].l) pbI = j;
  let ptI = i8; for (let j = i8; j < n; j++) if (rows[j].h > rows[ptI].h) ptI = j;
  const poleBase = rows[pbI].l, poleTop = rows[ptI].h, polePct = PCT(poleTop, poleBase), poleAtr = atr > 0 ? (poleTop - poleBase) / atr : 0;
  const f6 = rows.slice(-6), f6Lo = loOf(f6), flagR = PCT(hiOf(f6), f6Lo);

  // ---- BULL FLAG: pole >= 4 ATR, tight flag (< 0.4 pole) in the upper third, top >= 2 bars old
  if (poleAtr >= TH.poleAtr && flagR < polePct * 0.4 && last > poleBase + (poleTop - poleBase) * 0.66 && ptI <= n - 3)
    add(plan('b-flag', last, last + (poleTop - poleBase), f6Lo, n - pbI,
      `pole +${polePct.toFixed(1)}% (${poleAtr.toFixed(1)} ATR) then ${flagR.toFixed(1)}% flag — target= pole replay, stop= flag base`, minStopPct));

  // ---- PENNANT: pole >= 3 ATR + converging last-6 range (< 0.6 x prior-6), upper half
  const r6 = hiOf(rows.slice(-6)) - loOf(rows.slice(-6)), r12 = hiOf(rows.slice(-12, -6)) - loOf(rows.slice(-12, -6));
  if (poleAtr >= TH.pennantPoleAtr && r6 < r12 * 0.6 && last > poleBase + (poleTop - poleBase) * 0.5)
    add(plan('b-pennant', last, last + (poleTop - poleBase) * 0.8, f6Lo, n - pbI,
      `converging apex on +${polePct.toFixed(1)}% (${poleAtr.toFixed(1)} ATR) pole — target= 0.8x pole`, minStopPct));

  // ---- DOUBLE BOTTOM: last two swing lows within 1 ATR, >= 4 bars apart, fresh neckline break
  if (swL.length >= 2 && swH.length >= 1) {
    const l1 = swL[swL.length - 2], l2 = swL[swL.length - 1];
    const mid = swH.filter(p => p.i > l1.i && p.i < l2.i);
    if (l2.i - l1.i >= 4 && Math.abs(l2.px - l1.px) <= TH.dtbTolAtr * atr && mid.length) {
      const neck = Math.max(...mid.map(p => p.px)), bot = Math.min(l1.px, l2.px);
      const j = freshBreak(rows, neck, l2.i);
      if (j >= n - FRESH_BARS)
        add(plan('b-dtb', last, neck + (neck - bot), bot, n - l1.i,
          `double bottom ${rp(l1.px)}/${rp(l2.px)} broke neck ${rp(neck)} ${n - 1 - j} bar(s) ago — target= neck+depth (+${PCT(neck, bot).toFixed(1)}%)`, minStopPct));
      else if (last > neck) res.dropped.push({ tag: 'b-dtb', why: 'stale neckline break' });
    }
  }

  // ---- INVERSE HEAD & SHOULDERS: shoulders within 1.5 ATR, head below both, fresh break of the armpit neckline
  if (swL.length >= 3 && swH.length >= 1) {
    const [a, h, b] = swL.slice(-3);
    const arm = swH.filter(p => p.i > a.i && p.i < b.i);
    if (h.px < a.px && h.px < b.px && Math.abs(a.px - b.px) <= TH.hsTolAtr * atr && b.i - a.i >= 6 && arm.length) {
      const nk = Math.max(...arm.map(p => p.px));
      const j = freshBreak(rows, nk, b.i);
      if (j >= n - FRESH_BARS)
        add(plan('b-inv-hs', last, nk + (nk - h.px), b.px, n - a.i,
          `inv H&S head ${rp(h.px)} shoulders ${rp(a.px)}/${rp(b.px)} broke neck ${rp(nk)} ${n - 1 - j} bar(s) ago — target +${PCT(nk, h.px).toFixed(1)}%`, minStopPct));
      else if (last > nk) res.dropped.push({ tag: 'b-inv-hs', why: 'stale neckline break' });
    }
  }

  // ---- ASCENDING TRIANGLE: last two swing highs within 0.75 ATR, rising lows (+0.25 ATR), fresh break of the top
  if (swH.length >= 2 && swL.length >= 2) {
    const [h0, h1] = swH.slice(-2), [q0, q1] = swL.slice(-2);
    const top = Math.max(h0.px, h1.px);
    if (Math.abs(h1.px - h0.px) <= TH.triFlatAtr * atr && q1.px - q0.px >= TH.triRiseAtr * atr && q1.i > h0.i) {
      const j = freshBreak(rows, top, Math.max(h1.i, q1.i));
      if (j >= n - FRESH_BARS)
        add(plan('b-tri-asc', last, top + (top - Math.min(q0.px, q1.px)), q1.px, n - Math.min(h0.i, q0.i),
          `asc triangle — flat top ${rp(top)} + rising lows, broke ${n - 1 - j} bar(s) ago — target +${PCT(top, Math.min(q0.px, q1.px)).toFixed(1)}%`, minStopPct));
      else if (last > top) res.dropped.push({ tag: 'b-tri-asc', why: 'stale top break' });
    }
  }

  // ---- CUP & HANDLE (v2 geometry): rims within 3%, base >= 3% below both, shallow handle near the rim
  const rimL = rows.slice(-24, -14), cupBot = rows.slice(-14, -8), rimR = rows.slice(-8);
  if (rimL.length && cupBot.length && rimR.length) {
    const rL = Math.max(...rimL.map(r => r.c)), rR = Math.max(...rimR.map(r => r.c));
    const bot = loOf(cupBot), rim = Math.max(rL, rR);
    const uShape = bot < rL * 0.97 && bot < rR * 0.97 && Math.abs(rL - rR) / rL < 0.03;
    const handleDip = PCT(hiOf(rows.slice(-4)), last);
    if (uShape && handleDip > 0.2 && handleDip < 4 && last > bot * 1.02 && last > rL * 0.98) {
      const depth = PCT(rim, bot);
      add(plan('b-cup', last, rim * (1 + depth / 100), bot, 24,
        `cup+handle depth ${depth.toFixed(1)}% handle ${handleDip.toFixed(1)}% — target= rim+depth`, minStopPct));
    }
  }

  // ---- RECTANGLE: 24-bar box no taller than 4 ATR, first close above the box top (fresh by construction)
  const box = rows.slice(n - 25, n - 1), bHi = hiOf(box), bLo = loOf(box);
  if (box.length === 24 && bHi - bLo <= TH.rectAtr * atr && last > bHi)
    add(plan('b-rect-up', last, bHi + (bHi - bLo), bLo, 24,
      `rect breakout of ${PCT(bHi, bLo).toFixed(1)}% (${((bHi - bLo) / atr).toFixed(1)} ATR) box — target= box height`, minStopPct));

  // ---- extended RUN-UP: >= 6 ATR in 24 bars. Detected independently of every shape (veto class).
  const ch24 = PCT(last, rows[n - 24].c);
  if (atrPct > 0 && ch24 >= TH.runUpAtr * atrPct) {
    res.runUp = true;
    res.cands.push({ tag: 'b-run-up', target: null, invalidate: null, span: 16, riskPct: null, rewardPct: null,
      note: `extended +${ch24.toFixed(1)}%/24bar (${(ch24 / atrPct).toFixed(1)} ATR) — no pattern, ENSO-loss class` });
  }
  return res;
}

// Binds a matrix to the exact detector code + thresholds it was measured on.
export const DETECTOR_SIG = crypto.createHash('md5')
  .update([swings, volConfirm, atrPctOf, okRow, freshBreak, plan, detectAll].map(f => f.toString()).join('\n')
    + JSON.stringify({ WINDOW, COST_RT_PCT, MIN_STOP_PCT, FRESH_BARS, MIN_RR, MIN_REWARD_PCT, TH }))
  .digest('hex');

// Bulkowski stock-market base rates (bull market, upward breakouts). Kept for the legacy .prior
// field and as the shrinkage target of the matrix hit rate; NOT used for gating any more.
export const PRIOR = {
  'b-flag': 0.64, 'b-pennant': 0.55, 'b-dtb': 0.67, 'b-rect-up': 0.56,
  'b-tri-asc': 0.63, 'b-inv-hs': 0.65, 'b-cup': 0.68, 'b-wedge-up': 0.52,
  'b-run-up': 0.50, 'sector-play': null, 'signal-conflu': null, 'clone-mom': 0.575,
};

// ---- MEASURED MATRIX ------------------------------------------------------------------------
// File: env SENTINEL_PATTERN_MATRIX, default <repo>/state/bulkowski-matrix.json (live:
// /opt/sentinel/state/bulkowski-matrix.json). Cached; re-read when mtime or size changes.
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MATRIX_PATH = path.join(path.dirname(HERE), 'state', 'bulkowski-matrix.json');
export const matrixPath = () => process.env.SENTINEL_PATTERN_MATRIX || DEFAULT_MATRIX_PATH;
let _mc = { path: null, mtimeMs: null, size: null, M: null, err: null };
export function loadMatrix(p = matrixPath()) {
  let st;
  try { st = fs.statSync(p); } catch { _mc = { path: p, mtimeMs: null, size: null, M: null, err: 'missing ' + p }; return null; }
  if (_mc.path === p && _mc.mtimeMs === st.mtimeMs && _mc.size === st.size) return _mc.M;
  try {
    const M = JSON.parse(fs.readFileSync(p, 'utf8'));
    _mc = { path: p, mtimeMs: st.mtimeMs, size: st.size, M, err: M && M.cells ? null : 'no cells in ' + p };
  } catch (e) { _mc = { path: p, mtimeMs: st.mtimeMs, size: st.size, M: null, err: 'unreadable ' + p + ': ' + String(e.message).slice(0, 80) }; }
  return _mc.M;
}
export const matrixStatus = () => ({ path: _mc.path, mtimeMs: _mc.mtimeMs, loaded: !!_mc.M, err: _mc.err,
  schema: _mc.M?.schema ?? null, sig: _mc.M?.detector?.sig ?? null, sigOk: _mc.M?.detector?.sig === DETECTOR_SIG });

const DIMS = ['tag', 'tf', 'htf', 'vol', 'btc'];
const DEFAULT_ORDER = ['tag|tf|htf|vol|btc', 'tag|tf|htf|*|btc', 'tag|tf|htf|vol|*', 'tag|tf|*|vol|btc', 'tag|tf|htf|*|*', 'tag|tf|*|*|btc', 'tag|tf|*|vol|*', 'tag|tf|*|*|*'];
// Most specific key (lookup.order) whose cell has n_oos >= gate.nOos decides; a coarser cell never
// overturns it. Unknown context dims (null) are wildcarded. No sized cell -> block.
export function lookupCell(M, ctx = {}, { strict = true } = {}) {
  const NO = d => ({ found: false, allow: false, key: null, cell: null, pHit: null, expNetPct: null, n: 0, why: 'no measured cell — ' + d });
  if (!M || typeof M !== 'object' || !M.cells) return NO('matrix missing/unreadable' + (_mc.err ? ' (' + _mc.err + ')' : ''));
  if (M.detector?.sig !== DETECTOR_SIG) return NO('matrix detector sig ' + (M.detector?.sig || M.classifier?.md5 || 'none') + ' != running ' + DETECTOR_SIG + ' — re-measure');
  const v = { tag: ctx.tag, tf: ctx.tf || '15m', htf: ctx.htf || '*', vol: ctx.vol || '*', btc: ctx.btc || '*' };
  const minN = M.gate?.nOos ?? 30, seen = new Set();
  for (const pat of M.lookup?.order || DEFAULT_ORDER) {
    const key = pat.split('|').map((p, k) => (p === '*' ? '*' : v[DIMS[k]])).join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    const c = M.cells[key];
    if (!c || !((c.oos?.n ?? 0) >= minN)) continue;
    const allow = strict ? !!c.strict : !!c.allowTaker;
    const pHit = Number.isFinite(c.oos.pHit) ? c.oos.pHit : Number.isFinite(c.oos.postHitPct) ? c.oos.postHitPct / 100 : null;
    const expNetPct = Number.isFinite(c.oos.postNet) ? c.oos.postNet : null;
    return { found: true, allow, key, cell: c, pHit, expNetPct, n: c.oos.n,
      why: key + (allow ? ' ALLOW' : ' BLOCK') + ` (oos n ${c.oos.n}, post-net ${expNetPct}%, t ${c.oos.t}, pHit ${pHit == null ? 'n/a' : (+pHit).toFixed(3)})`
        + (allow ? '' : ': ' + (c.block || (strict ? 'strict guard: ' + (c.strictWhy || 'fail') : 'gate'))) };
  }
  return NO(`no key with n_oos>=${minN} for ${DIMS.map(d => v[d]).join('|')}`);
}

export function classifyPattern(rows, opts = {}) {
  const o = opts || {};
  const htfTrend = o.htfTrend ?? null, tf = o.tf || '15m', btcRegime = o.btcRegime ?? null;
  const strict = o.strict ?? (process.env.PATTERN_MATRIX_STRICT !== '0');
  const runUpVeto = o.runUpVeto ?? true;
  const det = detectAll(rows);
  const M = o.matrix !== undefined ? o.matrix : loadMatrix(o.matrixPath || matrixPath());
  const vTxt = det.volQ == null ? '' : det.volQ >= 1.3 ? ' +vol' : det.volQ <= 0.7 ? ' -vol' : '';
  if (det.bad) return { tag: 'clone-mom', conf: 0, prior: PRIOR['clone-mom'], target: null, invalidate: null, note: det.bad, mtf: htfTrend,
    pHit: null, expNetPct: null, n: 0, cell: null, gate: 'block', why: 'no measured cell — ' + det.bad,
    runUp: false, atrPct: null, vol: det.vol, riskPct: null, rewardPct: null, cands: [], version: VERSION };
  const cands = det.cands.length ? det.cands : [{ tag: 'clone-mom', target: null, invalidate: null, span: 16, riskPct: null, rewardPct: null, note: 'no clean pattern' }];
  const ctx = { tf, htf: htfTrend, vol: det.vol, btc: btcRegime };
  const sc = cands.map((c, k) => ({ c, k, L: lookupCell(M, { ...ctx, tag: c.tag }, { strict }) }));
  const ev = s => (s.L.found && Number.isFinite(s.L.expNetPct) ? s.L.expNetPct : -Infinity);
  sc.sort((a, b) => (b.L.allow - a.L.allow) || (ev(b) - ev(a)) || ((b.L.pHit ?? -1) - (a.L.pHit ?? -1)) || (a.k - b.k));
  const { c, L } = sc[0];
  const veto = runUpVeto && det.runUp;
  const gate = L.allow && !veto ? 'allow' : 'block';
  return {
    tag: c.tag, conf: Number.isFinite(L.pHit) ? +L.pHit.toFixed(4) : 0, prior: PRIOR[c.tag] ?? null,
    target: rp(c.target), invalidate: rp(c.invalidate), note: c.note + vTxt, mtf: htfTrend,
    pHit: L.pHit, expNetPct: L.expNetPct, n: L.n, cell: L.key, gate,
    why: L.why + (veto ? '; run-up veto (b-run-up fired — ENSO-loss class)' : ''),
    runUp: det.runUp, atrPct: rp(det.atrPct), vol: det.vol, riskPct: rp(c.riskPct), rewardPct: rp(c.rewardPct),
    cands: sc.map(s => ({ tag: s.c.tag, cell: s.L.key, gate: s.L.allow ? 'allow' : 'block', expNetPct: s.L.expNetPct, pHit: s.L.pHit, n: s.L.n })),
    version: VERSION,
  };
}

// Per-bar verdicts with the same trailing WINDOW the live rail uses. ctx may be a function of i.
export function classifySeries(rows, ctx = {}) {
  const out = new Array(rows.length).fill(null);
  for (let i = 25; i < rows.length; i++) out[i] = classifyPattern(rows.slice(Math.max(0, i + 1 - WINDOW), i + 1), typeof ctx === 'function' ? ctx(i) : ctx);
  return out;
}

// ---- context helpers (same definitions as the matrix walk) -------------------------------------
const _ema = (a, n) => { if (a.length < n) return null; let e = a.slice(0, n).reduce((x, y) => x + y, 0) / n; const k = 2 / (n + 1); for (let i = n; i < a.length; i++) e = a[i] * k + e * (1 - k); return e; };
export function volBucket(rows) { return detectAll(rows).vol; }
// htfTrend from CLOSED higher-TF closes (ascending): up = close>EMA50 & EMA20>EMA50, down = mirror, else none
export function htfTrendFrom(closes) {
  const c = (closes || []).filter(Number.isFinite), e20 = _ema(c, 20), e50 = _ema(c, 50), last = c.at(-1);
  if (e20 == null || e50 == null) return null;
  return last > e50 && e20 > e50 ? 'up' : last < e50 && e20 < e50 ? 'down' : 'none';
}
// BTC regime on the entry TF from CLOSED BTCUSDT closes (ascending): close vs EMA50
export function btcRegimeFrom(closes) {
  const c = (closes || []).filter(Number.isFinite), e50 = _ema(c, 50);
  return e50 == null ? null : c.at(-1) > e50 ? 'btcUp' : 'btcDn';
}

// ---- entry decision for seat rails (pure; _open-seat PATTERN GATE) -------------------------------
// enter only on gate === 'allow'; size multiplier = min(1, expNetPct / PATTERN_SIZE_REF_PCT) so
// size can only shrink inside the existing risk caps. VIP confluence no longer overrides a block
// unless PATTERN_VIP_OVERRIDE=1 (then the pre-v3 full-size VIP behaviour is restored).
export function entryDecision(pat, { confl = null, vipOverride = process.env.PATTERN_VIP_OVERRIDE === '1', sizeRefPct = +(process.env.PATTERN_SIZE_REF_PCT || 1) } = {}) {
  if (!pat || typeof pat !== 'object') return { enter: false, mult: 0, why: 'no pattern verdict' };
  if (pat.tag === 'b-run-up' || pat.runUp) return { enter: false, mult: 0, why: 'b-run-up / extended run-up (ENSO-loss class)' };
  if (pat.gate === 'allow') {
    const e = +pat.expNetPct, ref = sizeRefPct > 0 ? sizeRefPct : 1;
    if (!(e > 0)) return { enter: false, mult: 0, why: 'allow cell without positive expNetPct' };
    return { enter: true, mult: Math.min(1, e / ref), why: 'matrix allow ' + pat.cell + ' expNet ' + e + '% -> size x' + Math.min(1, e / ref).toFixed(3) };
  }
  if (vipOverride && confl) return { enter: true, mult: 1, why: 'VIP override (PATTERN_VIP_OVERRIDE=1) of matrix block: ' + pat.why };
  return { enter: false, mult: 0, why: 'matrix block: ' + pat.why };
}

// CLI: node pattern-tag.mjs SYMBOL [tf] — public market data only; runs ONLY when executed directly.
const __isMain = (() => { try { return !!process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href; } catch { return false; } })();
if (__isMain && process.argv[2]) {
  const s = process.argv[2], tf = process.argv[3] || '15m', HTF = { '15m': '1H', '1H': '4H', '4H': '1D' }[tf] || '1H';
  const get = async (sym, g, lim) => { const r = await fetch(`https://api.bitget.com/api/v2/mix/market/history-candles?symbol=${sym}&productType=USDT-FUTURES&granularity=${g}&limit=${lim}`); return (await r.json()).data || []; };
  // history-candles: ascending (oldest first), closed bars only — do NOT reverse
  const rows = (await get(s, tf, WINDOW)).map(x => ({ h: +x[2], l: +x[3], c: +x[4], v: +x[5] }));
  const htfTrend = htfTrendFrom((await get(s, HTF, 200)).map(x => +x[4]));
  const btcRegime = btcRegimeFrom((await get('BTCUSDT', tf, 200)).map(x => +x[4]));
  const c = classifyPattern(rows, { tf, htfTrend, btcRegime }); c.smc = smcContext(rows); c.matrix = matrixStatus();
  console.log(s, JSON.stringify(c, null, 0));
}

// ---- v3 vendor-alpha extensions: SMC concepts (extracted methodologies,
// not code — order blocks, sweeps, FVGs, structure breaks, premium/discount).
// These compose with the pattern tag: a pattern that fires in discount with
// a fresh BOS + swept liquidity is a materially different trade than the
// same shape without context.

// equalHighs/equalLows: clustered swing points within tol% — the liquidity pools
export function liquidityPools(rows, tolPct = 0.4, minTouch = 2) {
  const sw = [];
  const n = rows.length;
  for (let i = 3; i < n - 3; i++) {
    let isH = true, isL = true;
    for (let j = 1; j <= 3; j++) {
      if (rows[i].h < rows[i - j].h || rows[i].h < rows[i + j].h) isH = false;
      if (rows[i].l > rows[i - j].l || rows[i].l > rows[i + j].l) isL = false;
    }
    if (isH) sw.push({ i, px: rows[i].h, t: 'H' });
    if (isL) sw.push({ i, px: rows[i].l, t: 'L' });
  }
  const pools = [];
  for (const t of ['H', 'L']) {
    const pts = sw.filter(p => p.t === t).map(p => p.px).sort((a, b) => a - b);
    for (let i = 0; i < pts.length; i++) {
      const cluster = pts.filter(px => Math.abs(px - pts[i]) / pts[i] * 100 < tolPct);
      if (cluster.length >= minTouch) pools.push({ side: t, px: cluster.reduce((a, b) => a + b) / cluster.length, touches: cluster.length });
      i += cluster.length - 1;
    }
  }
  return pools;
}

// sweepCheck: did the last few bars wick through a pool and close back inside?
// longs want a swept LOW pool (buy side liquidity grabbed then reclaimed).
export function sweepCheck(rows, pools, lookback = 6) {
  const recent = rows.slice(-lookback);
  for (const p of pools) {
    if (p.side === 'L') {
      const swept = recent.some(r => r.l < p.px * 0.998);
      const reclaimed = rows[rows.length - 1].c > p.px;
      if (swept && reclaimed) return { swept: 'lows', px: p.px, score: p.touches };
    }
    if (p.side === 'H') {
      const swept = recent.some(r => r.h > p.px * 1.002);
      const rejected = rows[rows.length - 1].c < p.px;
      if (swept && rejected) return { swept: 'highs-bearish', px: p.px, score: p.touches };
    }
  }
  return null;
}

// fairValueGaps: 3-candle imbalance — bull FVG = bar[i-1].h < bar[i+1].l
export function fairValueGaps(rows, lookback = 20) {
  const gaps = [];
  const start = Math.max(1, rows.length - lookback);
  for (let i = start; i < rows.length - 1; i++) {
    if (rows[i - 1].h < rows[i + 1].l) gaps.push({ type: 'bull', lo: rows[i - 1].h, hi: rows[i + 1].l, i });
    if (rows[i - 1].l > rows[i + 1].h) gaps.push({ type: 'bear', lo: rows[i + 1].h, hi: rows[i - 1].l, i });
  }
  const last = rows[rows.length - 1].c;
  return gaps.map(g => ({ ...g, filled: g.type === 'bull' ? last < g.lo : last > g.hi })).filter(g => !g.filled);
}

// marketStructure: last BOS direction — close beyond the prior swing extreme
export function marketStructure(rows, win = 12) {
  const seg = rows.slice(-win);
  const priorH = Math.max(...seg.slice(0, -4).map(r => r.h));
  const priorL = Math.min(...seg.slice(0, -4).map(r => r.l));
  const last = rows[rows.length - 1].c;
  if (last > priorH) return { bos: 'bull', level: priorH };
  if (last < priorL) return { bos: 'bear', level: priorL };
  return { bos: null };
}

// premiumDiscount: where in the range does price sit? longs only below 50%.
export function premiumDiscount(rows, win = 24) {
  const seg = rows.slice(-win);
  const hi = Math.max(...seg.map(r => r.h)), lo = Math.min(...seg.map(r => r.l));
  const last = rows[rows.length - 1].c;
  const pos = hi > lo ? (last - lo) / (hi - lo) : 0.5;
  return { zone: pos < 0.382 ? 'discount' : pos > 0.618 ? 'premium' : 'equilibrium', pos: +pos.toFixed(2) };
}

// squeeze: BB inside KC — compression = stored volatility
export function squeezeCheck(rows, len = 20) {
  const cl = rows.slice(-len).map(r => r.c);
  if (cl.length < len) return null;
  const m = cl.reduce((a, b) => a + b) / len;
  const sd = Math.sqrt(cl.reduce((a, b) => a + (b - m) ** 2, 0) / len);
  const bb = sd * 2;
  let tr = 0;
  for (let i = cl.length - len + 1; i < cl.length; i++) {
    const r = rows[rows.length - len + i], p = rows[rows.length - len + i - 1];
    tr += Math.max(r.h - r.l, Math.abs(r.h - p.c), Math.abs(r.l - p.c));
  }
  const kc = (tr / (len - 1)) * 1.5;
  const on = bb < kc;
  return { on, mom: PCT(cl[cl.length - 1], m), note: on ? 'squeeze ON — stored vol' : 'released' };
}

// contextScore: compose the SMC layer into a deploy-context verdict for a long.
export function smcContext(rows) {
  const pools = liquidityPools(rows);
  const sweep = sweepCheck(rows, pools);
  const fvg = fairValueGaps(rows);
  const ms = marketStructure(rows);
  const pd = premiumDiscount(rows);
  const sq = squeezeCheck(rows);
  let score = 0;
  const notes = [];
  if (sweep?.swept === 'lows') { score += 3; notes.push(`swept lows @${sweep.px.toFixed(4)} (${sweep.score}t)`); }
  if (sweep?.swept === 'highs-bearish') { score -= 3; notes.push(`highs swept & rejected — bearish`); }
  if (ms.bos === 'bull') { score += 2; notes.push(`BOS above ${ms.level.toFixed(4)}`); }
  if (ms.bos === 'bear') { score -= 2; notes.push(`BOS below ${ms.level.toFixed(4)}`); }
  if (pd.zone === 'discount') { score += 1; notes.push(`discount ${(pd.pos * 100).toFixed(0)}%`); }
  if (pd.zone === 'premium') { score -= 2; notes.push(`premium ${(pd.pos * 100).toFixed(0)}% — late entry`); }
  const openFvg = fvg.filter(g => g.type === 'bull' && rows[rows.length - 1].c > g.hi);
  if (openFvg.length) { score += 1; notes.push(`bull FVG ${openFvg.at(-1).lo.toFixed(4)}-${openFvg.at(-1).hi.toFixed(4)}`); }
  if (sq?.on) { score += 1; notes.push(`squeeze mom ${sq.mom > 0 ? '+' : ''}${sq.mom.toFixed(1)}%`); }
  return { score, notes, ms, pd, sweep, fvgCount: fvg.length, sq };
}
