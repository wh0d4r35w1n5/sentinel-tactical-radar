// Direct-deploy: maker-first opens on the bybit demo book.
// postOnly limit at bid (buy) for 8s, falls back to market if unfilled.
// Extreme-momentum gate: seat only names already ripping — last 5m candle
// >= MOM5_MIN% AND cumulative 15m >= MOM15_MIN%, ranked strongest-first.
// env: OPEN_SEATS="SYM,SYM" MARGIN_EACH=usd LEV=30 LIMIT_WAIT_MS=8000
//      MOM5_MIN=0.10 MOM15_MIN=0.30 MAX_NEW=0 (0=all passing)
//      SENTINEL_EXCHANGE=bybit SENTINEL_EXEC=demo BYBIT_DEMO_API_KEY/SECRET
import fs from "node:fs";
import { makeExchange } from "./exchange/index.mjs";
import { confluenceVerdict } from "./confluence-gate.mjs";
const ex = makeExchange(process.env);
try {
  for (const _fs of (process.env.OPEN_SEATS||'').split(',')) {
    const _pm = await ex.getPosMode?.(_fs.trim()).catch(()=>null);
    if (_pm) { ex.setPosMode?.(_pm); break; }
  }
} catch {}
const SYMS = (process.env.OPEN_SEATS || "").split(",").map(s => s.trim()).filter(Boolean);
const MARGIN = +(process.env.MARGIN_EACH || 65);
const LEV = +(process.env.LEV || 30);
const WAIT = +(process.env.LIMIT_WAIT_MS || 8000);
const MOM5 = +(process.env.MOM5_MIN || 0.10);
const MOM15 = +(process.env.MOM15_MIN || 0.30);
const MOM15_MAX = +(process.env.MOM15_MAX || 1.5); // blow-off cap — EUL lesson: +4%/15m entries buy the top
const MAX_NEW = +(process.env.MAX_NEW || 0);
const NO_CONFL = process.env.CONFL_OFF === '1'; // operator-directed seats only
const cm = await ex.contractMap();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Gate phase: score every candidate on momentum, keep only the rippers.
const pos0 = await ex.getPos().catch(() => []);
const scored = [];
for (const sym of SYMS) {
  if (pos0.some(p => p.symbol === sym)) { console.log("SKIP", sym, "already open"); continue; }
  try {
    const kr = await fetch(`https://api-demo.bybit.com/v5/market/kline?category=linear&symbol=${sym}&interval=5&limit=5`);
    const kl = ((await kr.json()).result || {}).list || [];
    const closes = kl.map(k => +k[4]); // newest first
    if (closes.length >= 4) {
      const r1 = (closes[0] - closes[1]) / closes[1] * 100;
      const r15 = (closes[0] - closes[3]) / closes[3] * 100;
      if (((process.env.SIDE||'buy').toLowerCase()==='sell'?-r15:r15) > MOM15_MAX) { console.log("SKIP", sym, "blow-off", r15.toFixed(2) + "%/15m >" + MOM15_MAX); continue; }
      const _sh=(process.env.SIDE||'buy').toLowerCase()==='sell';const _momOk=_sh?(r1<=-MOM5&&r15<=-MOM15):(r1>=MOM5&&r15>=MOM15);if(!_momOk){console.log("SKIP",sym,"mom-weak",r1.toFixed(2)+"%/5m",r15.toFixed(2)+"%/15m");continue;}
      if (!NO_CONFL) {
        const v = confluenceVerdict(sym, (process.env.SIDE||'buy').toLowerCase()==='sell' ? 'SHORT' : 'LONG');
        if (!v.ok) { console.log("SKIP", sym, "no-confluence", v.reason); continue; }
        console.log("CONFL", sym, v.reason);
      }
      scored.push({ sym, r15, r1 });
    } else console.log("SKIP", sym, "no-klines");
  } catch (e) { console.log("SKIP", sym, "kline-err"); }
}
scored.sort((a, b) => b.r15 - a.r15);
const picks = MAX_NEW > 0 ? scored.slice(0, MAX_NEW) : scored;
console.log("GATED", scored.map(s => `${s.sym}+${s.r15.toFixed(2)}%`).join(" "), "-> deploy", picks.length);

const SIDE = (process.env.SIDE || 'buy').toLowerCase(); // 'buy'=long open, 'sell'=short open
for (const { sym } of picks) {
  try {
    const pos = await ex.getPos();
    if (pos.some(p => p.symbol === sym)) { console.log("SKIP", sym, "already open"); continue; }
    const t = await ex.ticker(sym); const tk = t[0] || t;
    const px = +tk.lastPr;
    // passive price: long posts at bid, short posts at ask — at-market on
    // the wrong side = marketable = postOnly reject every time
    const edge = SIDE === 'sell' ? +(tk.askPr || tk.bestAsk || px) : +(tk.bidPr || tk.bestBid || px);
    const c = cm[sym] || {};
    const step = +(c.qtyStep || 0.001), pPlace = +(c.pricePlace ?? 4), minUsd = +(c.minTradeUSDT || 5);
    let qty = Math.floor((MARGIN * LEV) / px / step) * step;
    if (qty * px < minUsd) { console.log("SKIP", sym, "below minTrade", (qty * px).toFixed(2)); continue; }
    if (process.env.SENTINEL_EXEC === "demo") {
      const ledgerFile = process.env.SENTINEL_EXCHANGE === "bitget"
        ? "/opt/sentinel/api/live-ledger.demo.json" : "/opt/sentinel/api/live-ledger.demo-bybit.json";
      let capEq = 0;
      try { capEq = +(JSON.parse(fs.readFileSync(ledgerFile, "utf8")).equityUsd || 0); } catch {}
      if (!(capEq > 0)) {
        console.log("SKIP", sym, "paper equity unavailable");
        continue;
      }
      const capNotional = capEq * 5;
      if (qty * px > capNotional) {
        qty = Math.floor(capNotional / px / step) * step;
        if (qty * px < minUsd) {
          console.log("SKIP", sym, "capped size below minTrade", (qty * px).toFixed(2));
          continue;
        }
        console.log("CAP", sym, "resized to", (qty * px).toFixed(2), "vs", capNotional.toFixed(2));
      }
    }
    const qs = qty.toFixed(c.sizePlace ?? 6);
    const oid = ("dpl" + Date.now() + sym).slice(0, 36);
    let mode = "market";
    try {
      const lr = await ex.limitOrder(sym, SIDE, qs, edge.toFixed(pPlace), { postOnly: true, clientOid: oid });
      const limId = lr && (lr.orderId || (lr.result && lr.result.orderId));
      const t0 = Date.now(); let filled = false;
      while (Date.now() - t0 < WAIT) {
        await sleep(1500);
        const p2 = await ex.getPos();
        if (p2.some(p => p.symbol === sym)) { filled = true; break; }
      }
      if (filled) { mode = "limit"; }
      else if (limId) { try { await ex.cancelOrder(sym, limId); await sleep(800); } catch {} }
    } catch (e) { /* postOnly rejected or limit unsupported → market */ }
    if (mode === "market" && process.env.MAKER_ONLY === "1") {
      console.log("SKIP", sym, "unfilled maker — no red birth");
      continue;
    }
    if (mode === "market") {
      await ex.marketOrder(sym, SIDE, qs, "open", { clientOid: oid + "m" });
    }
    console.log("OPEN", sym, SIDE, qs, "@", edge, "~$" + (qty * px).toFixed(0), mode);
  } catch (e) { console.log("FAIL", sym, e.message.slice(0, 100)); }
}
