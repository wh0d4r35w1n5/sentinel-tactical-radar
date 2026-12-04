// adapter-gate.test.mjs — proves the hands-off gate FIRES at the transport
// boundary, on a stubbed venue, without touching a real book.
//
// Why this test exists: deploy/dry-run-gate.sh used to declare a fake symbol
// (ZZZUSDT) operator-held and ask the exec to close it, then grep for a
// "hands-off: ZZZUSDT" line. But the gate classifies OPEN seats — with no
// open seat on that symbol the adapter returns early and never writes that
// line, so the proof could never fire (blocks stayed 0 even with a correct
// gate). Here the venue's position list is stubbed, so one open seat on the
// fake contract exists only in memory: the adapter's own assertHandsOff runs
// against it and every machine money write must be refused. Nothing is sent
// to Bitget/Bybit; global fetch is replaced before the adapter is built.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeBitget } from '../scripts/exchange/bitget.mjs';
import { makeBybit } from '../scripts/exchange/bybit.mjs';

const BITGET_SEAT = {
  symbol: 'ZZZUSDT', holdSide: 'long', total: '1', marginCoin: 'USDT',
  openPriceAvg: '1', cTime: 1730000000000,
};
const BYBIT_SEAT = {
  symbol: 'ZZZUSDT', side: 'Buy', size: '1', createdTime: '1730000000000',
};

function stubVenue(handler) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    const method = String(opts.method || 'GET').toUpperCase();
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ method, path: u.pathname, body });
    const payload = handler({ method, path: u.pathname, body });
    return { ok: true, status: 200, json: async () => payload };
  };
  return calls;
}

const bitgetVenue = (seat = BITGET_SEAT) => stubVenue(({ method, path }) => {
  if (method === 'GET' && path === '/api/v2/mix/position/all-position')
    return { code: '00000', data: seat ? [seat] : [] };
  if (method === 'GET' && path === '/api/v2/mix/order/fills')
    return { code: '00000', data: { fillList: [] } };
  return { code: '00000', data: { orderId: 'stub-order', clientOid: 'stub' } };
});

const bybitVenue = (seat = BYBIT_SEAT) => stubVenue(({ method, path }) => {
  if (method === 'GET' && path === '/v5/position/list')
    return { retCode: 0, result: { list: seat ? [seat] : [] } };
  return { retCode: 0, result: { orderId: 'stub-order' } };
});

const env = (overrides) => {
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};

// every `test` below starts from a clean marker set, so one leak cannot make
// a later gate look safe (or unsafe) for the wrong reason.
const withEnv = async (updates, fn) => {
  const saved = {};
  for (const k of Object.keys(updates)) saved[k] = process.env[k];
  env(updates);
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) env({ [k]: v });
  }
};

test('the bitget gate refuses a machine close on an operator-held seat', async () => {
  bitgetVenue();
  const X = makeBitget({ key: 'k', secret: 's', pass: 'p', mode: 'live' });
  await withEnv({ SENTINEL_MANUAL_HOLD: 'ZZZUSDT', SENTINEL_OPERATOR_CLOSE: undefined }, async () => {
    await assert.rejects(X.closePosition('ZZZUSDT', 'long'), /hands-off: ZZZUSDT .* declared seat/);
  });
});

test('the bitget gate refuses a plan cancel on an operator-held seat', async () => {
  bitgetVenue();
  const X = makeBitget({ key: 'k', secret: 's', pass: 'p', mode: 'live' });
  await withEnv({ SENTINEL_MANUAL_HOLD: 'ZZZUSDT', SENTINEL_OPERATOR_CLOSE: undefined }, async () => {
    await assert.rejects(
      X.cancelPlanOrders('ZZZUSDT', 'loss_plan', ['1']),
      /hands-off: ZZZUSDT .* declared seat/);
  });
});

test('the bitget gate refuses an account-wide sweep while an operator seat is open', async () => {
  bitgetVenue();
  const X = makeBitget({ key: 'k', secret: 's', pass: 'p', mode: 'live' });
  await withEnv({ SENTINEL_MANUAL_HOLD: 'ZZZUSDT', SENTINEL_OPERATOR_CLOSE: undefined }, async () => {
    await assert.rejects(X.vaultTransfer(1), /hands-off: .*account-wide money write/);
  });
});

test('the bitget operator bypass opens only its own close, never a machine write', async () => {
  bitgetVenue();
  const X = makeBitget({ key: 'k', secret: 's', pass: 'p', mode: 'live' });
  await withEnv({ SENTINEL_MANUAL_HOLD: 'ZZZUSDT' }, async () => {
    // the closer process: the ✕ must work on the operator's own seat
    env({ SENTINEL_OPERATOR_CLOSE: '1' });
    const res = await X.closePosition('ZZZUSDT', 'long');
    assert.equal(res?.orderId, 'stub-order');
    // the same marker must not open the plan-cancel lane on that seat
    await assert.rejects(
      X.cancelPlanOrders('ZZZUSDT', 'loss_plan', ['1']),
      /hands-off: ZZZUSDT .* declared seat/);
    // and it must not open an account-wide sweep
    await assert.rejects(X.vaultTransfer(1), /hands-off: .*account-wide money write/);
    env({ SENTINEL_OPERATOR_CLOSE: undefined });
  });
});

test('a boosted voucher seat is refused before the manual-hold label', async () => {
  bitgetVenue({ ...BITGET_SEAT, grant: '5' });
  const X = makeBitget({ key: 'k', secret: 's', pass: 'p', mode: 'live' });
  await withEnv({ SENTINEL_MANUAL_HOLD: undefined, SENTINEL_OPERATOR_CLOSE: undefined }, async () => {
    await assert.rejects(X.closePosition('ZZZUSDT', 'long'), /boosted seat/);
  });
});

test('a flat book is never blocked: no seat, no refusal', async () => {
  bitgetVenue(null);
  const X = makeBitget({ key: 'k', secret: 's', pass: 'p', mode: 'demo' });
  await withEnv({ SENTINEL_MANUAL_HOLD: 'ZZZUSDT', SENTINEL_OPERATOR_CLOSE: undefined }, async () => {
    // with no open seat on the symbol a machine close is a no-op/write
    // through — there is nothing to protect, so nothing is refused
    const res = await X.closePosition('ZZZUSDT', 'long');
    assert.equal(res?.orderId, 'stub-order');
  });
});

test('the bybit gate refuses a machine flatten and an account-wide transfer on an operator seat', async () => {
  bybitVenue();
  const X = makeBybit({ key: 'k', secret: 's', mode: 'demo', host: 'https://api-demo.bybit.com' });
  await withEnv({ SENTINEL_MANUAL_HOLD: 'ZZZUSDT', SENTINEL_OPERATOR_CLOSE: undefined }, async () => {
    await assert.rejects(X.closePosition('ZZZUSDT', 'long'), /hands-off: ZZZUSDT long — declared seat/);
    await assert.rejects(X.vaultTransfer(1), /hands-off: .*account-wide money write/);
  });
});

test('the bybit operator bypass is exactly the reduceOnly close', async () => {
  const calls = bybitVenue();
  const X = makeBybit({ key: 'k', secret: 's', mode: 'demo', host: 'https://api-demo.bybit.com' });
  await withEnv({ SENTINEL_MANUAL_HOLD: 'ZZZUSDT' }, async () => {
    env({ SENTINEL_OPERATOR_CLOSE: '1' });
    const res = await X.closePosition('ZZZUSDT', 'long');
    assert.equal(res?.orderId, 'stub-order');
    assert.ok(calls.some((c) => c.method === 'POST' && c.path === '/v5/order/create'
      && c.body.reduceOnly === true), 'the bypass must send a reduceOnly close');
    env({ SENTINEL_OPERATOR_CLOSE: undefined });
  });
});
