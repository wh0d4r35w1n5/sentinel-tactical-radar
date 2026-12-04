// tests/gate-wiring.test.mjs — a static guard, because the runtime suite
// cannot see a revert: the machine lanes' pin path needs a venue to exercise,
// so a lane could go back to its own side-blind rule and the suite would
// still pass. These grep-level assertions fail instead.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, 'scripts', rel), 'utf8');
const LANES = ['bitget-watch.mjs', 'liq-guard.mjs', 'demo-armor.mjs', 'deploy-loop.mjs', 'bitget-exec.mjs'];

for (const lane of LANES) {
  test(`${lane} uses the shared hands-off pin rule`, () => {
    const s = read(lane);
    assert.match(s, /hands-off\.mjs'/, 'imports the shared rule');
    assert.ok(/machineProof|pinOwnOpenSeat/.test(s), 'uses machineProof/pinOwnOpenSeat');
    assert.ok(!s.includes('writeFileSync(seatsPath'), 'never writes the pin file directly');
    assert.ok(!/apiProven\s*=/.test(s), 'no local copy of the ownership proof');
  });
}

test('the lanes that could manage a seat skip a boosted voucher seat', () => {
  // bitget-exec skips boosted seats inline (grant/coupon); the others use isBoosted
  assert.ok(/isBoosted\s*\(/.test(read('bitget-watch.mjs')), 'watcher skips boosted');
  assert.ok(/isBoosted\s*\(/.test(read('liq-guard.mjs')), 'liq-guard skips boosted');
  assert.ok(/isBoosted\s*\(/.test(read('demo-armor.mjs')), 'demo-armor skips boosted');
  assert.ok(/\+p\.grant > 0 \|\| \+p\.coupon > 0/.test(read('bitget-exec.mjs')), 'exec skips boosted');
});

test('the gate is the one pin writer, in the v2 shape', () => {
  const s = read('hands-off.mjs');
  assert.ok(s.includes('export function pinMachineSeat'));
  assert.ok(s.includes('export function pinOwnOpenSeat'));
  assert.ok(s.includes('export function unpinMachineSeat'));
  assert.ok(s.includes('v: 2'), 'writes v2 pins');
  assert.ok(/legacy numeric pins|typeof pin === 'object'/.test(s), 'ignores legacy numeric pins');
});
