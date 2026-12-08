// One-time honest backfill for the historical demo book.
//
// Only exact joins from durable sources are written to the append-only journal:
//   - api/manual-journal.jsonl : operator Instant Enter, same symbol/side and
//     entry-admission within 30 minutes (the same join the profit loop uses)
//   - api/signal-archive.json   : same asset/direction signal no older than 2h
//     before the fill (the same narrow fallback the loop uses)
//
// Everything else is listed as unknown. No strategy is invented, and no row is
// backfilled from a source that was written after the trade (trade-reasons has
// zero demo rows; fills carry no strategy).
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.env.SENTINEL_ROOT || '/opt/sentinel';
const JOURNAL = process.env.SENTINEL_DEMO_ENTRY_JOURNAL || path.join(ROOT, 'state', 'demo-entry-journal.jsonl');
// The journal module resolves its path at import time. Point it at the live
// state file before importing, even when this script runs from a release
// worktree whose own state/ directory is separate.
process.env.SENTINEL_DEMO_ENTRY_JOURNAL = JOURNAL;
const { verifyJournal, backfillDemoEntry } = await import('./demo-entry-journal.mjs');
const SUMMARY = process.env.SENTINEL_DEMO_ENTRY_BACKFILL || path.join(ROOT, 'state', 'demo-entry-journal-backfill.json');

function readJson(rel, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')); } catch { return fallback; }
}
function readLines(rel) {
  try {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8').split(/\r?\n/).filter(Boolean).map((x) => JSON.parse(x));
  } catch { return []; }
}
const iso = (ms) => new Date(ms).toISOString();
const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
const atomicWrite = (file, text) => {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
};

const tradesRaw = readJson('api/trades-taken.json', { trades: [] });
const trades = (tradesRaw.trades || [])
  .filter((t) => t.lane === 'demo' && t.venue === 'bybit' && num(t.exitTs) > 0)
  .map((t) => ({
    ...t,
    entryTs: num(t.entryTs), exitTs: num(t.exitTs), net: num(t.net), fees: num(t.fees),
    notional: num(t.notional), qty: num(t.qty), dir: String(t.dir || '').toUpperCase(),
    entryPx: num(t.entryPx),
  }))
  .sort((a, b) => a.entryTs - b.entryTs);
const instants = readLines('api/manual-journal.jsonl')
  .filter((e) => e && e.source === 'instant' && num(e.ts) > 0)
  .sort((a, b) => num(a.ts) - num(b.ts));
const runs = (readJson('api/signal-archive.json', { runs: [] }).runs || [])
  .slice().sort((a, b) => num(a.ts) - num(b.ts));

const before = verifyJournal();
if (!before.ok) {
  console.error(`demo-entry-journal: chain is invalid, refusing backfill: ${before.errors.join('; ')}`);
  process.exit(1);
}
const existing = new Set();
for (const r of before.records || []) {
  if (r.event === 'admit' || r.event === 'backfill') {
    if (r.originalEntryTs) existing.add(`${r.symbol}|${num(r.originalEntryTs)}|${r.provenance || r.source || ''}`);
    else if (r.symbol) existing.add(`${r.symbol}|${num(r.ts)}|${r.provenance || r.source || ''}`);
  }
}

const usedInstants = new Set();
const usedSignals = new Set();
const rows = [];
const unknown = [];
for (const t of trades) {
  const key = `${t.symbol}|${t.entryTs}`;
  if (existing.has(`${key}|manual-journal`) || existing.has(`${key}|signal-archive`)) continue;
  let hit = null;
  let provenance = null;
  let sourceKey = null;
  let bestD = Infinity;
  for (const e of instants) {
    if (usedInstants.has(e)) continue;
    if (e.symbol !== t.symbol) continue;
    if (String(e.side || '').toUpperCase() !== t.dir) continue;
    const d = Math.abs(num(e.ts) - t.entryTs);
    if (d <= 30 * 60e3 && d < bestD) {
      bestD = d; hit = { ...e, d }; provenance = 'manual-journal'; sourceKey = e;
    }
  }
  if (hit) usedInstants.add(sourceKey);
  if (!hit) {
    const asset = t.symbol.replace(/USDT$/, '');
    bestD = Infinity;
    for (const run of runs) {
      const d = t.entryTs - num(run.ts);
      if (d < 0 || d > 2 * 3600e3) continue;
      for (const s of (run.signals || [])) {
        if (s.asset !== asset) continue;
        if (String(s.direction || '').toUpperCase() !== t.dir) continue;
        if (d < bestD) {
          bestD = d; hit = { ...s, ts: num(run.ts), d }; provenance = 'signal-archive'; sourceKey = `${run.ts}|${s.asset}|${s.direction}`;
        }
      }
    }
    if (hit) usedSignals.add(sourceKey);
  }
  if (!hit) {
    unknown.push({
      symbol: t.symbol, side: t.dir, entryTs: t.entryTs, entryAt: iso(t.entryTs),
      exitTs: t.exitTs, net: t.net, reason: 'no exact durable source (manual <=30m or signal <=2h); not guessed',
    });
    continue;
  }
  const isInstant = provenance === 'manual-journal';
  const admittedAtMs = isInstant ? num(hit.ts) : num(hit.ts || t.entryTs);
  const entryPrice = isInstant ? num(hit.entry, t.entryPx) : num(hit.entry, t.entryPx);
  const stopPct = isInstant ? null : num(hit.stopPct, null);
  const targetPct = isInstant ? null : num(hit.targetPct, null);
  const stopPrice = isInstant
    ? num(hit.stop, null)
    : (stopPct != null ? entryPrice * (1 - (t.dir === 'LONG' ? 1 : -1) * stopPct / 100) : null);
  const targetPrice = isInstant
    ? num(hit.tp, null)
    : (targetPct != null ? entryPrice * (1 + (t.dir === 'LONG' ? 1 : -1) * targetPct / 100) : null);
  const rec = backfillDemoEntry({
    lane: 'demo-bybit',
    symbol: t.symbol,
    side: t.dir,
    strategy: isInstant ? 'Instant Enter' : (hit.strategy || hit.family || null),
    signalFamily: isInstant ? 'Instant Enter' : (hit.family || hit.strategy || null),
    setupType: isInstant ? 'instant' : (hit.setupType || 'signal'),
    setupId: isInstant ? null : (hit.setupId || null),
    clientOid: isInstant ? (hit.clientOid || null) : null,
    brokerOrderId: isInstant ? (hit.orderId || null) : null,
    entryPrice,
    stopPrice,
    targetPrice,
    size: t.qty,
    notionalUsd: t.notional,
    leverage: isInstant ? num(hit.leverage, null) : null,
    riskUsd: isInstant ? num(hit.riskUsd, null) : null,
    provenance,
    confidence: 'exact-source',
    recoveredFrom: isInstant ? 'api/manual-journal.jsonl' : 'api/signal-archive.json',
    originalEntryTs: t.entryTs,
    admittedAt: iso(admittedAtMs),
  });
  rows.push({
    entryId: rec.entryId, symbol: t.symbol, side: t.dir, entryTs: t.entryTs,
    strategy: isInstant ? 'Instant Enter' : (hit.strategy || hit.family || null),
    provenance, admittedAt: iso(admittedAtMs), net: t.net,
    sourceAgeMin: +(bestD / 60000).toFixed(1),
  });
}

const after = verifyJournal();
const bySource = {};
for (const r of rows) bySource[r.provenance] = (bySource[r.provenance] || 0) + 1;
const summary = {
  generatedAt: new Date().toISOString(),
  journal: JOURNAL,
  closedDemoEpisodes: trades.length,
  before: {
    journalAdmissions: before.admissions,
    journalBackfills: before.backfills,
    journalEntries: before.entries,
  },
  after: {
    journalAdmissions: after.admissions,
    journalBackfills: after.backfills,
    journalEntries: after.entries,
    integrityOk: after.ok,
    lastHash: after.lastHash,
  },
  recovered: rows.length,
  unknown: unknown.length,
  bySource,
  rows,
  unknownRows: unknown,
  rule: 'manual journal same symbol/side <=30m; signal archive same asset/direction <=2h; everything else unknown',
  note: 'Historical records are exact-source joins. Future entries are journaled at demo order admission before the broker call.',
};
atomicWrite(SUMMARY, JSON.stringify(summary, null, 2));
console.log(JSON.stringify({
  ok: after.ok, closed: trades.length, recovered: rows.length, unknown: unknown.length,
  bySource, beforeEntries: before.entries, afterEntries: after.entries,
  integrity: after.ok, lastHash: after.lastHash, summary: SUMMARY,
}));
if (!after.ok) process.exit(1);
