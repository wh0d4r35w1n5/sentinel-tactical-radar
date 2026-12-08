// list-demo-positions.mjs — venue truth for Close All. Prints one JSON line:
// {ok, seats:[{symbol,lane,side,size}], errors:[...]}.
// Only the demo books are touched; live credentials are never used.
import './load-env.mjs';
import { makeExchange } from './exchange/index.mjs';

const LANES = [
  { id: 'demo-bybit', ex: 'bybit' },
  { id: 'demo-bitget', ex: 'bitget' },
];
const seats = [];
const errors = [];
let okLanes = 0;
for (const lane of LANES) {
  try {
    const X = makeExchange({ ...process.env, SENTINEL_EXEC: 'demo', SENTINEL_EXCHANGE: lane.ex });
    const rows = await X.getPos();
    if (!Array.isArray(rows)) throw new Error('position list was not an array');
    okLanes++;
    for (const p of rows) {
      const size = +(p.total ?? p.size ?? 0);
      const symbol = String(p.symbol || '').toUpperCase().trim();
      if (!symbol || !(size > 0)) continue;
      seats.push({ symbol, lane: lane.id, side: p.side || p.holdSide || null, size });
    }
  } catch (e) {
    errors.push(`${lane.id}: ${String((e && e.message) || e).slice(0, 120)}`);
  }
}
console.log(JSON.stringify({ ok: errors.length === 0 && okLanes === LANES.length, seats, errors }));
