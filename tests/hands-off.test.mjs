// The hands-off classifier's committed test. It exists because the bybit gate
// shipped silently INERT: handsOff() read only `total`, every bybit seat
// carries `size`, so each bybit seat returned false ("the machine owns it")
// and no audit saw it. A seat shape that disables the gate must fail here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { handsOff, MUTATING_PATHS, BYBIT_MUTATING } from '../scripts/hands-off.mjs';

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
const postPaths = (rel) => {
  const src = read(rel);
  const used = new Set([...src.matchAll(/api\('POST', '([^']+)'/g)].map((m) => m[1]));
  const listed = src.includes('MUTATING_PATHS') || src.includes('BYBIT_MUTATING');
  return { used, listed };
};

test('a boosted voucher or coupon seat is hands-off', () => {
  assert.equal(handsOff({ symbol: 'AAAUSDT', total: '1', grant: '5' }), 'boosted');
  assert.equal(handsOff({ symbol: 'AABUSDT', total: '1', coupon: '3' }), 'boosted');
  // both fields present, the first zero: the credit still backs the margin
  assert.equal(handsOff({ symbol: 'AACUSDT', total: '1', grant: '0', coupon: '3' }), 'boosted');
});

test('unknown ownership fails closed (never "the machine owns it")', () => {
  assert.equal(handsOff({ symbol: 'BBBUSDT', total: '1' }), 'unproven');
  assert.equal(handsOff({ symbol: 'BBBUSDT', total: '1', holdSide: 'short' }), 'unproven');
});

test('a bybit-shaped seat (size, no total) is classified, not disarmed', () => {
  // regression: the first guard read only `total` — every bybit seat then
  // returned false and the whole bybit gate was inert
  assert.equal(handsOff({ symbol: 'CCCUSDT', size: '2', side: 'Buy' }), 'unproven');
  assert.equal(handsOff({ symbol: 'CCCUSDT', size: '2', side: 'Sell', grant: '1' }), 'boosted');
});

test('a machine seat is proven by its pin, its ledger or its own api fills', () => {
  // the pin is only trusted in the v2 shape; a legacy numeric pin (the
  // loose, side-blind rule's output) is dead — fail closed
  assert.equal(handsOff({ symbol: 'DDDUSDT', total: '1', cTime: 123, holdSide: 'long' },
    { seats: { 'DDDUSDT:long': { ct: 123, v: 2 } }, ledger: [] }), false);
  assert.notEqual(handsOff({ symbol: 'DDDUSDT', total: '1', cTime: 123, holdSide: 'long' },
    { seats: { 'DDDUSDT:long': 123 }, ledger: [] }), false);
  assert.equal(handsOff({ symbol: 'EEEUSDT', total: '1', cTime: 456 },
    { seats: {}, ledger: [{ symbol: 'EEEUSDT', seatCtime: 456 }] }), false);
  assert.equal(handsOff({ symbol: 'FFFUSDT', total: '1', cTime: 1000, holdSide: 'short' },
    { seats: {}, ledger: [], fills: [{ symbol: 'FFFUSDT', tradeSide: 'open', holdSide: 'short', cTime: 1100, enterPointSource: 'api' }] }), false);
});

test('a hand fill or the other side never proves a manual seat as the machine', () => {
  assert.equal(handsOff({ symbol: 'GGGUSDT', total: '1', cTime: 1000, holdSide: 'long' },
    { seats: {}, ledger: [], fills: [{ symbol: 'GGGUSDT', tradeSide: 'open', holdSide: 'long', cTime: 1100, enterPointSource: 'ios' }] }), 'unproven');
  assert.equal(handsOff({ symbol: 'HHHUSDT', total: '1', cTime: 1000, holdSide: 'short' },
    { seats: {}, ledger: [], fills: [{ symbol: 'HHHUSDT', tradeSide: 'open', holdSide: 'long', cTime: 1100, enterPointSource: 'api' }] }), 'unproven');
});

test('a closed seat is never blocked', () => {
  assert.equal(handsOff({ symbol: 'IIIUSDT', total: '0' }), false);
  assert.equal(handsOff(null), false);
});

test('every POST path an adapter calls is on its gated list', () => {
  const bitget = postPaths('../scripts/exchange/bitget.mjs');
  assert.ok(bitget.used.size > 0, 'bitget POST paths not found');
  assert.ok(bitget.listed, 'bitget adapter does not use the shared list');
  for (const p of bitget.used) assert.ok(MUTATING_PATHS.includes(p), `bitget ${p} is not gated`);
  const bybit = postPaths('../scripts/exchange/bybit.mjs');
  assert.ok(bybit.used.size > 0, 'bybit POST paths not found');
  assert.ok(bybit.listed, 'bybit adapter does not use the shared list');
  for (const p of bybit.used) assert.ok(BYBIT_MUTATING.includes(p), `bybit ${p} is not gated`);
});
