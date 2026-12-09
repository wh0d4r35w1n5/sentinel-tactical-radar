/**
 * Uptrick-style Volume Weighted Bands — clean-room implementation.
 *
 * Not a copy of the TradingView Pine source. Rebuilt from the public input
 * description: the trend baseline is the EMA of the average of a VWMA and an
 * EMA (both length 24), smoothed again (14); the main bands sit at the
 * requested 14 × ATR(14); the cloud pair uses 2 and 5 × ATR inside them; the
 * trend flips when a close crosses the 5 × ATR cloud edge, so the Up/Down
 * labels still exist when the 14 × envelope is far away.
 *
 * The operator's brief asked for length 24 and multiplier 14 by default. The
 * public script's own title uses 1 × ATR; 1× is available as a preset in the
 * research harness for comparison, but it is not the shipped default.
 * Pure functions over ascending OHLCV candles: no exchange calls, no state
 * writes, no order endpoints. Volume is quote volume when present (USDT).
 */

export const VWB_DEFAULTS = Object.freeze({
  length: 24,
  smoothLen: 14,
  mult: 14,
  atrLen: 14,
  cloudLow: 2,
  cloudHigh: 5,
  trendMult: 5,
});

const num = (v) => (Number.isFinite(+v) ? +v : 0);

function emaSeries(vals, len) {
  const out = new Array(vals.length).fill(null);
  let sum = 0, count = 0, prev = null;
  const k = 2 / (len + 1);
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i];
    if (v == null) continue;
    if (prev == null) {
      sum += v;
      count++;
      if (count === len) {
        prev = sum / len;
        out[i] = prev;
      }
    } else {
      prev = v * k + prev * (1 - k);
      out[i] = prev;
    }
  }
  return out;
}

function atrSeries(candles, len) {
  const n = candles.length;
  const out = new Array(n).fill(null);
  if (!n) return out;
  const tr = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const h = num(candles[i].h), l = num(candles[i].l), pc = i > 0 ? num(candles[i - 1].c) : null;
    tr[i] = pc == null ? h - l : Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  }
  if (n < len) return out;
  let sum = 0;
  for (let i = 0; i < len; i++) sum += tr[i];
  let atr = sum / len;
  out[len - 1] = atr;
  for (let i = len; i < n; i++) {
    atr = (atr * (len - 1) + tr[i]) / len;
    out[i] = atr;
  }
  return out;
}

/**
 * @param {Array<{t:number,o:number,h:number,l:number,c:number,v?:number,qv?:number}>} candles ascending
 * @param {object} [opts] length, smoothLen, mult, atrLen, cloudLow, cloudHigh, trendMult
 * @returns {Array<{t:number,baseline:number|null,atr:number|null,upper:number|null,lower:number|null,
 *   cloudUpper:number|null,cloudLower:number|null,trend:-1|0|1,flip:boolean}>}
 */
export function volumeWeightedBands(candles, opts = {}) {
  const o = { ...VWB_DEFAULTS, ...(opts || {}) };
  const len = Math.max(2, Math.floor(num(o.length) || VWB_DEFAULTS.length));
  const smoothLen = Math.max(1, Math.floor(num(o.smoothLen) || VWB_DEFAULTS.smoothLen));
  const atrLen = Math.max(1, Math.floor(num(o.atrLen) || VWB_DEFAULTS.atrLen));
  const mult = Math.max(0, num(o.mult));
  const cloudLow = Math.max(0, num(o.cloudLow));
  const cloudHigh = Math.max(cloudLow, num(o.cloudHigh));
  const trendMult = Math.max(0, num(o.trendMult));
  const src = Array.isArray(candles) ? candles : [];
  const n = src.length;

  // VWMA (volume-weighted close) and EMA (close) over the same lookback.
  const vwma = new Array(n).fill(null);
  const ema = emaSeries(src.map((c) => num(c.c)), len);
  for (let i = len - 1; i < n; i++) {
    let sw = 0, sp = 0;
    for (let k = i - len + 1; k <= i; k++) {
      const w = Math.max(0, num(src[k].v ?? src[k].qv ?? src[k].volume));
      sw += w;
      sp += num(src[k].c) * w;
    }
    vwma[i] = sw > 0 ? sp / sw : (() => {
      let s = 0;
      for (let k = i - len + 1; k <= i; k++) s += num(src[k].c);
      return s / len;
    })();
  }

  // Blend, then smooth the blend. Keep nulls until the smooth window is full.
  const blend = new Array(n).fill(null);
  for (let i = 0; i < n; i++) if (vwma[i] != null && ema[i] != null) blend[i] = (vwma[i] + ema[i]) / 2;
  const baseline = new Array(n).fill(null);
  const smoothK = 2 / (smoothLen + 1);
  let seed = [], prev = null;
  for (let i = 0; i < n; i++) {
    if (blend[i] == null) continue;
    if (prev == null) {
      seed.push(blend[i]);
      if (seed.length === smoothLen) {
        prev = seed.reduce((s, v) => s + v, 0) / smoothLen;
        baseline[i] = prev;
      }
    } else {
      prev = blend[i] * smoothK + prev * (1 - smoothK);
      baseline[i] = prev;
    }
  }

  const atr = atrSeries(src, atrLen);
  const out = [];
  let trend = 0;

  for (let i = 0; i < n; i++) {
    const row = { t: num(src[i]?.t), baseline: null, atr: null, upper: null, lower: null, cloudUpper: null, cloudLower: null, trend: 0, flip: false };
    if (baseline[i] != null && atr[i] != null) {
      const b = baseline[i], a = atr[i];
      row.baseline = b;
      row.atr = a;
      row.upper = b + mult * a;
      row.lower = b - mult * a;
      // Cloud pair: 5× upper edge / 2× lower edge, both inside the 14× bands.
      row.cloudUpper = b + cloudHigh * a;
      row.cloudLower = b - cloudLow * a;

      const close = num(src[i].c);
      let next = trend;
      if (close > b + trendMult * a) next = 1;
      else if (close < b - trendMult * a) next = -1;
      if (next !== 0 && next !== trend) row.flip = true;
      trend = next;
      row.trend = trend;
    }
    out.push(row);
  }
  return out;
}
