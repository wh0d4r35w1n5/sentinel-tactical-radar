// SENTINEL demo entry journal — append-only, checksum-chained.
//
// This is the durable admission record for demo orders. It is written BEFORE
// the order is sent, so a fill can always be tied back to the strategy, signal
// family, setup, side, intended levels and size that admitted it. It is
// deliberately demo-only: the live executor never imports or calls this file.
//
// Storage:
//   state/demo-entry-journal.jsonl            append-only event log
//   state/demo-entry-journal.jsonl.integrity.json  last sequence/hash sidecar
//
// Every record carries seq, prevHash and hash:
//   hash = sha256(prevHash + "\n" + stableStringify(recordWithoutHash))
// A reader can re-walk the whole chain with verifyJournal(); a single edited,
// reordered or removed record breaks the chain at that point.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const JOURNAL_PATH =
  process.env.SENTINEL_DEMO_ENTRY_JOURNAL ||
  path.join(process.env.SENTINEL_ROOT || '/opt/sentinel', 'state', 'demo-entry-journal.jsonl');
export const JOURNAL_INTEGRITY_PATH = `${JOURNAL_PATH}.integrity.json`;
export const GENESIS_HASH = '0'.repeat(64);
const TAIL_BYTES = 256 * 1024;
const MAX_RECORD_BYTES = 32 * 1024;

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function hashRecord(prevHash, body) {
  return sha256(`${prevHash}\n${stableStringify(body)}`);
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function textOrNull(v) {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s : null;
}

function lineCount(text) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  return { lines, trailingNewline: text.endsWith('\n') };
}

function readAllText() {
  try {
    return fs.readFileSync(JOURNAL_PATH, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

function readTailState() {
  let st;
  try {
    st = fs.statSync(JOURNAL_PATH);
  } catch (e) {
    if (e && e.code === 'ENOENT') return { seq: 0, hash: GENESIS_HASH };
    throw e;
  }
  const len = Math.min(st.size, TAIL_BYTES);
  if (!len) return { seq: 0, hash: GENESIS_HASH };
  const fd = fs.openSync(JOURNAL_PATH, 'r');
  try {
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/).filter(Boolean);
    // If we started mid-line, the first fragment is not a JSON record.
    if (st.size > len && lines.length) lines.shift();
    const last = lines.length ? JSON.parse(lines[lines.length - 1]) : null;
    if (!last || !Number.isInteger(last.seq) || typeof last.hash !== 'string') {
      throw new Error('demo-entry-journal: journal tail is not a valid record');
    }
    return { seq: last.seq, hash: last.hash };
  } finally {
    fs.closeSync(fd);
  }
}

function atomicWrite(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function writeIntegrity(state) {
  atomicWrite(
    JOURNAL_INTEGRITY_PATH,
    JSON.stringify(
      {
        v: 1,
        path: JOURNAL_PATH,
        entries: state.entries,
        admissions: state.admissions,
        links: state.links,
        lastSeq: state.lastSeq,
        lastHash: state.lastHash,
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
}

/**
 * Walk and verify the complete hash chain. Returns records (without hash) so
 * readers can join fills to admissions without trusting a stale index.
 */
export function verifyJournal() {
  const text = readAllText();
  const out = {
    ok: true,
    exists: text != null,
    path: JOURNAL_PATH,
    entries: 0,
    admissions: 0,
    backfills: 0,
    links: 0,
    firstAt: null,
    lastAt: null,
    lastSeq: 0,
    lastHash: GENESIS_HASH,
    errors: [],
    records: [],
  };
  if (text == null) return out;
  const { lines, trailingNewline } = lineCount(text);
  if (!trailingNewline && lines.length) {
    out.ok = false;
    out.errors.push('journal does not end with a newline (possible torn append)');
  }
  let prev = GENESIS_HASH;
  let expectedSeq = 1;
  for (let i = 0; i < lines.length; i += 1) {
    let rec;
    try {
      rec = JSON.parse(lines[i]);
    } catch (e) {
      out.ok = false;
      out.errors.push(`line ${i + 1}: invalid JSON`);
      break;
    }
    if (!rec || typeof rec !== 'object' || typeof rec.hash !== 'string') {
      out.ok = false;
      out.errors.push(`line ${i + 1}: missing hash`);
      break;
    }
    const body = { ...rec };
    delete body.hash;
    if (body.prevHash !== prev) {
      out.ok = false;
      out.errors.push(`line ${i + 1}: prevHash mismatch`);
      break;
    }
    if (body.seq !== expectedSeq) {
      out.ok = false;
      out.errors.push(`line ${i + 1}: seq ${body.seq} != ${expectedSeq}`);
      break;
    }
    const expectedHash = hashRecord(prev, body);
    if (rec.hash !== expectedHash) {
      out.ok = false;
      out.errors.push(`line ${i + 1}: hash mismatch`);
      break;
    }
    out.records.push(body);
    out.entries += 1;
    if (body.event === 'admit') out.admissions += 1;
    else if (body.event === 'backfill') out.backfills += 1;
    else if (body.event === 'link') out.links += 1;
    if (!out.firstAt && body.at) out.firstAt = body.at;
    if (body.at) out.lastAt = body.at;
    out.lastSeq = body.seq;
    out.lastHash = rec.hash;
    prev = rec.hash;
    expectedSeq += 1;
  }
  if (out.ok && text.length && !out.errors.length) writeIntegrity(out);
  return out;
}

/**
 * Append one chained event. Callers must be demo-only. A malformed chain is a
 * hard failure: we do not append to, or silently repair, a broken journal.
 */
export function appendJournalEvent(event, fields = {}) {
  const prev = readTailState();
  const body = {
    v: 1,
    seq: prev.seq + 1,
    prevHash: prev.hash,
    ts: Date.now(),
    at: new Date().toISOString(),
    event,
    ...fields,
  };
  const rec = { ...body, hash: hashRecord(prev.hash, body) };
  const line = `${JSON.stringify(rec)}\n`;
  if (Buffer.byteLength(line, 'utf8') > MAX_RECORD_BYTES) {
    throw new Error('demo-entry-journal: record exceeds size limit');
  }
  const existed = prev.seq > 0;
  const fd = fs.openSync(JOURNAL_PATH, 'a', 0o600);
  try {
    fs.writeSync(fd, line, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (!existed) {
    try {
      const dirFd = fs.openSync(path.dirname(JOURNAL_PATH), 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch { /* directory fsync is best-effort on some filesystems */ }
  }
  const verified = verifyJournal();
  if (!verified.ok) {
    throw new Error(`demo-entry-journal: post-append integrity failed: ${verified.errors.join('; ')}`);
  }
  return { ...body, hash: rec.hash, entryId: fields.entryId || null };
}

/**
 * Write an admission BEFORE the broker call. Returns the entryId the executor
 * can later use to append the broker order link and fill link.
 */
export function admitDemoEntry(input = {}) {
  if (String(input.lane || '') !== 'demo-bybit') {
    throw new Error('demo-entry-journal: refusing non-demo-bybit admission');
  }
  const symbol = textOrNull(input.symbol);
  const side = textOrNull(input.side);
  const clientOid = textOrNull(input.clientOid);
  if (!symbol || !side || !clientOid) {
    throw new Error('demo-entry-journal: symbol, side and clientOid are required');
  }
  const entryId = crypto.randomUUID();
  const entryPrice = numOrNull(input.entryPrice);
  const stopPrice = numOrNull(input.stopPrice);
  const targetPrice = numOrNull(input.targetPrice);
  const size = numOrNull(input.size);
  const notionalUsd = numOrNull(input.notionalUsd);
  const rec = appendJournalEvent('admit', {
    entryId,
    lane: 'demo-bybit',
    source: textOrNull(input.source) || 'bitget-exec.demo-admission',
    symbol,
    side: side.toUpperCase(),
    strategy: textOrNull(input.strategy),
    signalFamily: textOrNull(input.signalFamily),
    setupType: textOrNull(input.setupType),
    setupId: textOrNull(input.setupId),
    orderKind: textOrNull(input.orderKind),
    clientOid,
    entryPrice,
    stopPrice,
    targetPrice,
    size,
    notionalUsd,
    leverage: numOrNull(input.leverage),
    riskUsd: numOrNull(input.riskUsd),
    planTs: numOrNull(input.planTs),
    score: numOrNull(input.score),
    cell: textOrNull(input.cell),
    refEntry: numOrNull(input.refEntry),
  });
  return { entryId, seq: rec.seq, hash: rec.hash };
}

/** Append the broker order id / fill details produced by the admission. */
export function linkDemoEntry(entryId, input = {}) {
  const id = textOrNull(entryId);
  if (!id) throw new Error('demo-entry-journal: entryId is required for link');
  return appendJournalEvent('link', {
    entryId: id,
    orderKind: textOrNull(input.orderKind),
    clientOid: textOrNull(input.clientOid),
    brokerOrderId: textOrNull(input.brokerOrderId),
    status: textOrNull(input.status),
    filledPrice: numOrNull(input.filledPrice),
    filledSize: numOrNull(input.filledSize),
  });
}

/**
 * Append a historical recovery record. Only exact joins from a durable source
 * are accepted; callers must put the source in provenance and never invent a
 * strategy. This is the same schema as an admission plus historical markers.
 */
export function backfillDemoEntry(input = {}) {
  if (String(input.lane || '') !== 'demo-bybit') {
    throw new Error('demo-entry-journal: refusing non-demo-bybit backfill');
  }
  const symbol = textOrNull(input.symbol);
  const side = textOrNull(input.side);
  if (!symbol || !side) throw new Error('demo-entry-journal: symbol and side required');
  const entryId = textOrNull(input.entryId) || `backfill-${crypto.createHash('sha256').update(`${symbol}|${input.originalEntryTs}|${input.provenance}`).digest('hex').slice(0, 20)}`;
  const rec = appendJournalEvent('backfill', {
    entryId,
    lane: 'demo-bybit',
    source: 'historical-backfill',
    historical: true,
    provenance: textOrNull(input.provenance),
    confidence: textOrNull(input.confidence) || 'exact-source',
    recoveredFrom: textOrNull(input.recoveredFrom),
    originalEntryTs: numOrNull(input.originalEntryTs),
    admittedAt: textOrNull(input.admittedAt),
    symbol,
    side: side.toUpperCase(),
    strategy: textOrNull(input.strategy),
    signalFamily: textOrNull(input.signalFamily),
    setupType: textOrNull(input.setupType),
    setupId: textOrNull(input.setupId),
    clientOid: textOrNull(input.clientOid),
    brokerOrderId: textOrNull(input.brokerOrderId),
    entryPrice: numOrNull(input.entryPrice),
    stopPrice: numOrNull(input.stopPrice),
    targetPrice: numOrNull(input.targetPrice),
    size: numOrNull(input.size),
    notionalUsd: numOrNull(input.notionalUsd),
    leverage: numOrNull(input.leverage),
    riskUsd: numOrNull(input.riskUsd),
  });
  return { entryId, seq: rec.seq, hash: rec.hash };
}
