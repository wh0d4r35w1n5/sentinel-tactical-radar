/* Browser body for the VWB + ICT overlay. The build step injects the two pure
 * indicator modules above this code, so there is one implementation of each
 * algorithm. It only reads public candles and draws. No orders, no state. */
var VIL_LIMIT = 240;
var VIL_STATE = { sym: 'ETHUSDT', gran: '5m', mode: '14', rows: [], vwb: [], ict: null, busy: false, err: '', at: 0, seq: 0 };

function vilNum(v, d) { return Number.isFinite(+v) ? +v : d; }
function vilEsc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
function vilUtc(t, withDay) {
  var d = new Date(t);
  var iso = d.toISOString();
  return withDay ? iso.slice(5, 16).replace('T', ' ') : iso.slice(11, 16);
}
function vilNorm(rows) {
  if (!Array.isArray(rows)) return [];
  var seen = Object.create(null), out = [];
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    var x;
    if (Array.isArray(r)) x = { t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +(r[6] != null ? r[6] : r[5]) };
    else if (r && typeof r === 'object') x = { t: +r.t, o: +r.o, h: +r.h, l: +r.l, c: +r.c, v: +(r.v != null ? r.v : r.qv) };
    else continue;
    if (!(x.t > 0) || !(x.c > 0) || !(x.h > 0) || !(x.l > 0)) continue;
    if (seen[x.t]) continue;
    seen[x.t] = 1;
    out.push(x);
  }
  out.sort(function (a, b) { return a.t - b.t; });
  return out;
}
async function vilFetch(sym, gran) {
  try {
    if (typeof mdCandles === 'function') {
      var raw = await mdCandles(sym, gran === '1H' ? '1H' : gran, VIL_LIMIT);
      var rows = vilNorm(raw);
      if (rows.length > 40) return rows;
    }
  } catch (e) { /* fall through to the direct public call */ }
  var ac = typeof AbortController === 'function' ? new AbortController() : null;
  var timer = ac ? setTimeout(function () { ac.abort(); }, 12000) : null;
  try {
    var u = 'https://api.bitget.com/api/v2/mix/market/candles?symbol=' + encodeURIComponent(sym) +
      '&productType=USDT-FUTURES&granularity=' + encodeURIComponent(gran === '1H' ? '1H' : gran) + '&limit=' + VIL_LIMIT;
    var res = await fetch(u, { cache: 'no-store', signal: ac ? ac.signal : undefined });
    var j = await res.json();
    return vilNorm(j && j.data);
  } finally { if (timer) clearTimeout(timer); }
}
function vilCss() {
  var css = [
    '#vwb-ict-root{margin:16px 0 18px;position:relative;z-index:2;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}',
    '#vwb-ict-root .vil-card{background:rgba(10,5,20,.92);border:1px solid rgba(139,61,255,.4);border-radius:12px;padding:12px 14px 10px;box-shadow:0 0 26px rgba(139,61,255,.12)}',
    '#vwb-ict-root .vil-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px}',
    '#vwb-ict-root .vil-title{font-size:12px;font-weight:800;letter-spacing:.16em;color:#f0c96a}',
    '#vwb-ict-root .vil-sub{font-size:10px;color:#8a7aa8;letter-spacing:.03em}',
    '#vwb-ict-root .vil-ctl{margin-left:auto;display:flex;gap:6px;align-items:center;flex-wrap:wrap}',
    '#vwb-ict-root select,#vwb-ict-root button{background:#120924;color:#e8dff5;border:1px solid #3a2560;border-radius:6px;font:10px ui-monospace,monospace;padding:4px 7px;outline:none}',
    '#vwb-ict-root button{cursor:pointer;letter-spacing:.08em}',
    '#vwb-ict-root button:hover{border-color:#8b3dff;color:#fff}',
    '#vwb-ict-root .vil-stats{display:flex;gap:12px;flex-wrap:wrap;font-size:10px;color:#9a86b8;margin:2px 0 7px;min-height:14px}',
    '#vwb-ict-root .vil-stats b{color:#e8dff5;font-weight:600}',
    '#vwb-ict-root .vil-stats>span{margin-right:14px}',
    '#vwb-ict-root .vil-up{color:#2ee6a8}#vwb-ict-root .vil-dn{color:#ff4d9d}',
    '#vwb-ict-root .vil-pill{display:inline-block;border:1px solid currentColor;border-radius:3px;padding:0 4px;font-size:9px;letter-spacing:.06em}',
    '#vwb-ict-root .vil-canvas{width:100%;height:380px;display:block;cursor:crosshair}',
    '#vwb-ict-root .vil-foot{display:flex;gap:14px;flex-wrap:wrap;font-size:9px;color:#6f5c8f;margin-top:6px}',
    '#vwb-ict-root .vil-dot{display:inline-block;width:14px;height:2px;vertical-align:middle;margin-right:4px}',
    '@media(max-width:720px){#vwb-ict-root .vil-canvas{height:300px}}'
  ].join('');
  var st = document.createElement('style');
  st.id = 'vwb-ict-style';
  st.textContent = css;
  document.head.appendChild(st);
}
function vilBuild() {
  var root = document.getElementById('vwb-ict-root');
  if (!root || root.dataset.ready) return root;
  root.dataset.ready = '1';
  root.innerHTML =
    '<div class="vil-card">' +
      '<div class="vil-head">' +
        '<span class="vil-title">VWB × ICT MS</span>' +
        '<span class="vil-sub">VWMA+EMA 24 · smooth 14 · 14× ATR(14) · cloud 2/5 · ICT swings · overlay only, never an order trigger</span>' +
        '<span class="vil-ctl">' +
          '<select id="vil-sym" aria-label="pair"><option>ETHUSDT</option><option>BTCUSDT</option></select>' +
          '<select id="vil-gran" aria-label="timeframe"><option value="5m">5m</option><option value="15m">15m</option><option value="1H">1H</option></select>' +
          '<select id="vil-mode" aria-label="band multiplier"><option value="14">14× bands</option><option value="1">1× source</option></select>' +
          '<button id="vil-refresh" type="button">REFRESH</button>' +
        '</span>' +
      '</div>' +
      '<div class="vil-stats" id="vil-stats">loading public candles…</div>' +
      '<canvas class="vil-canvas" id="vil-canvas"></canvas>' +
      '<div class="vil-foot">' +
        '<span><i class="vil-dot" style="background:#2ee6a8"></i>VWB upper</span>' +
        '<span><i class="vil-dot" style="background:#ff4d9d"></i>VWB lower</span>' +
        '<span><i class="vil-dot" style="background:rgba(120,90,255,.7)"></i>cloud 2–5</span>' +
        '<span><i class="vil-dot" style="background:#f0b429"></i>swing high / HH·LH</span>' +
        '<span><i class="vil-dot" style="background:#3ddcff"></i>swing low / HL·LL</span>' +
        '<span>BOS = with trend · CHoCH = against trend · levels in USDT (pair quote)</span>' +
      '</div>' +
    '</div>';
  root.querySelector('#vil-sym').addEventListener('change', function (e) { VIL_STATE.sym = e.target.value; vilLoad(); });
  root.querySelector('#vil-gran').addEventListener('change', function (e) { VIL_STATE.gran = e.target.value; vilLoad(); });
  root.querySelector('#vil-mode').addEventListener('change', function (e) { VIL_STATE.mode = e.target.value; vilLoad(); });
  root.querySelector('#vil-refresh').addEventListener('click', function () { vilLoad(); });
  return root;
}
async function vilLoad() {
  // Changing pair/timeframe during a fetch must win. A sequence token makes the
  // last request authoritative instead of dropping the new one.
  var seq = ++VIL_STATE.seq;
  VIL_STATE.busy = true;
  var stats = document.getElementById('vil-stats');
  if (stats) stats.textContent = 'loading ' + VIL_STATE.sym + ' ' + VIL_STATE.gran + '…';
  try {
    var rows = await vilFetch(VIL_STATE.sym, VIL_STATE.gran);
    if (seq !== VIL_STATE.seq) return;
    if (rows.length < 30) throw new Error('only ' + rows.length + ' candles returned');
    VIL_STATE.rows = rows;
    VIL_STATE.vwb = volumeWeightedBands(rows, VIL_STATE.mode === '1' ? { mult: 1, trendMult: 1 } : undefined);
    VIL_STATE.ict = ictMarketStructure(rows, { lookback: 5 });
    VIL_STATE.err = '';
    VIL_STATE.at = Date.now();
    vilDraw();
  } catch (e) {
    if (seq !== VIL_STATE.seq) return;
    VIL_STATE.err = String(e && e.message ? e.message : e);
    if (stats) stats.textContent = 'overlay unavailable — ' + VIL_STATE.err + ' (feed, not a trade problem)';
  } finally {
    if (seq === VIL_STATE.seq) VIL_STATE.busy = false;
  }
}
function vilStats() {
  var el = document.getElementById('vil-stats');
  if (!el) return;
  if (VIL_STATE.err) { el.textContent = 'overlay unavailable — ' + VIL_STATE.err; return; }
  var rows = VIL_STATE.rows, v = VIL_STATE.vwb, ict = VIL_STATE.ict;
  if (!rows.length || !ict) { el.textContent = 'waiting for candles…'; return; }
  var last = v[v.length - 1] || {}, trend = last.trend;
  var flip = null, flipI = -1;
  for (var i = v.length - 1; i >= 0; i--) if (v[i].flip) { flip = v[i]; flipI = i; break; }
  var evs = ict.events.filter(function (e) { return e.i >= rows.length - 120; });
  var lastEv = ict.events[ict.events.length - 1];
  var bos = evs.filter(function (e) { return e.type === 'BOS'; }).length;
  var choch = evs.filter(function (e) { return e.type === 'CHoCH'; }).length;
  var trendTxt = trend === 1 ? '<span class="vil-up">UP</span>' : trend === -1 ? '<span class="vil-dn">DOWN</span>' : 'flat';
  var ictTxt = ict.trend === 1 ? '<span class="vil-up">UP</span>' : ict.trend === -1 ? '<span class="vil-dn">DOWN</span>' : 'flat';
  el.innerHTML =
    '<span>VWB ' + VIL_STATE.mode + '× <b>' + trendTxt + '</b>' + (flip ? ' · flip ' + vilUtc(flip.t) + 'Z @ ' + (+rows[flipI].c).toFixed(2) : '') + '</span>' +
    '<span>ICT <b>' + ictTxt + '</b>' + (lastEv ? ' · last <span class="vil-pill">' + lastEv.type + '</span> ' + (+lastEv.level).toFixed(2) + ' @ ' + vilUtc(lastEv.t) + 'Z' : '') + '</span>' +
    '<span>last 120 bars: <b>' + bos + '</b> BOS · <b>' + choch + '</b> CHoCH</span>' +
    '<span>' + rows.length + ' candles · ' + VIL_STATE.sym + ' ' + VIL_STATE.gran + ' · ' + vilUtc(VIL_STATE.at) + 'Z</span>';
}
function vilDraw() {
  vilStats();
  var c = document.getElementById('vil-canvas');
  if (!c || !VIL_STATE.rows.length) return;
  var rows = VIL_STATE.rows, v = VIL_STATE.vwb, ict = VIL_STATE.ict;
  var dpr = Math.min(2, window.devicePixelRatio || 1);
  var W = c.clientWidth || 900, H = c.clientHeight || 380;
  c.width = Math.round(W * dpr); c.height = Math.round(H * dpr);
  var x = c.getContext('2d');
  x.setTransform(dpr, 0, 0, dpr, 0, 0);
  x.clearRect(0, 0, W, H);
  var padL = 6, padR = 62, padT = 14, padB = 22;
  var n = rows.length;
  var lo = Infinity, hi = -Infinity;
  for (var i = 0; i < n; i++) {
    lo = Math.min(lo, rows[i].l); hi = Math.max(hi, rows[i].h);
    var q = v[i];
    if (q && q.upper != null) { lo = Math.min(lo, q.lower); hi = Math.max(hi, q.upper); }
  }
  if (!(hi > lo)) return;
  var pad = (hi - lo) * 0.06; lo -= pad; hi += pad;
  var px = function (i) { return padL + (n <= 1 ? 0 : i / (n - 1)) * (W - padL - padR); };
  var py = function (p) { return padT + (hi - p) / (hi - lo) * (H - padT - padB); };
  var step = Math.max(1, (W - padL - padR) / Math.max(1, n - 1));
  var bw = Math.max(1, Math.min(7, step * 0.62));

  // grid + price axis
  x.font = '9px ui-monospace,monospace';
  x.textAlign = 'left'; x.textBaseline = 'middle';
  for (var g = 0; g <= 4; g++) {
    var gp = lo + (hi - lo) * g / 4;
    var gy = py(gp);
    x.strokeStyle = 'rgba(139,61,255,.10)'; x.lineWidth = 1;
    x.beginPath(); x.moveTo(padL, gy); x.lineTo(W - padR, gy); x.stroke();
    x.fillStyle = '#7a6399'; x.fillText(gp.toFixed(2), W - padR + 6, gy);
  }
  // time axis
  var tickEvery = Math.max(1, Math.floor(n / 6));
  x.fillStyle = '#6f5c8f'; x.textAlign = 'center'; x.textBaseline = 'top';
  for (var ti = 0; ti < n; ti += tickEvery) {
    x.fillText(vilUtc(rows[ti].t, (rows[n - 1].t - rows[0].t) > 86400000), px(ti), H - padB + 6);
  }

  // VWB envelope + cloud
  if (v.length === n) {
    x.beginPath();
    var envOpen = false;
    for (var a = 0; a < n; a++) { var qa = v[a]; if (qa.upper == null) continue; if (!envOpen) { x.moveTo(px(a), py(qa.upper)); envOpen = true; } else x.lineTo(px(a), py(qa.upper)); }
    for (var b = n - 1; b >= 0; b--) { var qb = v[b]; if (qb.lower == null) continue; x.lineTo(px(b), py(qb.lower)); }
    x.closePath(); x.fillStyle = 'rgba(46,230,168,.035)'; x.fill();

    x.beginPath();
    var started = false;
    for (var c1 = 0; c1 < n; c1++) { var qc = v[c1]; if (qc.cloudUpper == null) continue; if (!started) { x.moveTo(px(c1), py(qc.cloudUpper)); started = true; } else x.lineTo(px(c1), py(qc.cloudUpper)); }
    for (var c2 = n - 1; c2 >= 0; c2--) { var qd = v[c2]; if (qd.cloudLower == null) continue; x.lineTo(px(c2), py(qd.cloudLower)); }
    x.closePath();
    var grad = x.createLinearGradient(0, padT, 0, H - padB);
    grad.addColorStop(0, 'rgba(46,230,168,.13)');
    grad.addColorStop(1, 'rgba(255,77,157,.13)');
    x.fillStyle = grad; x.fill();

    var lines = [
      ['upper', '#2ee6a8', 1.6], ['lower', '#ff4d9d', 1.6],
      ['cloudUpper', 'rgba(46,230,168,.55)', 1], ['cloudLower', 'rgba(255,77,157,.55)', 1],
      ['baseline', 'rgba(220,210,240,.5)', 0.9]
    ];
    for (var li = 0; li < lines.length; li++) {
      var key = lines[li][0], col = lines[li][1], lw = lines[li][2], open = false;
      x.beginPath(); x.strokeStyle = col; x.lineWidth = lw;
      if (key === 'baseline') x.setLineDash([3, 3]);
      for (var k = 0; k < n; k++) {
        var qk = v[k]; if (qk[key] == null) continue;
        if (!open) { x.moveTo(px(k), py(qk[key])); open = true; } else x.lineTo(px(k), py(qk[key]));
      }
      x.stroke(); x.setLineDash([]);
    }
  }

  // candles
  for (var ci = 0; ci < n; ci++) {
    var r = rows[ci], up = r.c >= r.o;
    var col2 = up ? '#2ee6a8' : '#ff4d9d';
    x.strokeStyle = col2; x.fillStyle = col2; x.lineWidth = 1;
    x.beginPath(); x.moveTo(px(ci), py(r.h)); x.lineTo(px(ci), py(r.l)); x.stroke();
    var yO = py(r.o), yC = py(r.c);
    var top = Math.min(yO, yC), hgt = Math.max(1, Math.abs(yC - yO));
    x.fillRect(px(ci) - bw / 2, top, bw, hgt);
  }

  // ICT swing levels, labels, BOS/CHoCH. Tags are placed in free rows so the
  // right edge cannot turn into a stack of overlapping boxes.
  var placed = [];
  function vilFree(x, y, w, h) {
    for (var pi = 0; pi < placed.length; pi++) {
      var pr = placed[pi];
      if (x < pr.x + pr.w && x + w > pr.x && y < pr.y + pr.h && y + h > pr.y) return false;
    }
    placed.push({ x: x, y: y, w: w, h: h });
    return true;
  }
  var firstI = Math.max(0, n - 90);
  var swings = ict.swings.filter(function (s) { return s.i >= firstI; }).slice(-6);
  for (var si = 0; si < swings.length; si++) {
    var sw = swings[si];
    var endI = sw.brokenAt == null ? n - 1 : sw.brokenAt;
    var yl = py(sw.price);
    x.strokeStyle = sw.type === 'high' ? 'rgba(240,180,41,.75)' : 'rgba(61,220,255,.75)';
    x.lineWidth = 1; x.setLineDash([4, 4]);
    x.beginPath(); x.moveTo(px(Math.max(sw.i, firstI)), yl); x.lineTo(px(endI), yl); x.stroke();
    x.setLineDash([]);
    x.fillStyle = sw.type === 'high' ? '#f0b429' : '#3ddcff';
    x.font = '9px ui-monospace,monospace';
    x.textAlign = 'left'; x.textBaseline = 'bottom';
    var slabel = sw.label + ' ' + sw.price.toFixed(2);
    var slw = x.measureText(slabel).width + 4;
    var slx = px(Math.max(sw.i, firstI)) + 2;
    for (var so = 0; so < 5; so++) {
      var sty = yl - 2 + [0, -13, 13, -26, 26][so];
      if (sty > padT + 8 && sty < H - padB - 4 && slx + slw < W - padR && vilFree(slx, sty - 10, slw, 12)) {
        x.fillText(slabel, slx, sty);
        break;
      }
    }
    x.fillStyle = sw.type === 'high' ? '#f0b429' : '#3ddcff';
    x.beginPath(); x.arc(px(sw.i), yl, 2.2, 0, Math.PI * 2); x.fill();
  }
  var evs = ict.events.slice(-7);
  for (var ei = 0; ei < evs.length; ei++) {
    var ev = evs[ei];
    var rr = rows[ev.i]; if (!rr) continue;
    var stagger = (ei % 3) * 11;
    var yEv = ev.dir === 'up' ? Math.min(py(rr.h) - 10 - stagger, H - padB - 10) : Math.max(py(rr.l) + 14 + stagger, padT + 10);
    var tcol = ev.type === 'CHoCH' ? '#ffd75e' : (ev.dir === 'up' ? '#2ee6a8' : '#ff4d9d');
    var label = ev.type + ' ' + ev.level.toFixed(2);
    x.font = '9px ui-monospace,monospace';
    var tw = x.measureText(label).width;
    var bx = Math.max(padL, Math.min(W - padR - tw - 10, px(ev.i) - tw / 2 - 4));
    var slotY = null;
    for (var eo = 0; eo < 5; eo++) {
      var ety = yEv + [0, -14, 14, -28, 28][eo];
      if (ety > padT + 10 && ety < H - padB - 4 && vilFree(bx, ety - 11, tw + 8, 13)) { slotY = ety; break; }
    }
    if (slotY == null) continue;
    x.fillStyle = 'rgba(8,2,15,.88)'; x.fillRect(bx, slotY - 11, tw + 8, 13);
    x.strokeStyle = tcol; x.lineWidth = 1; x.strokeRect(bx, slotY - 11, tw + 8, 13);
    x.fillStyle = tcol; x.textAlign = 'left'; x.textBaseline = 'middle';
    x.fillText(label, bx + 4, slotY - 4);
  }

  // VWB flip labels (Up / Down like the chart)
  var flips = [];
  for (var fi = 0; fi < v.length; fi++) if (v[fi].flip) flips.push(fi);
  flips = flips.slice(-10);
  for (var f = 0; f < flips.length; f++) {
    var ii = flips[f], qf = v[ii], rf = rows[ii];
    var isUp = qf.trend === 1;
    var yf = isUp ? Math.min(py(rf.l) + 22, H - padB - 8) : Math.max(py(rf.h) - 24, padT + 10);
    x.font = 'bold 9px ui-monospace,monospace';
    x.textAlign = 'center'; x.textBaseline = 'middle';
    var wf = x.measureText(isUp ? 'Up' : 'Down').width + 10;
    x.fillStyle = isUp ? 'rgba(46,230,168,.92)' : 'rgba(255,77,157,.92)';
    x.fillRect(px(ii) - wf / 2, yf - 7, wf, 14);
    x.fillStyle = '#08020f'; x.fillText(isUp ? 'Up' : 'Down', px(ii), yf);
  }

  // last price
  var lastPx = rows[n - 1].c;
  var ylp = py(lastPx);
  x.strokeStyle = 'rgba(255,255,255,.28)'; x.setLineDash([2, 3]); x.beginPath();
  x.moveTo(padL, ylp); x.lineTo(W - padR, ylp); x.stroke(); x.setLineDash([]);
  x.fillStyle = 'rgba(255,255,255,.10)'; x.fillRect(W - padR + 2, ylp - 7, padR - 4, 14);
  x.fillStyle = '#e8dff5'; x.font = '9px ui-monospace,monospace'; x.textAlign = 'left'; x.textBaseline = 'middle';
  x.fillText(lastPx.toFixed(2), W - padR + 5, ylp);
}
function vilInit() {
  if (!document.getElementById('vwb-ict-root')) return;
  vilCss();
  var root = vilBuild();
  if (!root) return;
  root.querySelector('#vil-sym').value = VIL_STATE.sym;
  root.querySelector('#vil-gran').value = VIL_STATE.gran;
  root.querySelector('#vil-mode').value = VIL_STATE.mode;
  vilLoad();
}
window.addEventListener('load', function () { setTimeout(vilInit, 250); });
var vilResizeTimer = null;
window.addEventListener('resize', function () {
  clearTimeout(vilResizeTimer);
  vilResizeTimer = setTimeout(function () { if (VIL_STATE.rows.length) vilDraw(); }, 150);
});
setInterval(function () { if (!document.hidden) vilLoad(); }, 60000);
