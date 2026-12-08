// exchange/bybit.mjs — Bybit V5 adapter.
// Returns Bitget-shaped rows everywhere so bitget-exec.mjs call sites and
// downstream journal/stats code don't care which exchange is underneath.
//
// Semantic mapping (Bitget → Bybit V5 linear):
//   pos_loss / pos_profit   → /v5/position/trading-stop  (tpslMode=Full)
//   profit_plan / loss_plan → /v5/order/create conditional (reduceOnly, MarkPrice trigger)
//   moving_plan (trailing)  → /v5/position/trading-stop trailingStop+activePrice
//   close-positions         → reduceOnly market order
//   vault sweep             → /v5/asset/transfer/inter-transfer UNIFIED→FUND
//   fills                   → /v5/execution/list
import crypto from 'node:crypto';
import fs from 'node:fs';

const dec = (s) => {
  // decimals implied by a step string ('0.001' → 3). Scientific-notation safe.
  const t = String(s ?? '0');
  if (!t.includes('e') && !t.includes('E')) {
    const i = t.indexOf('.');
    return i < 0 ? 0 : t.length - i - 1;
  }
  const [m, e] = t.toLowerCase().split('e');
  const i = m.indexOf('.');
  return Math.max(0, (i < 0 ? 0 : m.length - i - 1) - +e);
};

import { handsOff, declaredManual, stateTruth, BYBIT_MUTATING } from '../hands-off.mjs';
const MUTATING = BYBIT_MUTATING;

// HANDS-OFF (2026-12-04): the bybit adapter was the one transport with NO
// gate — the day bybit ran live, a machine lane here would have closed or
// re-armed a manual/boosted seat freely. Every money write on this transport
// now asks the same classifier; the only bypass is the operator's own click
// (closer process + a reduceOnly close), which can never open a position.

export function makeBybit({ key, secret, mode, recvWindow = '5000', host } = {}) {
  const HOST = host || (mode === 'demo' ? 'https://api-demo.bybit.com' : 'https://api.bybit.com');
  const CAT = 'linear'; // USDT perps — mirrors Bitget USDT-FUTURES scope
  const ACCT = process.env.BYBIT_ACCOUNT_TYPE || 'UNIFIED';
  const POS_IDX = +(process.env.BYBIT_POSITION_IDX ?? 0); // 0 = one-way (default)

  function sign(ts, payload) {
    return crypto
      .createHmac('sha256', secret)
      .update(ts + key + recvWindow + payload)
      .digest('hex');
  }

  async function assertHandsOff(reqPath, body = {}) {
    const symbol = String(body.symbol || '').toUpperCase();
    // a money write with no seat attached (a transfer, a cancel-all) sweeps
    // or starves the WHOLE book, so every open seat on it must be machine-
    // proven: one manual/boosted seat anywhere refuses the write.
    if (!symbol) {
      const b = await api('GET', '/v5/position/list', { qs: `category=${CAT}` }).catch(() => null);
      if (!b || !Array.isArray(b.list))
        throw new Error(`hands-off: position truth unavailable — refusing ${reqPath}`);
      const declared = declaredManual();
      const t = stateTruth();
      for (const p of b.list.filter((x) => +x.size > 0)) {
        const seat = { ...p, holdSide: /buy/i.test(p.side) ? 'long' : 'short', total: p.size, cTime: +p.createdTime || 0 };
        const why = handsOff(seat, { declared, seats: t.seats, ledger: t.ledger, fills: null });
        if (why) throw new Error(`hands-off: ${reqPath} — ${seat.symbol} ${seat.holdSide} — ${why} seat — refusing an account-wide money write`);
      }
      return;
    }
    const r = await api('GET', '/v5/position/list', { qs: `category=${CAT}&symbol=${symbol}` }).catch(() => null);
    // a truth error is NOT "uncovered": placing on an unknown state stacks a
    // duplicate or (worse) closes a manual seat — fail closed instead
    if (!r || !Array.isArray(r.list))
      throw new Error(`hands-off: position truth unavailable — refusing ${reqPath} ${symbol}`);
    const open = r.list.filter((p) => +p.size > 0);
    if (!open.length) return; // nothing open on this symbol: a fresh machine entry
    const declared = declaredManual();
    const t = stateTruth();
    for (const p of open) {
      const seat = {
        ...p, symbol,
        holdSide: /buy/i.test(p.side) ? 'long' : 'short',
        // normalize the bybit row into the classifier's seat shape: the gate
        // reads `total` for the size and `cTime` for the ownership pin
        total: p.size,
        cTime: +p.createdTime || 0,
      };
      // bybit fills carry no api/open-source field we can trust, so no fill
      // proof is passed: a bybit seat stays covered only when its machine
      // ownership is proven by the seat pin or the engine ledger — otherwise
      // it is the operator's and is never touched.
      const why = handsOff(seat, { declared, seats: t.seats, ledger: t.ledger, fills: null });
      if (why) throw new Error(`hands-off: ${symbol} ${seat.holdSide} — ${why} seat (cTime ${p.createdTime}) — never touched`);
    }
  }
  async function api(method, reqPath, { qs = '', body = null } = {}) {
    // the operator's own hand: ✕ closes a seat, SELL reduces it, BUY adds
    // to it. The flag exists only inside the operator scripts — no unit,
    // env or lane carries it, so a machine lane can never set it.
    // attribution — every reduce-only order is a close or a trim, and a
    // silent one costs a whole hunt: RIVERUSDT 2026-12-07 10:02:34 was a
    // Market Sell 73 (reduceOnly, no orderLinkId) that no unit logged and no
    // armour path claimed. Name the caller in the owning unit's journal so the
    // next anonymous close is impossible to miss.
    if (reqPath === '/v5/order/create' && body && body.reduceOnly === true
        && /^market$/i.test(String(body.orderType || ''))) {
      try {
        const caller = String(new Error().stack || '').split('\n')[2] || '';
        console.error('[bybit-reduce] ' + new Date().toISOString() + ' ' + body.symbol +
          ' qty=' + body.qty + ' actor=' + (process.argv[1] || '?') + ' pid=' + process.pid +
          ' caller=' + caller.trim().replace(/^at /, ''));
      } catch { /* logging must never break the money path */ }
    }
    const operatorHand = process.env.SENTINEL_OPERATOR_CLOSE === '1'
      && reqPath === '/v5/order/create'
      && body && (body.reduceOnly === true || body.__operatorHand === true);
    if (method === 'POST' && MUTATING.includes(reqPath) && !operatorHand)
      await assertHandsOff(reqPath, body || {});
    // the marker is ours — the venue never sees it, and it is never signed
    if (body && body.__operatorHand) delete body.__operatorHand;
    const bodyStr = body ? JSON.stringify(body) : '';
    const payload = method === 'GET' ? qs : bodyStr;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const ts = String(Date.now());
        const res = await fetch(HOST + reqPath + (qs ? '?' + qs : ''), {
          method,
          headers: {
            'X-BAPI-API-KEY': key,
            'X-BAPI-SIGN': sign(ts, payload),
            'X-BAPI-SIGN-TYPE': '2',
            'X-BAPI-TIMESTAMP': ts,
            'X-BAPI-RECV-WINDOW': recvWindow,
            'Content-Type': 'application/json',
          },
          body: bodyStr || undefined,
          signal: AbortSignal.timeout(+(process.env.SENTINEL_API_TIMEOUT_MS || 15000)),
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok || (j.retCode && j.retCode !== 0)) {
          // 110123/110125/110126 = a one-time Bybit agreement this contract
          // needs and the account has not accepted. Say which agreement and
          // where it is accepted, instead of echoing a bare refusal: the demo
          // host 404s /v5/user/agreement, so no key here can sign it.
          const agreement = {
            110123: 'needs the Bybit Trading Terms accepted once',
            110124: 'trading is in an active cooling-off period',
            110125: 'needs the Bybit Trading Terms accepted once for this contract',
            110126: 'needs the one-time Bybit TradFi risk disclosure (stock/ETF/commodity perps share the metals agreement)',
          }[j.retCode];
          const hint = agreement
            ? ` \u2014 ${agreement}: accept it once on the Bybit account (Trade \u2192 Futures \u2192 this contract) or sign it with node scripts/bybit-agreement.mjs using a mainnet key; the demo API host does not expose /v5/user/agreement, so a demo key cannot sign it`
            : '';
          throw new Error(`${reqPath} ${method} -> ${j.retCode ?? res.status} ${j.retMsg || ''}${hint}`);
        }
        return j.result;
      } catch (e) {
        if (attempt === 1 || e.message.includes('->') || method !== 'GET') throw e;
        await new Promise((r) => setTimeout(r, 700));
      }
    }
  }

  // ---------- market data ----------
  const ticker = async (symbol) => {
    const r = await api('GET', '/v5/market/tickers', {
      qs: `category=${CAT}&symbol=${symbol}`,
    });
    const t = (r?.list || [])[0] || {};
    // Bitget row shape: lastPr/markPr/indexPr/bidPr/askPr used by exec —
    // returned as a single-element ARRAY because Bitget's ticker endpoint
    // returns a list and call sites do `Array.isArray(q) ? q[0] : q`
    return [{
      lastPr: t.lastPrice,
      markPr: t.markPrice,
      indexPr: t.indexPrice,
      bidPr: t.bid1Price,
      askPr: t.ask1Price,
      fundingRate: t.fundingRate,
      nextFundingTime: t.nextFundingTime,
    }];
  };

  const contractMap = async () => {
    const out = {};
    let cursor = '';
    for (;;) {
      const r = await api('GET', '/v5/market/instruments-info', {
        qs: `category=${CAT}&limit=1000${cursor ? `&cursor=${cursor}` : ''}`,
      });
      for (const c of r?.list || []) {
        if (c.status !== 'Trading') continue;
        const lot = c.lotSizeFilter || {};
        const pf = c.priceFilter || {};
        const lev = c.leverageFilter || {};
        const sz = dec(lot.qtyStep ?? '0.001');
        const tick = +pf.tickSize;
        out[c.symbol] = {
          sizePlace: sz,
          pricePlace: dec(pf.tickSize ?? '0.01'),
          priceEndStep: '1',
          minTradeNum: lot.minOrderQty ?? '0',
          minTradeUSDT: lot.minNotionalValue ?? '0',
          maxLev: +lev.maxLeverage || 25,
          tickSize: tick,
          qtyStep: +lot.qtyStep,
          // 'stock' | 'ETF' | 'commodity' on the tokenised-tradfi book, '' on
          // crypto — exactly the contracts the master agreement (110126)
          // gates, and the marker seat-enter routes to the Bitget demo book.
          symbolType: c.symbolType || '',
        };
      }
      cursor = r?.nextPageCursor;
      if (!cursor) break;
    }
    return out;
  };

  // ---------- account / positions ----------
  const getAccount = async () => {
    const r = await api('GET', '/v5/account/wallet-balance', {
      qs: `accountType=${ACCT}`,
    });
    const a = (r?.list || [])[0] || {};
    const equity = +(a.totalEquity ?? 0);
    const avail = +(a.totalAvailableBalance || a.totalWalletBalance || 0);
    return { equity, available: avail, isoMax: avail, crossMax: avail };
  };

  // Normalize a Bybit position row → Bitget all-position row shape.
  const normPos = (p) => ({
    symbol: p.symbol,
    holdSide: p.side === 'Buy' ? 'long' : 'short',
    side: p.side === 'Buy' ? 'long' : 'short',
    total: p.size,
    available: p.size,
    openPriceAvg: p.avgPrice,
    unrealizedPL: p.unrealisedPnl,
    leverage: p.leverage,
    // tradeMode is the ONLY exchange truth for margin mode — positionIM is
    // > 0 on cross positions too, so the old `positionIM > 0 ||` check
    // reported every cross position as isolated (the demo book really does
    // run cross — verified raw: tradeMode 0 on all positions).
    marginMode: +p.tradeMode === 1 ? 'isolated' : 'crossed',
    marginSize: p.positionIM, // posted initial margin — liq-guard's MAXLOSS circuit keys off this
    liquidationPrice: p.liqPrice,
    markPrice: p.markPrice,
    cTime: p.createdTime,
    utime: p.updatedTime,
    positionIdx: p.positionIdx,
    takeProfit: p.takeProfit,
    stopLoss: p.stopLoss,
    trailingStop: p.trailingStop,
    tpslMode: p.tpslMode,
  });

  const getPos = async () => {
    const r = await api('GET', '/v5/position/list', {
      qs: `category=${CAT}&settleCoin=USDT&limit=200`,
    });
    return (r?.list || [])
      .filter((p) => +p.size > 0)
      .map(normPos);
  };

  const getPosMode = async () => {
    // Bybit hedge mode shows positions at positionIdx 1/2. Default = oneway.
    const r = await api('GET', '/v5/position/list', {
      qs: `category=${CAT}&settleCoin=USDT&limit=200`,
    });
    return (r?.list || []).some((p) => +p.positionIdx > 0) ? 'hedge' : 'oneway';
  };

  // ---------- margin / leverage ----------
  // Bybit's switch-isolated REQUIRES leverage in the same call (no bare
  // mode-set like Bitget). So setIsolated only marks intent; the actual
  // switch happens in setLeverage where leverage is known.
  const isoPending = new Set();
  const setIsolated = (symbol) => { isoPending.add(symbol); return Promise.resolve(); };
  const setLeverage = async (symbol, leverage) => {
    const lev = String(leverage);
    if (isoPending.has(symbol)) {
      isoPending.delete(symbol);
      try {
        return await api('POST', '/v5/position/switch-isolated', {
          body: { category: CAT, symbol, tradeMode: 1, buyLeverage: lev, sellLeverage: lev },
        });
      } catch (e) {
        // 110026/110043 = already isolated at this lev — fall through to set-leverage;
        // 10032 = demo sandbox doesn't support isolated margin — positions run
        // cross there; protection paths don't depend on margin mode.
        if (!/110026|110043|10032/.test(e.message)) throw e;
      }
    }
    return api('POST', '/v5/position/set-leverage', {
      body: { category: CAT, symbol, buyLeverage: lev, sellLeverage: lev },
    }).catch((e) => {
      if (!/110043/.test(e.message)) throw e; // 'leverage not modified' — benign
    });
  };

  // Callers use Bitget-style lowercase order sides; accept common title-case
  // inputs too, but reject unknown values rather than accidentally routing a
  // typo as a SELL (which could open the opposite position).
  const normalizeOrderSide = (side) => {
    const s = String(side || '').toLowerCase();
    if (s === 'buy' || s === 'open_long') return 'Buy';
    if (s === 'sell' || s === 'open_short') return 'Sell';
    throw new Error(`unsupported order side: ${side}`);
  };

  // ---------- orders ----------
  // Demo Close All is a hard entry freeze: every open-side order from any
  // process on this book must wait until the flatten verifier is done.
  const closeAllFrozen = () => {
    if (mode !== "demo") return null;
    try {
      const c = JSON.parse(fs.readFileSync("/opt/sentinel/state/close-all.json", "utf8"));
      if (c && c.active && Date.now() < (+c.until || 0)) return c;
    } catch {}
    try {
      const r = JSON.parse(fs.readFileSync("/opt/sentinel/state/reset.lock", "utf8"));
      if (r && r.active && Date.now() < (+r.until || 0)) return r;
    } catch {}
    return null;
  };
  // One choke point for every demo open path (executor, manual seat, armor,
  // open-seats, seed/replant): 5x the paper round equity, per position.
  const demoEntryGuard = async (symbol, size, price = 0) => {
    if (mode !== "demo") return;
    const frozen = closeAllFrozen();
    if (frozen) throw new Error("CLOSE ALL/ROUND RESET freeze — entries paused while flattening");
    let cap = 0;
    try {
      const led = JSON.parse(fs.readFileSync("/opt/sentinel/api/live-ledger.demo-bybit.json", "utf8"));
      if (led.bookBust) throw new Error("paper book is bust");
      cap = +(led.equityUsd || 0) * 5;
    } catch (e) {
      if (/paper book is bust/.test(String(e && e.message))) throw e;
    }
    if (!(cap > 0)) throw new Error("position cap: paper equity unavailable");
    let px = +price || 0;
    if (!(px > 0)) {
      try {
        const q = await ticker(symbol);
        const t = Array.isArray(q) ? q[0] : q;
        px = +(t?.lastPr || t?.markPr || 0);
      } catch {}
    }
    if (!(px > 0)) throw new Error(`position cap: no price for ${symbol}`);
    const rows = await getPos();
    const have = (rows || []).filter((p) => p.symbol === symbol)
      .reduce((sum, p) => sum + Math.abs(+(p.total || 0) * +(p.openPriceAvg || p.entry || 0)), 0);
    let pending = 0;
    try {
      const ps = await pendingOrders(symbol);
      pending = (ps || []).filter((o) => !(o.reduceOnly === true || o.reduceOnly === 'true'))
        .reduce((sum, o) => sum + Math.abs(+(o.leavesQty || o.size || 0) * +(o.price || px)), 0);
    } catch {
      throw new Error(`position cap: pending orders unavailable for ${symbol}`);
    }
    const add = Math.abs(+size || 0) * px;
    const total = have + pending + add;
    if (total > cap + 1e-6)
      throw new Error(`position cap 5x: ${symbol} $${total.toFixed(2)} > $${cap.toFixed(2)} (round equity $${(cap / 5).toFixed(2)})`);
  };
  const marketOrder = async (symbol, side, size, intent, extra = {}) => {
    if (intent === "open") await demoEntryGuard(symbol, size);
    const normalizedSide = normalizeOrderSide(side);
    // operatorHand: seat-scale's per-call marker (see api() above)
    const { clientOid, operatorHand, ...fields } = extra;
    return api('POST', '/v5/order/create', {
      body: {
        category: CAT,
        symbol,
        side: normalizedSide,
        orderType: 'Market',
        qty: String(size),
        positionIdx: idxFor(normalizedSide, intent),
        ...(intent === 'close' ? { reduceOnly: true } : {}),
        ...(clientOid ? { orderLinkId: String(clientOid).slice(0, 36) } : {}),
        ...(operatorHand ? { __operatorHand: true } : {}),
        ...fields,
      },
    });
  };

  const limitOrder = async (symbol, side, size, price, extra = {}) => {
    const isEntry = !(extra.reduceOnly === true || extra.tradeSide === 'close' || extra.close === true || extra.intent === 'close');
    if (isEntry) await demoEntryGuard(symbol, size, price);
    const normalizedSide = normalizeOrderSide(side);
    const { clientOid, ...fields } = extra;
    return api('POST', '/v5/order/create', {
      body: {
        category: CAT,
        symbol,
        side: normalizedSide,
        orderType: 'Limit',
        qty: String(size),
        price: String(price),
        timeInForce: 'PostOnly',
        positionIdx: idxFor(normalizedSide, 'open'),
        ...(clientOid ? { orderLinkId: String(clientOid).slice(0, 36) } : {}),
        ...fields,
      },
    });
  };

  const pendingOrders = async (symbol) => {
    const r = await api('GET', '/v5/order/realtime', {
      qs: `category=${CAT}&symbol=${symbol}&openOnly=0&limit=50`,
    });
    return (r?.list || [])
      .filter((o) => !o.stopOrderType) // conditional rows belong in getPlans
      .map((o) => ({
        orderId: o.orderId,
        clientOid: o.orderLinkId,
        symbol: o.symbol,
        price: o.price,
        size: o.qty,
        side: (o.side || '').toLowerCase(),
        orderType: (o.orderType || '').toLowerCase(),
        state: o.orderStatus,
        filledVolume: o.cumExecQty,
        leavesQty: o.leavesQty,
        reduceOnly: o.reduceOnly,
        cTime: o.createdTime,
      }));
  };

  const cancelOrder = (symbol, orderId) =>
    api('POST', '/v5/order/cancel', {
      body: { category: CAT, symbol, orderId },
    });

  const getOrder = async (symbol, { orderId, clientOid } = {}) => {
    const params = new URLSearchParams({ category: CAT, symbol });
    if (orderId) params.set('orderId', orderId);
    else if (clientOid) params.set('orderLinkId', clientOid);
    else throw new Error('getOrder requires an order identity');
    for (const endpoint of ['/v5/order/realtime', '/v5/order/history']) {
      const r = await api('GET', endpoint, { qs: params.toString() });
      const row = (r?.list || []).find((o) => orderId ? o.orderId === orderId : o.orderLinkId === clientOid);
      if (row) return row;
    }
    return null;
  };

  // ---------- TP/SL plans ----------
  // Whole-position legs ride the position's trading-stop; sized legs are
  // conditional reduceOnly orders. getPlans merges both into Bitget plan rows.
  const TPSL_IDS = { pos_loss: 'sl', pos_profit: 'tp' };

  const tradingStop = async (symbol, fields, holdSide) => {
    try {
      return await api('POST', '/v5/position/trading-stop', {
        body: {
          category: CAT, symbol, tpslMode: 'Full',
          // positionIdx targets the POSITION: hedge long=1/short=2, oneway=0
          positionIdx: POS_MODE === 'hedge' ? (holdSide === 'long' ? 1 : 2) : POS_IDX,
          ...fields,
        },
      });
    } catch (e) {
      // 34040 "not modified" = the value is already armed (entry orders now
      // carry their own stopLoss, so the exec's re-arm is a no-op). Verify
      // the armed value matches intent before accepting — otherwise it's a
      // real protection failure, not idempotency.
      if (/34040/.test(e.message)) {
        const r = await api('GET', '/v5/position/list', { qs: `category=${CAT}&symbol=${symbol}` });
        const p = (r?.list || []).find((row) => +row.size > 0);
        const key = fields.stopLoss != null ? 'stopLoss' : fields.takeProfit != null ? 'takeProfit' : null;
        const want = key ? +fields[key] : null, armed = key ? +p?.[key] : null;
        if (want != null && armed != null && Math.abs(armed - want) <= Math.abs(want) * 2e-3)  // tick-rounding tolerant: exchange stores the stop at instrument granularity (armed 0.002067 vs want 0.0020672 killed a DOOD seat); 0.2% is immaterial to a 0.5-9% stop but still catches genuinely wrong values
          return { retCode: 0, idempotent: true };
        throw new Error(`${e.message} | verify key=${key} armed=${p?.[key]} want=${fields[key]} row=${JSON.stringify(p).slice(0, 240)}`);
      }
      throw e;
    }
  };

  const planOrder = async (symbol, planType, triggerPrice, size, holdSide, marginMode) => {
    if (planType === 'pos_loss' || planType === 'pos_profit') {
      const isSl = planType === 'pos_loss';
      return tradingStop(symbol, isSl
        ? { stopLoss: String(triggerPrice), slTriggerBy: 'MarkPrice' }
        : { takeProfit: String(triggerPrice), tpTriggerBy: 'MarkPrice' }, holdSide);
    }
    if (planType === 'moving_plan') {
      // Bitget moving_plan ≈ Bybit position trailing stop. triggerPrice
      // carries the callback distance in the exec's usage (moving plans are
      // placed with a distance arg); activate immediately.
      return tradingStop(symbol, {
        trailingStop: String(triggerPrice),
        slTriggerBy: 'MarkPrice',
      }, holdSide);
    }
    // sized legs (profit_plan / loss_plan) → conditional reduceOnly order.
    // Direction: TP on a long fires when price RISES; SL on a long when it
    // FALLS. triggerDirection: 1=rise, 2=fall.
    const isProfit = planType === 'profit_plan';
    const long = holdSide === 'long';
    const rise = isProfit === long;
    const closeSide = long ? 'Sell' : 'Buy';
    const body = {
      category: CAT,
      symbol,
      side: closeSide,
      orderType: isProfit ? 'Limit' : 'Market', // TP legs limit@trigger (fee mandate), SL market
      qty: String(size),
      reduceOnly: true,
      positionIdx: idxFor(closeSide, 'close'),
      triggerPrice: String(triggerPrice),
      triggerDirection: rise ? 1 : 2,
      triggerBy: 'MarkPrice',
      ...(isProfit ? { price: String(triggerPrice) } : {}),
    };
    return api('POST', '/v5/order/create', { body });
  };

  // Merge conditional orders + position-level TP/SL into Bitget plan rows.
  // Synthetic ids 'bbpos:sl:<sym>' / 'bbpos:tp:<sym>' mark position-level legs
  // so cancelPlanOrders knows to clear trading-stop rather than cancel an order.
  const getPlans = async (symbol) => {
    const rows = [];
    const [ord, ord2, pos] = await Promise.all([
      api('GET', '/v5/order/realtime', {
        qs: `category=${CAT}&symbol=${symbol}&orderFilter=StopOrder&openOnly=0&limit=50`,
      }),
      api('GET', '/v5/order/realtime', {
        qs: `category=${CAT}&symbol=${symbol}&orderFilter=tpslOrder&openOnly=0&limit=50`,
      }),
      api('GET', '/v5/position/list', {
        qs: `category=${CAT}&symbol=${symbol}`,
      }),
    ]);
    for (const o of [...(ord?.list || []), ...(ord2?.list || [])]) {
      const st = o.stopOrderType || '';
      const moving = /trailing/i.test(st);
      // triggerDirection: 1 = fires on mark RISING to trigger, 2 = on mark
      // FALLING. For a reduce-only close: rise = TP on a long / SL on a
      // short, fall = the reverse. stopOrderType only wins when it's
      // specific — 'Stop' is Bybit's generic conditional label and must
      // fall through to triggerDirection.
      const hs = o.side === 'Sell' ? 'long' : 'short'; // close side inverted
      const prof = /takeprofit/i.test(st) ? true
        : /stoploss/i.test(st) ? false
        : (hs === 'long' && +o.triggerDirection === 1) ||
          (hs === 'short' && +o.triggerDirection === 2);
      rows.push({
        planType: moving ? 'moving_plan' : prof ? 'profit_plan' : 'loss_plan',
        orderId: o.orderId,
        triggerPrice: o.triggerPrice,
        size: o.qty,
        holdSide: hs,
        cTime: o.createdTime,
      });
    }
    for (const p of pos?.list || []) {
      if (+p.size <= 0) continue;
      const hs = p.side === 'Buy' ? 'long' : 'short';
      if (+p.stopLoss > 0)
        rows.push({
          planType: 'pos_loss',
          orderId: `bbpos:sl:${p.symbol}:${p.positionIdx}`,
          triggerPrice: p.stopLoss,
          size: '0',
          holdSide: hs,
          cTime: p.updatedTime,
        });
      if (+p.takeProfit > 0)
        rows.push({
          planType: 'pos_profit',
          orderId: `bbpos:tp:${p.symbol}:${p.positionIdx}`,
          triggerPrice: p.takeProfit,
          size: '0',
          holdSide: hs,
          cTime: p.updatedTime,
        });
      if (+p.trailingStop > 0)
        rows.push({
          planType: 'moving_plan',
          orderId: `bbpos:ts:${p.symbol}:${p.positionIdx}`,
          triggerPrice: p.trailingStop,
          size: '0',
          holdSide: hs,
          cTime: p.updatedTime,
        });
    }
    return rows;
  };

  const cancelPlanOrders = async (symbol, planType, orderIds) => {
    for (const id of orderIds) {
      const s = String(id);
      if (s.startsWith('bbpos:')) {
        const [, kind, sym] = s.split(':');
        await tradingStop(sym || symbol, kind === 'sl'
          ? { stopLoss: '0' }
          : kind === 'tp'
            ? { takeProfit: '0' }
            : { trailingStop: '0' }).catch(() => {});
      } else {
        await api('POST', '/v5/order/cancel', {
          body: { category: CAT, symbol, orderId: s },
        }).catch(() => {});
      }
    }
    return { ok: true };
  };

  const cancelAllPlans = (symbol) =>
    api('POST', '/v5/order/cancel-all', {
      body: { category: CAT, symbol, orderFilter: 'StopOrder' },
    });

  // ---------- fills / closes / vault ----------
  // fills → the exec's journal shape: tradeId/symbol/side/price/baseVolume/
  // quoteVolume/fee/profit/tradeSide/cTime/enterPointSource. execValue is the
  // USDT notional (quoteVolume); execFee arrives positive as a cost.
  const getFills = async ({ symbol, startTime, limit = 100 } = {}) => {
    const list = [];
    let cursor;
    const seenCursors = new Set();
    do {
      const params = new URLSearchParams({
        category: CAT, limit: String(Math.min(100, Math.max(1, limit))),
        startTime: String(startTime ?? Date.now() - 48 * 3600e3),
      });
      if (symbol) params.set('symbol', symbol);
      if (cursor) params.set('cursor', cursor);
      const page = await api('GET', '/v5/execution/list', { qs: params.toString() });
      list.push(...(page?.list || []));
      cursor = page?.nextPageCursor;
      if (cursor && seenCursors.has(cursor)) throw new Error('execution pagination repeated a cursor');
      if (cursor) seenCursors.add(cursor);
    } while (cursor);
    // execType filter is semantic, not cosmetic: Funding/Settle rows share the
    // endpoint and carry qty+price, but never touch the position — ingest one
    // and the journal books a phantom open that can never close.
    const rows = list
      .filter((f) => !f.execType || f.execType === 'Trade')
      .map((f) => {
        const orderSide = (f.side || '').toLowerCase(); // 'buy'|'sell' — order side
        const isClose = +f.closedSize > 0;
        // the journal contract (pairing, campaign groups, trades-taken) expects
        // `side` = POSITION side: every fill in a long episode reads 'buy',
        // every fill in a short reads 'sell'. Bybit reports order side, so
        // closes arrive inverted — flip them back.
        const posSide = isClose
          ? (orderSide === 'buy' ? 'sell' : 'buy')
          : orderSide;
        return {
          tradeId: f.execId,
          orderId: f.orderId,
          symbol: f.symbol,
          side: posSide,
          positionSide: posSide === 'buy' ? 'long' : 'short',
          orderSide,
          tradeSide: isClose ? 'close' : 'open',
          price: f.execPrice,
          baseVolume: f.execQty,
          quoteVolume: f.execValue,
          feeDetail: [{ totalFee: -(+f.execFee || 0) }], // Bitget convention: negative = charge
          profit: f.execPnl,
          isMaker: f.isMaker,
          cTime: f.execTime,
          enterPointSource: 'api', // bot-routed — manual fills can't be distinguished on V5
        };
      });
    // V5 execution rows carry NO pnl field — execPnl is simply absent from
    // the response (verified against raw /v5/execution/list: TP closes with
    // closedSize>0 included), so `profit: f.execPnl` reads undefined and the
    // journal books 0 for every close. Every position then grades as a
    // fee-only loser: rolling win-rate 0% → circuit-breaker trips with
    // entries blocked → no new fills → the same losers sit in the window
    // forever (self-feeding deadlock). Realize PnL here instead — FIFO per
    // symbol+position-side across this window, chronologically: opens push
    // inventory, closes consume it at (exit-entry)×qty×direction. A close
    // whose open fell outside the 48h window books only the matched portion
    // (0 if none) — same as before, never worse.
    const books = new Map();
    for (const f of rows.slice().sort((a, b) => +a.cTime - +b.cTime)) {
      const key = `${f.symbol}:${f.side}`;
      const q = books.get(key) || [];
      const qty = +f.baseVolume || 0;
      if (f.tradeSide === 'open') {
        q.push({ price: +f.price || 0, qty });
      } else if (f.tradeSide === 'close' && qty > 0) {
        let left = qty, hit = 0, pnl = 0;
        const dir = f.side === 'buy' ? 1 : -1;
        while (left > 1e-9 && q.length) {
          const h = q[0], take = Math.min(h.qty, left);
          pnl += take * ((+f.price || 0) - h.price) * dir;
          hit += take; h.qty -= take; left -= take;
          if (h.qty <= 1e-9) q.shift();
        }
        if (hit > 0 && left <= Math.max(1e-9, qty * 1e-8)) {
          f.profit = pnl;
          f.pnlComplete = true;
        }
      }
      books.set(key, q);
    }
    return rows;
  };

  // V5 has no close-positions endpoint — resolve live size, then a
  // reduceOnly market order flattens the position (mirrors Bitget's
  // close-positions semantic the exec relies on).
  const closePosition = async (symbol, holdSide) => {
    const findSeat = async () => {
      const r = await api('GET', '/v5/position/list', {
        qs: `category=${CAT}&symbol=${symbol}`,
      });
      return (r?.list || []).find(
        (x) => +x.size > 0 && (x.side === 'Buy' ? 'long' : 'short') === holdSide);
    };
    let p = await findSeat();
    if (!p) {
      // blind-read guard: position/list flickers empty on this venue for
      // seconds at a time — a single empty read must never declare flat,
      // or callers log a close that never fired (the ghost BE-CLOSEs).
      await new Promise((r) => setTimeout(r, 1500));
      p = await findSeat();
    }
    if (!p) {
      // plans are ground truth: resting TP/SL orders die with their
      // position (or get swept by the caller's free-first flow), so live
      // plans = seat open but position/list is hiding it — seen flickering
      // for minutes here. A reduceOnly market order can never OPEN, so
      // fire it sized off the loss-side plan (covers the full seat); if
      // the seat's truly gone the venue rejects, which is the honest
      // error either way. Silent "already flat" is the only wrong answer.
      const plans = await getPlans(symbol).catch(() => null);
      if (plans && plans.length) {
        const loss = plans.filter((o) => /loss|moving/i.test(o.planType || ''));
        const qty = +loss[0]?.size
          || plans.filter((o) => /profit/i.test(o.planType || '')).reduce((a, o) => a + (+o.size || 0), 0)
          || Math.max(...plans.map((o) => +o.size || 0));
        const hs = (loss[0] || plans[0])?.holdSide || holdSide;
        if (qty > 0) {
          try {
            return await api('POST', '/v5/order/create', {
              body: {
                category: CAT, symbol,
                side: hs === 'long' ? 'Sell' : 'Buy',
                orderType: 'Market', qty: String(qty),
                reduceOnly: true, positionIdx: 0,
              },
            });
          } catch (e) {
            // reduceOnly rejected because there's nothing to reduce →
            // the venue itself confirms flat; the plans were orphans.
            // Sweep them so the ghost seat doesn't linger on the book.
            if (/reduce.?only|110017|no position|position.*empty|empty.*position|nothing to reduce/i.test(e.message || '')) {
              for (const o of plans) {
                const id = String(o.orderId || '');
                if (!id || id.startsWith('bbpos:')) continue;
                await api('POST', '/v5/order/cancel', {
                  body: { category: CAT, symbol, orderId: id },
                }).catch(() => {});
              }
              return { ok: true };
            }
            return { ok: false, error: `invisible-close ${e.message.slice(0, 70)}` };
          }
        }
        return { ok: false, error: `seat-invisible: ${plans.length} live plans` };
      }
      return { ok: true }; // no seat, no plans — truly flat
    }
    return api('POST', '/v5/order/create', {
      body: {
        category: CAT,
        symbol,
        side: p.side === 'Buy' ? 'Sell' : 'Buy',
        orderType: 'Market',
        qty: p.size,
        reduceOnly: true,
        positionIdx: +p.positionIdx,
      },
    });
  };

  // futures->spot on Bitget ≈ UNIFIED->FUND internal transfer on Bybit.
  const vaultTransfer = (amtUsd) =>
    api('POST', '/v5/asset/transfer/inter-transfer', {
      body: {
        transferId: crypto.randomUUID(),
        coin: 'USDT',
        amount: String(Math.round(amtUsd * 100) / 100),
        fromAccountType: 'UNIFIED',
        toAccountType: 'FUND',
      },
    });

  // hedge-mode positionIdx: open → order side (Buy=1/Sell=2); close → the
  // POSITION side (Sell order closing a long = idx 1). One-way mode = 0.
  let POS_MODE = 'oneway';
  const setPosMode = (m) => { POS_MODE = m === 'hedge' ? 'hedge' : 'oneway'; };
  const idxFor = (orderSide, intent) => {
    if (POS_MODE !== 'hedge') return POS_IDX;
    const buyPos = intent === 'close' ? orderSide === 'Sell' : orderSide === 'Buy';
    return buyPos ? 1 : 2;
  };

  return {
    name: 'bybit',
    host: HOST,
    hasCreds: !!(key && secret),
    setPosMode,
    api,
    ticker,
    contractMap,
    getAccount,
    getPos,
    getPosMode,
    setIsolated,
    setLeverage,
    marketOrder,
    limitOrder,
    pendingOrders,
    getOrder,
    cancelOrder,
    planOrder,
    getPlans,
    cancelPlanOrders,
    cancelAllPlans,
    getFills,
    closePosition,
    vaultTransfer,
    TPSL_IDS,
  };
}
