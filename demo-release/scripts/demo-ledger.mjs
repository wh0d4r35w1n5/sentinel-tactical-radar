// demo-ledger.mjs — publishes the paper book in live-ledger schema so the
// Telegram surfaces (tg-watch /eq /pos /status, tg-signals fills) show the
// demo book while the live book is unfunded. Operator order 2026-11-25.
// Writes: api/live-ledger.demo-combined.json + state/demo-fills.json journal.
import fs from 'fs';
import path from 'path';
import { makeExchange } from './exchange/index.mjs';
import { integrityNote } from './crc32.mjs';

const ROOT = '/opt/sentinel';
const API = path.join(ROOT, 'api');
const STATE = path.join(ROOT, 'state');
const JFILE = path.join(STATE, 'demo-fills.json');
const LEDGER = path.join(API, 'live-ledger.demo-combined.json');
const X = makeExchange(process.env);
const rd = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const wr = (f, o) => { const t = f + '.tmp'; const body = JSON.stringify(o); fs.writeFileSync(t, body); fs.renameSync(t, f); try { integrityNote(f, body); } catch {} };

async function tick() {
  try {
    const status = rd(path.join(STATE, 'status.json'), {});
    const demo = status.demo || {};
    // getPos() via the demo wrapper returned [] for this lane and hid the
    // published uPnL at 0; the demo.positions already carry the marks.
    const fills = await X.getFills({ limit: 100 }).catch(() => []);
    // fills journal — real-fills schema, newest first, dedupe by tradeId
    const j = rd(JFILE, { fills: [] });
    const have = new Set((j.fills || []).map(f => f.tradeId));
    const fresh = [];
    for (const f of (fills || [])) {
      const id = f.tradeId || f.id;
      if (!id || have.has(id)) continue;
      fresh.push({
        tradeId: id, orderId: f.orderId, symbol: f.symbol,
        side: String(f.side || '').toLowerCase(), price: +f.price, size: +f.size,
        notionalUsd: (+f.price || 0) * (+f.size || 0),
        // round-trip truth: the exchange posts the commission as a
        // negative string inside feeDetail[] (a list); the journal keeps
        // fees positive-absolute because pimpcity/pnl do profit - fee, so
        // the old single-field read silently journaled fee 0 (gross net).
        fee: Math.abs(+(f.fee ?? (Array.isArray(f.feeDetail)
          ? f.feeDetail.reduce((a, x) => a + (+x.totalFee || 0), 0)
          : f.feeDetail?.totalFee) ?? 0)),
        profit: +(f.profit || 0), tradeSide: String(f.tradeSide || '').toLowerCase(),
        src: 'api', ts: +(f.cTime || f.mTime || Date.now()),
      });
    }
    j.fills = [...fresh.reverse(), ...(j.fills || [])].slice(0, 2000);
    wr(JFILE, j);
    // ledger — live-ledger schema so tg-watch treats it as a normal book
    // getPos() via the demo wrapper can come back empty; the positions below
    // already carry the live marks, so sum those to keep the top-level uPnL
    // consistent with the seats the board renders.
    const upl = (demo.positions || []).reduce((a, p) => a + (+p.upl || 0), 0);
    wr(LEDGER, {
      mode: 'demo', exchange: 'bitget',
      equityUsd: demo.equityUsd != null ? +(demo.equityUsd - upl).toFixed(4) : null,
      marginFreeUsd: demo.marginFreeUsd ?? null,
      // net = cash − seed, the same realized net the dashboard/status call
      // `net`; the marked round net belongs in uplUsd, not here.
      epochNetUsd: (demo.equityUsd != null && demo.round_seed_aud != null && demo.rate)
        ? +((demo.equityUsd - upl) - demo.round_seed_aud / demo.rate).toFixed(4)
        : (demo.epochNetUsd ?? null),
      uplUsd: upl,
      positions: (demo.positions || []).map(p => ({
        symbol: p.sym || p.symbol, side: p.side, entry: p.entry,
        mark: p.mark, upl: p.upl, margin: p.margin, notional: p.notional,
        lev: p.lev, liq: p.liq ?? null,
      })),
      realFillCount: j.fills.length, cycleMs: 0, ts: Date.now(),
    });
  } catch (e) { console.log('demo-ledger', e.message); }
  setTimeout(tick, 45e3);
}
tick();
