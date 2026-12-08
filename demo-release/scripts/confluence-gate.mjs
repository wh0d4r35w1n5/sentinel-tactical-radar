// confluence-gate.mjs — operator order 2026-11-24 (repeat, standing):
// "Every seat should have the required confluence to be considered very
// high conviction of hitting its minimum round trip profitable targets
// no matter if long or short."
//
// Verdict at trigger time, per symbol+direction:
//  - confluence.json covers the coin  -> strict score gate: composite
//    score >= SENTINEL_CONFL_MIN_SCORE, net factor agreement >=
//    SENTINEL_CONFL_MIN_NET in the seat direction, scanner bias agrees.
//  - coin NOT covered (micro-cap alts outside the 49-name scan universe)
//    -> the alternate stack must UNANIMOUSLY agree: TradingView
//    Recommend.All rating beyond SENTINEL_CONFL_TV_FLOOR in the seat
//    direction AND a same-direction market-scanner signal at
//    score >= SENTINEL_CONFL_MS_MIN. Any conflict or <2 agreements
//    rejects — an unmeasurable seat is not a high-conviction seat.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const API = path.join(DIR, '..', 'api');
const STATE = path.join(DIR, '..', 'state');

const MIN_SCORE = +(process.env.SENTINEL_CONFL_MIN_SCORE || 10);
const MIN_NET = +(process.env.SENTINEL_CONFL_MIN_NET || 3);
const TV_FLOOR = +(process.env.SENTINEL_CONFL_TV_FLOOR || 0.10);
const MS_MIN = +(process.env.SENTINEL_CONFL_MS_MIN || 60);
const MIN_AGREE = +(process.env.SENTINEL_CONFL_MIN_AGREE || 2);
const REQUIRE_BIAS = (process.env.SENTINEL_CONFL_BIAS || '1') !== '0';
const CACHE_MS = 5000;
// time-is-master-secret + follow-the-money layer (timeflow.mjs):
// SENTINEL_TF_MODE = gate (hard block on conflict) | score (annotate only) | off
const TF_MODE = (process.env.SENTINEL_TF_MODE || 'score').toLowerCase();

let cache = { t: 0, confl: null, tv: null, ms: null, tf: null };
function load() {
  if (Date.now() - cache.t < CACHE_MS) return cache;
  const rd = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
  cache = {
    t: Date.now(),
    confl: rd(path.join(API, 'confluence.json')),
    tv: rd(path.join(STATE, 'tv-ratings.json')),
    ms: rd(path.join(API, 'market-scanner.json')),
    tf: rd(path.join(STATE, 'timeflow.json')),
  };
  return cache;
}

// returns { block, note } — money conflict always blocks in gate mode;
// session-lean conflict blocks only inside a live zone with no fib node.
function tfCheck(sym, dir, tf) {
  if (TF_MODE === 'off' || !tf?.coins) return { block: false, note: '' };
  const c = tf.coins[sym];
  if (!c) return { block: false, note: '' };
  const conflicts = [];
  const notes = [];
  if (c.moneyBias && c.moneyBias !== 'flat') {
    if (c.moneyBias === dir) notes.push(`money-${c.moneyBias}(${c.moneyScore})`);
    else conflicts.push(`money-${c.moneyBias}`);
  }
  const zl = c.zoneLean;
  if (zl && zl !== 'flat' && zl !== dir && c.zone !== 'OFF' && !c.fibNode)
    conflicts.push(`time-${zl}`);
  if (c.fibNode && c.minsToCatalyst <= 30) notes.push('fib-node+cat');
  const block = TF_MODE === 'gate' && conflicts.length > 0;
  return { block, note: [...notes, ...conflicts].join(' ') };
}

export function confluenceVerdict(symbol, direction) {
  const sym = String(symbol || '').toUpperCase();
  const dir = String(direction || '').toUpperCase() === 'SHORT' ? 'bear' : 'bull';
  const biasWant = dir === 'bear' ? 'SHORT' : 'LONG';
  const base = sym.replace(/USDT$/i, '').toUpperCase();
  const { confl, tv, ms, tf } = load();
  const coin = confl?.coins?.[base];
  const tfv = tfCheck(sym, dir, tf);

  if (coin) {
    const score = +coin.confluence || 0;
    const f = Array.isArray(coin.factors) ? coin.factors : [];
    const opp = dir === 'bull' ? 'bear' : 'bull';
    const aligned = f.filter((x) => x && x.dir === dir).length;
    const opposed = f.filter((x) => x && x.dir === opp).length;
    const net = aligned - opposed;
    const biasOk = !REQUIRE_BIAS || String(coin.bias || '').toUpperCase() === biasWant;
    const ok = score >= MIN_SCORE && net >= MIN_NET && biasOk && !tfv.block;
    return {
      ok,
      reason: (ok ? `confluence ${score} net${net > 0 ? '+' : ''}${net} bias ${coin.bias}`
                 : `low-confluence score ${score}<${MIN_SCORE} net${net}<${MIN_NET} bias ${coin.bias || '?'}`)
              + (tfv.note ? ` | tf: ${tfv.note}` : ''),
      score, net, bias: coin.bias, covered: true,
    };
  }

  // uncovered symbol — alternate stack must unanimously agree
  let agree = 0, disagree = 0; const src = [];
  const rate = tv?.rates?.[sym] ?? tv?.rates?.[base];
  if (Number.isFinite(+rate)) {
    const r = +rate;
    const hit = dir === 'bull' ? r >= TV_FLOOR : r <= -TV_FLOOR;
    const miss = dir === 'bull' ? r <= -TV_FLOOR : r >= TV_FLOOR;
    if (hit) { agree++; src.push(`tv${r >= 0 ? '+' : ''}${r.toFixed(2)}`); }
    else if (miss) { disagree++; src.push(`tv${r >= 0 ? '+' : ''}${r.toFixed(2)}!`); }
  }
  const sig = (ms?.signals || []).find((s) =>
    String(s.asset || s.symbol || '').replace(/USDT$/i, '').toUpperCase() === base ||
    String(s.symbol || '').toUpperCase() === sym);
  if (sig) {
    const sdir = String(sig.direction || sig.side || '').toUpperCase();
    const sscore = +sig.score || +sig.fusedScore || 0;
    if (sdir === biasWant && sscore >= MS_MIN) { agree++; src.push(`ms${sscore}`); }
    else if (sdir && sdir !== biasWant) { disagree++; src.push(`ms-${sdir}`); }
  }
  const ok = disagree === 0 && agree >= MIN_AGREE && !tfv.block;
  return {
    ok,
    reason: (ok ? `confluence-stack ${src.join(' ')}`
               : `low-confluence-stack ${src.length ? src.join(' ') : 'no-data'} (need ${MIN_AGREE} agree, 0 conflict)`)
            + (tfv.note ? ` | tf: ${tfv.note}` : ''),
    agree, disagree, covered: false,
  };
}
