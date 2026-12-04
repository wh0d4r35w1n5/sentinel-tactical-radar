// tests/machine-seat-pin.test.mjs — the MSTR voucher burn, pinned down.
//
// A manual LONG at cTime 1000 was pinned as the machine's by a machine api
// SHORT fill at 2000 (the watcher/liq-guard/demo-armor rule proved ANY open
// on the symbol), and a machine lane then closed the operator's trade. These
// tests assert the ONE shared rule: a pin needs the seat's OWN same-side api
// opens within ±2s of its cTime, a legacy numeric pin is dead, and
// pinMachineSeat both writes only v2 pins and purges a looser one.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { machineProof, pinMachineSeat, pinOwnOpenSeat, unpinMachineSeat, handsOff } from '../scripts/hands-off.mjs';

const MANUAL = { symbol: 'ZZZUSDT', total: '1', holdSide: 'long', cTime: 1000 };
const CROSS = [{ symbol: 'ZZZUSDT', tradeSide: 'open', holdSide: 'short', cTime: 2000, enterPointSource: 'api' }];
const OWN = [{ symbol: 'ZZZUSDT', tradeSide: 'open', holdSide: 'long', cTime: 1000, enterPointSource: 'api' }];

test('a machine api fill on the OTHER side never proves a manual seat', () => {
  assert.equal(machineProof(MANUAL, { fills: CROSS }), null);
  assert.notEqual(handsOff(MANUAL, { fills: CROSS }), false);
  // and the true machine seat on that same fill IS proven
  assert.equal(machineProof({ symbol: 'ZZZUSDT', holdSide: 'short', cTime: 2000 }, { fills: CROSS }), 'fills');
});

test('a fill outside the ±2s window or a cTime-0 seat never proves either', () => {
  const late = [{ symbol: 'ZZZUSDT', tradeSide: 'open', holdSide: 'long', cTime: 9000, enterPointSource: 'api' }];
  assert.equal(machineProof(MANUAL, { fills: late }), null);
  assert.equal(machineProof({ ...MANUAL, cTime: 0 }, { fills: OWN }), null);
  // a legacy numeric pin is dead: it was written by the loose, side-blind rule
  assert.equal(machineProof(MANUAL, { seats: { 'ZZZUSDT:long': 1000 } }), null);
  // the v2 pin written by pinMachineSeat is the proven shape
  assert.equal(machineProof(MANUAL, { seats: { 'ZZZUSDT:long': { ct: 1000, v: 2 } } }), 'seat');
  assert.equal(machineProof(MANUAL, { seats: { 'ZZZUSDT:long': { ct: 999, v: 2 } } }), null);
});

test('pinMachineSeat writes only a proven v2 pin and purges a looser one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-'));
  const file = path.join(dir, 'state', 'machine-seats.json');
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  // a legacy numeric pin for this exact cTime — the loose rule's output
  fs.writeFileSync(file, JSON.stringify({ 'ZZZUSDT:long': 1000 }));
  assert.equal(pinMachineSeat(MANUAL, CROSS, dir), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
  assert.equal(pinMachineSeat(MANUAL, OWN, dir), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { 'ZZZUSDT:long': { ct: 1000, v: 2 } });
  assert.equal(pinOwnOpenSeat('ZZZUSDT', 'short', 2000, dir), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')),
    { 'ZZZUSDT:long': { ct: 1000, v: 2 }, 'ZZZUSDT:short': { ct: 2000, v: 2 } });
  fs.rmSync(dir, { recursive: true, force: true });
});


test('a v2 pin is never purged by an unproven seat (inert pin survives)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-'));
  const file = path.join(dir, 'state', 'machine-seats.json');
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  // a v2 pin for an OLDER seat of the same key: inert (its cTime matches no
  // open seat) and must not be deleted by the manual seat's pass
  fs.writeFileSync(file, JSON.stringify({ 'ZZZUSDT:long': { ct: 999, v: 2 } }));
  const others = [{ symbol: 'ZZZUSDT', tradeSide: 'open', holdSide: 'short', cTime: 5000, enterPointSource: 'ios' }];
  assert.equal(pinMachineSeat(MANUAL, others, dir), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { 'ZZZUSDT:long': { ct: 999, v: 2 } });
  // a legacy numeric pin for this exact seat is the one purgeable shape
  fs.writeFileSync(file, JSON.stringify({ 'ZZZUSDT:long': 1000 }));
  assert.equal(pinMachineSeat(MANUAL, others, dir), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
  fs.rmSync(dir, { recursive: true, force: true });
});

test('unpinMachineSeat drops a boosted seat pin and nothing else', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-'));
  const file = path.join(dir, 'state', 'machine-seats.json');
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ 'ZZZUSDT:long': { ct: 1000, v: 2 }, 'AAAUSDT:short': { ct: 2, v: 2 } }));
  assert.equal(unpinMachineSeat({ symbol: 'ZZZUSDT', holdSide: 'long', total: '1', cTime: 1000 }, dir), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { 'AAAUSDT:short': { ct: 2, v: 2 } });
  assert.equal(unpinMachineSeat({ symbol: 'ZZZUSDT', holdSide: 'long', total: '1', cTime: 1000 }, dir), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
