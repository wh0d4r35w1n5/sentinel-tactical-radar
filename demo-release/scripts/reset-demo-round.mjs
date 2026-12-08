// reset-demo-round.mjs — operator reset for the Bybit demo paper book.
// Refuses unless the demo executor is stopped and the demo venues are flat.
// Backs up every touched file, clears the fills/peak/breaker state, and writes
// a clean A$100 epoch at the pinned FX rate. It never starts the executor.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { integrityNote } from './crc32.mjs';

const ROOT = '/opt/sentinel';
const STATE = path.join(ROOT, 'state');
const API = path.join(ROOT, 'api');
const LEDGER = path.join(API, 'live-ledger.demo-bybit.json');
const ROUND_LOCK = path.join(STATE, 'reset.lock');
const RATE = 1.51902;
const SEED = 65.83; // A$100.00 at the pinned rate; matches the unit env override
const NOW = Date.now();
const ISO = new Date(NOW).toISOString();
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const write = (f, v) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2));
  fs.renameSync(tmp, f);
};
const svc = (verb, unit) => execFileSync('systemctl', [verb, unit], { encoding: 'utf8' }).trim();
const svcActive = (unit) => { try { return svc('is-active', unit); } catch { return 'inactive'; } };

const active = svcActive('sentinel-demo-bybit');
if (active === 'active' || active === 'activating') {
  throw new Error('demo executor is active — stop sentinel-demo-bybit before resetting');
}
const priorLock = read(ROUND_LOCK);
if (priorLock && priorLock.active && Date.now() < (+priorLock.until || 0)) {
  throw new Error('another round reset is already in progress');
}
fs.writeFileSync(ROUND_LOCK, JSON.stringify({ active: true, until: NOW + 120000, by: 'reset-demo-round' }));
process.on('exit', () => { try { fs.unlinkSync(ROUND_LOCK); } catch {} });
const closeState = read(path.join(STATE, 'close-all.json'));
if (closeState && closeState.active && Date.now() < (+closeState.until || 0)) {
  throw new Error('Close All is still running — wait for its flat verification before resetting');
}

const listRaw = execFileSync('node', [path.join(ROOT, 'scripts', 'list-demo-positions.mjs')], {
  encoding: 'utf8', cwd: ROOT, env: { ...process.env },
}).trim().split('\n').pop();
let positions;
try { positions = JSON.parse(listRaw); } catch { throw new Error('could not parse demo position read: ' + listRaw.slice(0, 160)); }
if (!positions.ok) throw new Error('demo venue unavailable: ' + (positions.errors || []).join('; '));
if ((positions.seats || []).length) {
  throw new Error('open demo positions remain (' + positions.seats.map((s) => s.symbol).join(', ') + ') — Close All must verify flat first');
}

// A single venue read can flicker empty (the 2026-12-08 round was seeded while
// four legacy seats were still open). Require two separated reads and the
// status tape to agree before rebasing the book.
for (let i = 0; i < 10; i++) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); } catch {} }
const listRaw2 = execFileSync('node', [path.join(ROOT, 'scripts', 'list-demo-positions.mjs')], {
  encoding: 'utf8', cwd: ROOT, env: { ...process.env },
}).trim().split('\n').pop();
let positions2;
try { positions2 = JSON.parse(listRaw2); } catch { throw new Error('could not parse second demo position read: ' + listRaw2.slice(0, 160)); }
if (!positions2.ok) throw new Error('demo venue unavailable on second read: ' + (positions2.errors || []).join('; '));
if ((positions2.seats || []).length) {
  throw new Error('open demo positions on second read (' + positions2.seats.map((s) => s.symbol).join(', ') + ') - refusing to seed a new round over carried seats');
}
const statusNow = read(path.join(STATE, 'status.json'));
const statusSeats = (statusNow && statusNow.demo && Array.isArray(statusNow.demo.positions)) ? statusNow.demo.positions : [];
if (statusSeats.length) {
  throw new Error('status tape still shows open demo seats (' + statusSeats.map((s) => s.sym || s.symbol).join(', ') + ') - refusing to reset');
}

const stamp = new Date(NOW).toISOString().replace(/[-:.]/g, '');
const backup = path.join(STATE, 'reset-backup-' + stamp);
fs.mkdirSync(backup, { recursive: true });
const touched = [
  'state/auto-rearm.demo-bybit.json',
  'state/equity-peak-demo-bybit.json',
  'state/demo-equity-hist.jsonl',
  'state/demo-fills-bybit.json',
  'state/demo-round-fx.json',
  'state/instant-seats.json',
  'state/close-all.json',
  'state/close-all-result.json',
  'state/demo-seed-pending.json',
  'state/topup-throttle.demo-bybit.json',
  'state/demo-risk-brake.json',
  'api/live-ledger.demo-bybit.json',
];
for (const rel of touched) {
  const src = path.join(ROOT, rel);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(backup, path.basename(src)));
}

const units = ['sentinel-demo-armor', 'sentinel-demo-harvest', 'sentinel-demo-replant'];
const wasActive = Object.fromEntries(units.map((u) => [u, svcActive(u) === 'active']));
try {
  for (const u of units) if (wasActive[u]) svc('stop', u);
  const led = read(LEDGER) || {};
  const next = {
    ...led,
    mode: 'demo',
    exchange: 'bybit',
    equityUsd: SEED,
    equityBase: SEED,
    marginFreeUsd: SEED,
    equityNet: 0,
    epochNetUsd: 0,
    bookBust: false,
    positions: [],
    circuitBreakers: null,
    autoRearm: null,
    entriesBlocked: null,
    rejects: [],
    errors: [],
    refreshedAt: ISO,
    resetAt: NOW,
    round: 'r19',
  };
  next.actions = [...(Array.isArray(led.actions) ? led.actions.slice(-10) : []),
    `🔄 A$100 paper reset — base US$${SEED.toFixed(2)} @ ${RATE}; Close All freeze + 5x cap armed`];
  write(LEDGER, next);

  write(path.join(STATE, 'auto-rearm.demo-bybit.json'), {
    v: 1,
    triggers: {},
    probation: { active: false },
    symbols: {},
    seen: {},
    log: [[NOW, 'round-reset', 'A$100 paper epoch']],
    anchor: { peak: SEED, since: NOW },
    updatedAt: NOW,
  });
  write(path.join(STATE, 'equity-peak-demo-bybit.json'), { peak: SEED, samples: [[NOW, SEED]] });
  fs.writeFileSync(path.join(STATE, 'demo-equity-hist.jsonl'), '');
  write(path.join(STATE, 'demo-fills-bybit.json'), { fills: [] });
  write(path.join(STATE, 'instant-seats.json'), { seats: [] });
  write(path.join(STATE, 'demo-round-fx.json'), {
    seed_usd: SEED, rate: RATE, round: 'r19',
    note: 'A$100 reset — Close All freeze + 5x position cap', at: NOW,
  });
  write(path.join(STATE, 'close-all.json'), { active: false, ts: NOW, until: 0, seats: [], by: 'reset-demo-round' });
  write(path.join(STATE, 'close-all-result.json'), {
    ok: true, flat: true, requested: [], remaining: [], attempts: 0, errors: [], at: ISO,
  });
  write(path.join(STATE, 'demo-seed-pending.json'), {});
  write(path.join(STATE, 'topup-throttle.demo-bybit.json'), {});
  write(path.join(STATE, 'demo-risk-brake.json'), { active: false, by: 'reset-demo-round', at: ISO, reason: null });

  // reset rewrites audited JSON directly; refresh the manifest for every file
  // it just replaced, otherwise the executor reports a false checksum mismatch
  // on the new empty journal (seen 2026-12-08 after the recovery rehearsal).
  for (const rel of [
    'state/auto-rearm.demo-bybit.json',
    'state/equity-peak-demo-bybit.json',
    'state/demo-fills-bybit.json',
    'state/instant-seats.json',
    'state/demo-round-fx.json',
    'state/close-all.json',
    'state/close-all-result.json',
    'state/demo-seed-pending.json',
    'state/topup-throttle.demo-bybit.json',
    'state/demo-risk-brake.json',
    'api/live-ledger.demo-bybit.json',
  ]) {
    try { integrityNote(path.join(ROOT, rel)); } catch {}
  }

  // The executor rebuilds epoch P&L from fills >= SENTINEL_FILLS_SINCE_MS.
  // Clearing the local journal alone is not enough: the old boundary would
  // re-import pre-reset losses. Advance it in a dedicated, later drop-in.
  const dropinDir = '/etc/systemd/system/sentinel-demo-bybit.service.d';
  const dropin = path.join(dropinDir, 'zzzzz-round-epoch.conf');
  fs.mkdirSync(dropinDir, { recursive: true });
  if (fs.existsSync(dropin)) fs.copyFileSync(dropin, path.join(backup, 'zzzzz-round-epoch.conf'));
  fs.writeFileSync(dropin, `[Service]\nEnvironment=SENTINEL_FILLS_SINCE_MS=${NOW} SENTINEL_EQUITY_OVERRIDE_USD=${SEED}\n`);
  execFileSync('systemctl', ['daemon-reload'], { stdio: 'pipe' });

} finally {
  try { fs.unlinkSync(ROUND_LOCK); } catch {}
  for (const u of units) if (wasActive[u]) svc('start', u);
}
console.log(JSON.stringify({
  ok: true,
  seed_usd: SEED,
  rate: RATE,
  equity_aud: +(SEED * RATE).toFixed(2),
  fill_since_ms: NOW,
  backup,
  positions: [],
  executor: active,
}));
