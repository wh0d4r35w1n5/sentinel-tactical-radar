/* Shared read-only profitability panel for both SENTINEL dashboards.
 * One source of truth: /api/profit-loop.json, written by the demo-only loop.
 * No trading actions, no writes, no policy changes. */
(function () {
  'use strict';
  var root = document.getElementById('profit-loop-root');
  if (!root) return;

  var CSS = [
    '#profit-loop-root{margin:0 0 18px;font:12px/1.35 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#dce6f2}',
    '.pl-card{background:#0d131b;border:1px solid #223044;border-radius:10px;padding:12px 14px;box-shadow:0 6px 24px rgba(0,0,0,.25)}',
    '.pl-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;margin-bottom:8px}',
    '.pl-title{font-weight:700;letter-spacing:.08em;color:#f0c96a;font-size:12px}',
    '.pl-sub{color:#8da1b8;font-size:11px}',
    '.pl-dot{width:7px;height:7px;border-radius:50%;background:#48c78e;display:inline-block;margin-right:5px}',
    '.pl-dot.off{background:#e05a5a}',
    '.pl-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:8px;margin:8px 0}',
    '.pl-stat{border:1px solid #1b2838;border-radius:7px;padding:6px 8px;background:#0a1017}',
    '.pl-stat b{display:block;color:#8da1b8;font-weight:400;font-size:10px;letter-spacing:.05em;text-transform:uppercase}',
    '.pl-stat span{font-size:14px;color:#f3f7fb}',
    '.pl-table{width:100%;border-collapse:collapse;font-size:11px}',
    '.pl-table th{text-align:left;color:#7f93aa;font-weight:500;border-bottom:1px solid #1b2838;padding:4px 5px;white-space:nowrap}',
    '.pl-table td{padding:4px 5px;border-bottom:1px solid #141e2b;white-space:nowrap}',
    '.pl-up{color:#48c78e}.pl-dn{color:#ef6b6b}.pl-dim{color:#8095ac}',
    '.pl-pill{display:inline-block;border:1px solid #2a3a4e;border-radius:99px;padding:1px 6px;font-size:10px;color:#a9bbcf}',
    '.pl-pill.ok{border-color:#2f6b50;color:#60d39b}.pl-pill.no{border-color:#6b3030;color:#ef7777}',
    '.pl-note{color:#7f93aa;font-size:10px;margin-top:7px}',
    '.pl-cols{display:grid;grid-template-columns:minmax(240px,1.1fr) minmax(260px,1fr);gap:12px}',
    '@media(max-width:720px){.pl-cols{grid-template-columns:1fr}}'
  ].join('');
  var style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);

  root.innerHTML = '<div class="pl-card"><div class="pl-head">' +
    '<span class="pl-title"><span id="pl-dot" class="pl-dot off"></span>PROFIT LOOP · DEMO ONLY</span>' +
    '<span id="pl-updated" class="pl-sub">loading…</span>' +
    '<span id="pl-health" class="pl-pill">health</span>' +
    '<span class="pl-sub">shared state · both dashboards</span></div>' +
    '<div id="pl-body" class="pl-sub">waiting for the loop’s first shared cycle…</div></div>';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  var AUD_PER_USD = 1.5202; // display-only: source books are dollar-denominated
  function aud(v, d) {
    if (v == null || isNaN(+v)) return '—';
    return 'A$' + (+v * AUD_PER_USD).toFixed(d == null ? 2 : d);
  }
  function usd(v, d) {
    if (v == null || isNaN(+v)) return '—';
    var n = +v * AUD_PER_USD;
    return (n >= 0 ? '+' : '−') + 'A$' + Math.abs(n).toFixed(d == null ? 2 : d);
  }
  function cls(v) { return +v >= 0 ? 'pl-up' : 'pl-dn'; }
  function pct(v) { return v == null ? '—' : (+v).toFixed(0) + '%'; }
  function ago(iso) {
    if (!iso) return '—';
    var s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    return s < 90 ? s + 's ago' : Math.round(s / 60) + 'm ago';
  }

  var last = 0;
  function render(d) {
    last = Date.now();
    var a = d.attribution || {}, book = d.book || {}, h = d.health || {};
    var rows = (a.rows || []).filter(function (x) { return x.role !== 'residual'; }).slice(0, 5);
    var residual = (a.rows || []).filter(function (x) { return x.role === 'residual'; })[0];
    var ch = d.challengers || [];
    var counts = { promote: 0, reject: 0, shadow: 0 };
    ch.forEach(function (x) { counts[x.status] = (counts[x.status] || 0) + 1; });
    var w2 = (d.windows || []).filter(function (w) { return w.id === 'W2'; })[0] || {};
    var lastReceipt = (d.receipts || [])[(d.receipts || []).length - 1];

    var html = '';
    html += '<div class="pl-grid">' +
      '<div class="pl-stat"><b>Demo equity</b><span>' + aud(book.equityUsd) + '</span></div>' +
      '<div class="pl-stat"><b>Closed episodes</b><span>' + (a.counts ? a.counts.total : '—') + '</span></div>' +
      '<div class="pl-stat"><b>Realised net</b><span class="' + cls(a.total && a.total.netUsd) + '">' + usd(a.total && a.total.netUsd) + '</span></div>' +
      '<div class="pl-stat"><b>Instant Enter</b><span class="' + cls(a.instant && a.instant.netUsd) + '">' + usd(a.instant && a.instant.netUsd) + ' · ' + (a.instant ? a.instant.n : '—') + ' ep</span></div>' +
      '<div class="pl-stat"><b>Champion / challengers</b><span>' + counts.promote + ' promoted · ' + counts.reject + ' rejected · ' + counts.shadow + ' shadow</span></div>' +
      '</div>';

    html += '<div class="pl-cols"><div><table class="pl-table"><thead><tr><th>Strategy / family (real fills)</th><th>n</th><th>WR</th><th>Net</th><th>Exp/trade</th><th>DD contrib</th></tr></thead><tbody>';
    rows.forEach(function (x) {
      html += '<tr><td>' + esc(x.tag) + (x.role === 'manual-instant' ? ' <span class="pl-pill">manual</span>' : '') + '</td><td>' + x.n + '</td><td>' + pct(x.winRatePct) + '</td><td class="' + cls(x.netUsd) + '">' + usd(x.netUsd) + '</td><td class="' + cls(x.expectancyUsd) + '">' + usd(x.expectancyUsd, 3) + '</td><td class="pl-dn">' + usd(x.maxDrawdownContributionUsd) + '</td></tr>';
    });
    if (residual) {
      html += '<tr><td class="pl-dim">unattributed residual</td><td>' + residual.n + '</td><td>' + pct(residual.winRatePct) + '</td><td class="' + cls(residual.netUsd) + '">' + usd(residual.netUsd) + '</td><td class="' + cls(residual.expectancyUsd) + '">' + usd(residual.expectancyUsd, 3) + '</td><td class="pl-dn">' + usd(residual.maxDrawdownContributionUsd) + '</td></tr>';
    }
    html += '</tbody></table><div class="pl-note">Real closed fills, after fees. Current epoch: ' + ((d.scope && d.scope.currentEpoch && d.scope.currentEpoch.trades) || 0) + ' closed. Residual is shown, not invented.</div></div>';

    html += '<div><table class="pl-table"><thead><tr><th>Challenger gate</th><th>n</th><th>OOS net</th><th>Result</th></tr></thead><tbody>';
    ch.slice(0, 6).forEach(function (x) {
      var ow = (x.windows && x.windows.W2) || {};
      var pill = x.status === 'promote' ? 'ok' : (x.status === 'reject' ? 'no' : '');
      html += '<tr><td>' + esc(x.label) + '</td><td>' + x.n + '</td><td class="' + cls(ow.netUsd) + '">' + usd(ow.netUsd) + '</td><td><span class="pl-pill ' + pill + '">' + esc(x.status) + '</span></td></tr>';
    });
    html += '</tbody></table><div class="pl-note">Rolling windows W0 40% / W1 30% / W2 latest 30% by closed exit. OOS ' + (w2.from || '—') + ' → ' + (w2.to || '—') + '. Promotion requires n≥30, positive validation + OOS, >A$0.05/trade edge over champion, no worse drawdown, no single-trade dependence, and ≥30 independent gallery episodes. Current: ' + (d.evidenceBasis && d.evidenceBasis.gallery ? d.evidenceBasis.gallery.independent : '—') + ' gallery episodes.</div></div></div>';

    html += '<div class="pl-note">' +
      'Health: ' + (h.ok ? 'OK' : 'CLOSED') +
      ' · brake ' + (book.brakeActive ? 'ACTIVE' : 'off') +
      ' · latch ' + (book.hardLatch == null ? 'null' : esc(book.hardLatch)) +
      ' · freeze ' + (book.freezeActive ? 'ACTIVE' : 'off') +
      ' · deploying ' + (book.deploying ? 'YES' : 'no') +
      ' · entry journal ' + (d.journal ? ((d.journal.integrityOk === false ? 'FAILED' : 'OK') + ' · ' + (d.journal.admissions || 0) + ' admit / ' + (d.journal.backfills || 0) + ' backfill') : '—') +
      ' · evidence ' + (d.evidenceBasis && d.evidenceBasis.signalEval && d.evidenceBasis.signalEval.fresh ? 'signal current' : 'signal stale') +
      ' · last receipt: ' + (lastReceipt ? esc(lastReceipt.kind + ' · ' + lastReceipt.label) : 'none') +
      ' · <a href="gallery.html" style="color:#8fb8e8">evidence gallery →</a>' +
      (d.honestLimits && d.honestLimits[0] ? ' · <span title="' + esc(d.honestLimits.join(' ')) + '">scope: real fills, prior rolling book</span>' : '') +
      '</div>';

    document.getElementById('pl-body').innerHTML = html;
    document.getElementById('pl-updated').textContent = 'updated ' + ago(d.generatedAt) + ' · cycle ' + (d.cycleSeq || '—');
    var dot = document.getElementById('pl-dot');
    dot.className = 'pl-dot' + (h.ok ? '' : ' off');
    var hp = document.getElementById('pl-health');
    hp.className = 'pl-pill ' + (h.ok ? 'ok' : 'no');
    hp.textContent = h.ok ? 'HEALTHY' : 'GATE CLOSED';
  }

  function poll() {
    fetch('/api/profit-loop.json', { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(render)
      .catch(function () {
        var dot = document.getElementById('pl-dot');
        if (dot) dot.className = 'pl-dot off';
        var body = document.getElementById('pl-body');
        if (body && !last) body.textContent = 'shared state unavailable — dashboards keep their normal feeds';
      });
  }
  poll();
  setInterval(poll, 20000);
  setInterval(function () {
    var u = document.getElementById('pl-updated');
    if (u && last) u.textContent = 'updated ' + Math.round((Date.now() - last) / 1000) + 's ago · auto-refresh 20s';
  }, 5000);
})();
