# VWB + ICT market structure overlays

Two clean-room indicators, one research harness, one shared dashboard overlay.
No Pine source was copied. The behaviour is rebuilt from the public Uptrick
input description and standard ICT definitions.

## Modules (pure)

- `vwb.mjs` — Volume Weighted Bands.
  - `length` 24: VWMA and EMA of close.
  - `smoothLen` 14: EMA of `(VWMA + EMA) / 2`.
  - `mult` 14: main bands at ±14 × ATR(`atrLen`) — the operator's requested default.
  - `atrLen` 14.
  - `cloudLow` 2, `cloudHigh` 5: lower cloud at −2 × ATR, upper at +5 × ATR,
    inside the 14× bands.
  - `trendMult` 5: trend flips on a close through the 5× cloud edge, so the
    Up/Down labels still exist while the 14× envelope is far away.
  - The public script's 1× setting is kept only as a labelled research
    comparison (`mult: 1, trendMult: 1`), not as the shipped default.
  - Output per candle: `upper`, `lower`, `cloudUpper`, `cloudLower`, `baseline`,
    `atr`, `trend` (−1/0/1), `flip`.

- `ict-ms.mjs` — ICT market structure.
  - `lookback` 5: a swing is confirmed only after 5 further closed candles.
  - Swing labels HH / HL / LH / LL.
  - BOS = close through the last confirmed swing with the trend.
  - CHoCH = first close through the last confirmed swing against the trend.
  - Output: `swings[]` (with `confirmedAt`, `brokenAt`), `events[]`, `trend`.
  - A swing or event is never rewritten; a prefix run returns exactly the
    events that had closed at that point.

Both modules are exchange-free and side-effect free.

## Dashboard overlay

`overlay-ui.js` is the browser body. `build-overlays.mjs` strips the ESM
keywords from the two modules and injects the same code into both pages:

```sh
node scripts/indicators/build-overlays.mjs
```

Markers `<!-- VWB-ICT:START -->` / `<!-- VWB-ICT:END -->` hold the block. The
publisher copies `dashboard.html` and `index.html` (as
`index-radar-archive.html`), so both pages carry the overlay with no extra
asset path. Do not use the dead `/sentinel-tactical-radar/*.js` paths.

The panel fetches public Bitget candles (240 bars, 5m/15m/1H) or reuses the old
page's `mdCandles` loader. It is display only; it cannot place an order.

## Research

```sh
node scripts/indicators/research.mjs --fetch
```

Reads stored `state/klines-*.json` for ETH/BTC, optionally adds public 15m
history (labelled separately), and reports for each signal:

- n, hit rate after the 0.17% round-trip fee;
- average gross move after the signal and average net move;
- net A$ on a fixed A$1,000 notional per signal;
- the requested 14× VWB and the 1× public-script comparison, side by side;
- pooled rows are labelled non-independent, never counted as extra evidence.

The verdict prints `NO EDGE AFTER 0.17% ROUND-TRIP FEE` when the sample is
large enough and net is not positive. Small samples print `INSUFFICIENT SAMPLE`
instead of a lucky number.

## Tests

```sh
node scripts/indicators/selftest.mjs
```

Covers warmup, band ordering, hand-computed baseline/ATR/band values, trend
flips, swing confirmation timing, BOS/CHoCH classification against the prior
trend, and a prefix test that proves no repaint.

Check that the served pages still match the module sources after any edit:

```sh
node scripts/indicators/build-overlays.mjs --check
```
