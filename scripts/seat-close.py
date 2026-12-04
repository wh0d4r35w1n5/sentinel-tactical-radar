#!/usr/bin/env python3
"""Dashboard seat-close intake — venue-authoritative direct closes.

POST /seat-close  {"symbol":"TRXUSDT"}   -> 202 {"ok":true,"mode":"closing"}
GET  /seat-close[?symbol=...]           -> service state + the last verdict

The close buttons are the operator's money makers: they must close LIVE seats
too, and they must feel instant. The POST used to run close-seat-venue.mjs
synchronously (3-30s) — the browser timed out and the click looked dead — so
it now starts the close in a worker and answers immediately. The closer is
lane-aware (live bitget first, then the demo books) and closes at market.

If the venue cannot see the seat either way, the symbol is queued in
state/cmd-close.json for the exec — the last-resort path, drained per cycle.
"""
import json, time, threading, subprocess, re, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from collections import deque

ROOT = Path(__file__).resolve().parent.parent
STATE = ROOT / "state"
API = ROOT / "api"
CLOSE = STATE / "cmd-close.json"
DIRECT = "/opt/sentinel/scripts/close-seat-venue.mjs"
LOCK = threading.Lock()
QUEUE = deque()
INFLIGHT = {"sym": None, "at": 0.0}
INFLIGHT_SET = set()
RESULTS = {}
SYM_RE = re.compile(r"^[A-Z0-9]{2,24}(USDT)?(:BG)?$")

LEDGERS = [
    API / "live-ledger.demo-bybit.json",
    API / "live-ledger.demo.json",
    API / "live-ledger.json",
    API / "wealth-live.json",
]


def _syms_of(d):
    """Every book shape: ledgers list {symbol,...}; wealth-live nests
    futures.positions as {k:'SYM:side', size, ...}."""
    out = []
    for p in (d.get("positions") or []):
        out.append(str(p.get("symbol") or p.get("sym") or ""))
    for p in (((d.get("futures") or {}).get("positions")) or []):
        out.append(str(p.get("k") or "").split(":")[0])
    return out


def open_symbols():
    syms = set()
    for f in LEDGERS:
        try:
            d = json.loads(f.read_text())
            for s in _syms_of(d):
                s = s.upper()
                if s:
                    syms.add(s)
                    if s.endswith(":BG"):
                        syms.add(s[:-3])
        except Exception:
            pass
    # :BG seats exist only via the venue pull inside status.py — no ledger
    # file ever lists them, so without this the drainer discards every
    # queued bitget close as "not open".
    try:
        st = json.loads((STATE / "status.json").read_text())
        for p in ((st.get("demo") or {}).get("positions") or []):
            s = str(p.get("sym") or p.get("symbol") or "").upper()
            if s:
                syms.add(s)
                if s.endswith(":BG"):
                    syms.add(s[:-3])
    except Exception:
        pass
    return syms


def _write(sym):
    CLOSE.write_text(json.dumps({
        "symbol": sym,
        "by": "dashboard",
        "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }))


def _queue(sym):
    # the queue is the last resort: a state/ that is not writable must not
    # kill the worker before it clears its in-flight mark (a stuck mark
    # makes every later close of that symbol answer "already-closing").
    try:
        _write(sym)
    except Exception:
        pass


def _file_symbol():
    try:
        return json.loads(CLOSE.read_text()).get("symbol")
    except Exception:
        return None


def _run_close(sym):
    verdict = {"ok": False, "symbol": sym, "err": "close did not run"}
    try:
        r = subprocess.run(["node", DIRECT, sym], timeout=35,
                           capture_output=True, text=True)
        lines = (r.stdout or "").strip().splitlines()
        try:
            verdict = json.loads(lines[-1]) if lines else {"ok": False, "err": (r.stderr or "close failed")[:100]}
        except Exception:
            verdict = {"ok": False, "err": (r.stderr or (lines[-1] if lines else "close failed"))[:100]}
    except subprocess.TimeoutExpired:
        verdict = {"ok": True, "symbol": sym, "mode": "queued-timeout"}
        _queue(sym)
    except Exception as e:
        verdict = {"ok": False, "symbol": sym, "err": str(e)[:100]}
    try:
        if not verdict.get("ok") and "not an open position" not in str(verdict.get("err", "")):
            _queue(sym)  # venue can't see it either way — exec fallback
    finally:
        # always clear the mark, even if a queue write raised: a stuck mark
        # turns every later close of that symbol into "already-closing"
        with LOCK:
            INFLIGHT_SET.discard(sym)
            RESULTS[sym] = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), **verdict}


def _drainer():
    while True:
        time.sleep(3)
        with LOCK:
            cur = _file_symbol()
            infl = INFLIGHT["sym"]
            if infl and cur is None:
                # a stale inflight (a symbol that never opened) used to have
                # its clock re-stamped on every rewrite and loop forever —
                # clear it on age or on "not open", never reset the clock.
                if time.time() - INFLIGHT["at"] > 90 or infl not in open_symbols():
                    INFLIGHT["sym"] = None
                else:
                    _write(infl)
                    continue
            if INFLIGHT["sym"] is None and cur:
                INFLIGHT["sym"] = cur
                INFLIGHT["at"] = time.time()
            if INFLIGHT["sym"] is None and QUEUE:
                nxt = QUEUE.popleft()
                if nxt in open_symbols():
                    _write(nxt)
                    INFLIGHT["sym"] = nxt
                    INFLIGHT["at"] = time.time()


class H(BaseHTTPRequestHandler):
    def _reply(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def do_GET(self):
        sym = ""
        try:
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            sym = (q.get("symbol") or [""])[0].upper().strip()
        except Exception:
            pass
        with LOCK:
            out = {"ok": True, "service": "seat-close", "queued": len(QUEUE),
                   "inflight": INFLIGHT["sym"], "inflightAll": sorted(INFLIGHT_SET)}
            if sym and sym in RESULTS:
                out["result"] = RESULTS[sym]
        self._reply(200, out)

    def do_POST(self):
        try:
            ln = int(self.headers.get("Content-Length") or 0)
            if not (1 <= ln <= 2048):
                raise ValueError("bad length")
            body = json.loads(self.rfile.read(ln))
            sym = str(body.get("symbol") or "").upper().strip()
            if not sym or not SYM_RE.match(sym):
                raise ValueError("bad symbol")
            with LOCK:
                first = sym not in INFLIGHT_SET
                if first:
                    INFLIGHT_SET.add(sym)
            if not first:
                self._reply(202, {"ok": True, "symbol": sym, "mode": "already-closing"})
                return
            threading.Thread(target=_run_close, args=(sym,), daemon=True).start()
            self._reply(202, {"ok": True, "symbol": sym, "mode": "closing"})
        except Exception as e:
            self._reply(400, {"ok": False, "err": str(e)[:120]})

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    threading.Thread(target=_drainer, daemon=True).start()
    srv = ThreadingHTTPServer(("127.0.0.1", 8791), H)
    print("[seat-close] listening on 127.0.0.1:8791", flush=True)
    srv.serve_forever()
