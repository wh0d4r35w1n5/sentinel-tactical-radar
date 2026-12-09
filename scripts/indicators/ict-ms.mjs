/**
 * ICT market structure — clean-room implementation.
 *
 * Implements standard ICT / smart-money structure, not the invite-only Pine
 * source: confirmed swing highs and lows, HH/HL/LH/LL classification, horizontal
 * levels, and BOS / CHoCH breaks. A swing is confirmed only after `lookback`
 * further candles have closed, so the output never repaints. An event is emitted
 * only on the close of the candle that breaks a confirmed level.
 *
 * Pure functions over ascending OHLC candles: no exchange calls, no state writes,
 * no order endpoints.
 *
 * Definitions used here:
 * - BOS: a close through the last confirmed swing in the current trend direction.
 * - CHoCH: the first close through the last confirmed swing against the trend.
 * - With no trend yet, the first break is labelled BOS and sets the trend.
 */

export const ICT_DEFAULTS = Object.freeze({ lookback: 5 });

/**
 * @param {Array<{t:number,o:number,h:number,l:number,c:number}>} candles ascending
 * @param {object} [opts]
 * @returns {{
 *   swings: Array<{i:number,t:number,type:'high'|'low',price:number,label:'HH'|'HL'|'LH'|'LL',
 *     confirmedAt:number,brokenAt:number|null}>,
 *   events: Array<{i:number,t:number,type:'BOS'|'CHoCH',dir:'up'|'down',level:number,swingI:number}>,
 *   trend: -1|0|1
 * }}
 */
export function ictMarketStructure(candles, opts = {}) {
  const lb = Math.max(1, Math.floor(+(opts?.lookback ?? ICT_DEFAULTS.lookback) || ICT_DEFAULTS.lookback));
  const src = Array.isArray(candles) ? candles : [];
  const n = src.length;
  const swings = [];
  const events = [];
  let trend = 0;
  let prevHigh = null;
  let prevLow = null;
  let activeHigh = null;
  let activeLow = null;
  let hiLabels = 0;
  let loLabels = 0;

  for (let i = 0; i < n; i++) {
    // Confirm the swing whose right-side window ends at this closed candle.
    const s = i - lb;
    if (s >= lb && s + lb === i) {
      let isHigh = true;
      let isLow = true;
      const h = +src[s].h;
      const l = +src[s].l;
      for (let k = s - lb; k <= s + lb; k++) {
        if (k === s) continue;
        if (+src[k].h >= h) isHigh = false;
        if (+src[k].l <= l) isLow = false;
      }
      if (isHigh) {
        let label = 'HH';
        if (prevHigh) label = h > prevHigh.price ? 'HH' : 'LH';
        const sw = { i: s, t: +src[s].t, type: 'high', price: h, label, confirmedAt: i, brokenAt: null };
        swings.push(sw);
        prevHigh = sw;
        activeHigh = sw;
        hiLabels++;
      }
      if (isLow) {
        let label = 'HL';
        if (prevLow) label = l > prevLow.price ? 'HL' : 'LL';
        const sw = { i: s, t: +src[s].t, type: 'low', price: l, label, confirmedAt: i, brokenAt: null };
        swings.push(sw);
        prevLow = sw;
        activeLow = sw;
        loLabels++;
      }
      // Initialise the trend from the first complete pair of labels.
      if (trend === 0 && hiLabels >= 2 && loLabels >= 2 && prevHigh && prevLow) {
        if (prevHigh.label === 'HH' && prevLow.label === 'HL') trend = 1;
        else if (prevHigh.label === 'LH' && prevLow.label === 'LL') trend = -1;
      }
    }

    const close = +src[i].c;
    if (activeHigh && close > activeHigh.price) {
      const type = trend === -1 ? 'CHoCH' : 'BOS';
      events.push({ i, t: +src[i].t, type, dir: 'up', level: activeHigh.price, swingI: activeHigh.i });
      activeHigh.brokenAt = i;
      activeHigh = null;
      trend = 1;
    } else if (activeLow && close < activeLow.price) {
      const type = trend === 1 ? 'CHoCH' : 'BOS';
      events.push({ i, t: +src[i].t, type, dir: 'down', level: activeLow.price, swingI: activeLow.i });
      activeLow.brokenAt = i;
      activeLow = null;
      trend = -1;
    }
  }

  for (const sw of swings) if (sw.brokenAt == null) sw.brokenAt = null;
  return { swings, events, trend };
}
