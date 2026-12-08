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
LIST = "/opt/sentinel/scripts/list-demo-positions.mjs"
FREEZE = STATE / "close-all.json"
RESULT = STATE / "close-all-result.json"
RESET_LOCK = STATE / "reset.lock"
FREEZE_MS = 180_000
CLOSE_ALL_ACTIVE = False
LOCK = threading.Lock()
QUEUE = deque()
INFLIGHT = {"sym": None, "at": 0.0}
INFLIGHT_SET = set()
RESULTS = {}
# ---- operator controls (dashboard buttons) ----
# one JSON store the demo exec reads every ~5s; this intake is the only
# writer, so a stale click can never rewrite another click's state.
CTL = STATE / "operator-controls.json"
CTL_DEFAULTS = {"mode": "mixed", "sensitivity": 50, "sizeMult": 1}
CTL_MODES = {"longs-only", "shorts-only", "mixed", "hedge-long", "hedge-short"}
SCALE = "/opt/sentinel/scripts/seat-scale.mjs"
ENTER = "/opt/sentinel/scripts/seat-enter.mjs"
SYM_RE = re.compile(r"^[A-Z0-9]{2,24}(USDT)?(:BG)?$")

LEDGERS = [
    API / "live-ledger.demo-bybit.json",
    API / "live-ledger.demo.json",
    API / "live-ledger.json",
    API / "wealth-live.json",
]

# the book a queue entry belongs to: the exec loops are lane-scoped, so an
# entry without a lane can be searched by the wrong loop, found missing and
# acked away before the right lane ever sees it.
LANES = {
    # live books first: a symbol held on both a live and a demo book must
    # close the real-money seat, never the demo copy
    API / "wealth-live.json": "live-bitget",
    API / "live-ledger.json": "live-bybit",
    API / "live-ledger.demo-bybit.json": "demo-bybit",
    API / "live-ledger.demo.json": "demo-bitget",
}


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


def lane_of(sym):
    want = str(sym).upper().replace(":BG", "")
    for f, lane in LANES.items():
        try:
            for s in _syms_of(json.loads(f.read_text())):
                if str(s).upper().replace(":BG", "") == want:
                    return lane
        except Exception:
            pass
    # :BG seats exist only in the status.json venue pull — no ledger ever
    # lists them, so without this a Bitget demo close queues lane=None and
    # falls back to "any loop may try"
    try:
        for p in ((json.loads((STATE / "status.json").read_text()).get("demo") or {}).get("positions") or []):
            s = str(p.get("sym") or p.get("symbol") or "").upper()
            if s.endswith(":BG") and s[:-3] == want:
                return "demo-bitget"
    except Exception:
        pass
    return None


def _write(sym, lane=None):
    CLOSE.write_text(json.dumps({
        "symbol": sym,
        "lane": lane or lane_of(sym),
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


# "live" is the dashboard live-card hint (live books only): dropping it
# made every live close blind-probe all books again.
LANE_IDS = {"live", "live-bitget", "live-bybit", "demo-bybit", "demo-bitget"}
# per-click token: RESULTS[sym] keeps the LAST verdict, so a second click on
# the same symbol used to read the first click's "closed" answer while the
# new close was still running (or after it failed). The page only accepts a
# verdict that carries its own token.
NONCE_RE = re.compile(r"^[A-Za-z0-9:._-]{1,64}$")


def _run_close(sym, lane=None, nonce=None):
    verdict = {"ok": False, "symbol": sym, "err": "close did not run"}
    # the lane is the dashboard's own hint: one venue call, not four blind
    # probes (measured 2026-12-05: 28.8s without the hint, 6.7s with it).
    cmd = ["node", DIRECT, sym]
    if lane in LANE_IDS:
        cmd.append(lane)
    try:
        r = subprocess.run(cmd, timeout=35,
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
            RESULTS[sym] = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                            **verdict}
            if nonce:
                RESULTS[sym]["nonce"] = nonce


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


def _ctl_read():
    try:
        d = json.loads(CTL.read_text())
        if not isinstance(d, dict):
            d = {}
    except Exception:
        d = {}
    out = dict(CTL_DEFAULTS)
    for k in CTL_DEFAULTS:
        if k in d:
            out[k] = d[k]
    out["updatedAt"] = d.get("updatedAt")
    if out["mode"] not in CTL_MODES:
        out["mode"] = CTL_DEFAULTS["mode"]
    try:
        out["sensitivity"] = max(1, min(100, int(out["sensitivity"])))
    except Exception:
        out["sensitivity"] = CTL_DEFAULTS["sensitivity"]
    if out["sizeMult"] not in (1, 2, 3):
        out["sizeMult"] = 1
    return out


def _ctl_write(patch):
    cur = _ctl_read()
    for k in CTL_DEFAULTS:
        if k in patch:
            cur[k] = patch[k]
    cur["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    tmp = CTL.with_suffix(".tmp")
    tmp.write_text(json.dumps(cur))
    tmp.replace(CTL)
    return cur


def _write_close_freeze(active, seats=None, until=0, extra=None):
    payload = {
        "active": bool(active),
        "ts": int(time.time() * 1000),
        "until": int(until or 0),
        "seats": seats or [],
        "by": "seat-close",
    }
    if extra:
        payload.update(extra)
    try:
        tmp = Path(str(FREEZE) + ".tmp")
        tmp.write_text(json.dumps(payload))
        tmp.replace(FREEZE)
    except Exception:
        pass


def _demo_seats():
    """Exchange truth, not the status snapshot: ask the demo venues directly."""
    try:
        r = subprocess.run(["node", LIST], timeout=20, capture_output=True, text=True)
        lines = (r.stdout or "").strip().splitlines()
        if not lines:
            raise RuntimeError((r.stderr or "venue read returned no output")[:160])
        data = json.loads(lines[-1])
        if not data.get("ok"):
            raise RuntimeError("; ".join(data.get("errors") or [])[:160] or "venue read failed")
        seats = []
        for row in data.get("seats") or []:
            sym = str(row.get("symbol") or "").upper().strip()
            lane = str(row.get("lane") or "demo-bybit")
            if sym and lane in ("demo-bybit", "demo-bitget") and (sym, lane) not in seats:
                seats.append((sym, lane))
        return seats, None
    except Exception as e:
        return [], str(e)[:160]


def _verify_close_all(requested):
    """Close again if needed, then prove the exchange is flat before unfreezing."""
    global CLOSE_ALL_ACTIVE
    remaining = list(requested)
    errors = []
    attempts = 0
    try:
        for attempt in range(1, 10):
            attempts = attempt
            time.sleep(2.0 if attempt == 1 else 2.5)
            with LOCK:
                busy = bool(INFLIGHT_SET)
            if busy:
                continue
            seats, err = _demo_seats()
            if err:
                errors.append(err)
                continue
            if not seats:
                remaining = []
                break
            remaining = [s for s, _ in seats]
            for s, lane in seats:
                with LOCK:
                    if s in INFLIGHT_SET:
                        continue
                    INFLIGHT_SET.add(s)
                _run_close(s, lane, "verify-" + s.replace(":", "_"))
        seats, err = _demo_seats()
        if err:
            errors.append(err)
        else:
            remaining = [s for s, _ in seats]
        flat = not remaining and not err
        result = {
            "ok": flat,
            "flat": flat,
            "requested": [s for s, _ in requested],
            "remaining": [s for s, _ in remaining],
            "attempts": attempts,
            "errors": errors[-5:],
            "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        try:
            RESULT.write_text(json.dumps(result))
        except Exception:
            pass
        _write_close_freeze(
            not flat,
            [s for s, _ in remaining],
            (int(time.time() * 1000) + 60_000) if not flat else 0,
            {"result": result},
        )
    finally:
        with LOCK:
            CLOSE_ALL_ACTIVE = False


def _spawn_close_all():
    global CLOSE_ALL_ACTIVE
    try:
        rl = json.loads(RESET_LOCK.read_text())
        if rl.get("active") and int(time.time() * 1000) < int(rl.get("until") or 0):
            return {"ok": False, "err": "round reset in progress — wait for it to finish", "closing": []}
    except Exception:
        pass
    with LOCK:
        if CLOSE_ALL_ACTIVE:
            return {"ok": False, "err": "close-all already running", "closing": []}
        CLOSE_ALL_ACTIVE = True
    until = int(time.time() * 1000) + FREEZE_MS
    # Freeze before the venue read: an entry must not slip in between the
    # position snapshot and the close workers. If the read fails we stay frozen
    # (fail closed) rather than declaring a book flat we could not see.
    _write_close_freeze(True, [], until, {"phase": "querying"})
    try:
        rl = json.loads(RESET_LOCK.read_text())
        if rl.get("active") and int(time.time() * 1000) < int(rl.get("until") or 0):
            with LOCK:
                CLOSE_ALL_ACTIVE = False
            _write_close_freeze(False, [], 0, {"result": {"ok": False, "flat": False,
                "errors": ["round reset in progress"], "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}})
            return {"ok": False, "err": "round reset in progress — wait for it to finish", "closing": []}
    except Exception:
        pass
    seats, err = _demo_seats()
    if err:
        with LOCK:
            CLOSE_ALL_ACTIVE = False
        try:
            RESULT.write_text(json.dumps({
                "ok": False, "flat": False, "pending": False,
                "requested": [], "remaining": [], "attempts": 0,
                "errors": [err], "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            }))
        except Exception:
            pass
        return {"ok": False, "err": "venue positions unavailable: " + err, "closing": []}
    if not seats:
        # Still run the verifier briefly: an entry can land between the snapshot
        # and the clear, and the freeze must cover that gap.
        try:
            RESULT.write_text(json.dumps({
                "ok": False, "flat": False, "pending": True,
                "requested": [], "remaining": [], "attempts": 0, "errors": [],
                "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            }))
        except Exception:
            pass
        threading.Thread(target=_verify_close_all, args=([],), daemon=True).start()
        return {"ok": True, "closing": [], "freezeUntilMs": until, "verify": "running"}
    _write_close_freeze(True, [s for s, _ in seats], until)
    try:
        RESULT.write_text(json.dumps({
            "ok": False, "flat": False, "pending": True,
            "requested": [s for s, _ in seats],
            "remaining": [s for s, _ in seats],
            "attempts": 0, "errors": [],
            "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }))
    except Exception:
        pass
    for s, lane in seats:
        with LOCK:
            if s in INFLIGHT_SET:
                continue
            INFLIGHT_SET.add(s)
        threading.Thread(target=_run_close,
                         args=(s, lane, "bulk-" + s.replace(":", "_")),
                         daemon=True).start()
    threading.Thread(target=_verify_close_all, args=(seats,), daemon=True).start()
    return {"ok": True, "closing": [s for s, _ in seats], "freezeUntilMs": until, "verify": "running"}


def _scale(side, pct):
    try:
        r = subprocess.run(["node", SCALE, side, str(pct)], timeout=180,
                           capture_output=True, text=True)
    except Exception as e:
        return {"ok": False, "err": str(e)[:120], "results": []}
    results = []
    for ln in (r.stdout or "").strip().splitlines():
        try:
            results.append(json.loads(ln))
        except Exception:
            pass
    return {"ok": True, "results": results,
            "err": None if results else (r.stderr or "")[:200]}


def _enter(sym, side):
    """INSTANT ENTER (demo only) — one market order + stop on the seat lane.
    The script prints one JSON verdict line; a silent crash is reported as a
    refusal, never as a success."""
    try:
        r = subprocess.run(["node", ENTER, sym, side], timeout=90,
                           capture_output=True, text=True)
    except Exception as e:
        return {"ok": False, "err": str(e)[:120]}
    for ln in (r.stdout or "").strip().splitlines():
        try:
            return json.loads(ln)
        except Exception:
            pass
    return {"ok": False, "err": ((r.stderr or "").strip() or "no verdict")[:200]}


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
        path = urllib.parse.urlparse(self.path).path
        if path == "/control":
            self._reply(200, {"ok": True, "service": "control", "controls": _ctl_read()})
            return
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
        path = urllib.parse.urlparse(self.path).path
        if path in ("/control", "/seat-close"):
            origin = self.headers.get("Origin")
            if origin and urllib.parse.urlparse(origin).netloc != (self.headers.get("Host") or ""):
                self._reply(403, {"ok": False, "err": "cross-origin write refused"})
                return
        if path == "/control":
            try:
                ln = int(self.headers.get("Content-Length") or 0)
                if not (1 <= ln <= 2048):
                    raise ValueError("bad length")
                body = json.loads(self.rfile.read(ln))
                act = str(body.get("action") or "").strip().lower()
                if act == "mode":
                    v = str(body.get("value") or "").lower()
                    if v not in CTL_MODES:
                        raise ValueError("bad mode")
                    self._reply(200, {"ok": True, "controls": _ctl_write({"mode": v})})
                    return
                if act == "sensitivity":
                    v = int(body.get("value"))
                    if not (1 <= v <= 100):
                        raise ValueError("sensitivity 1..100")
                    self._reply(200, {"ok": True, "controls": _ctl_write({"sensitivity": v})})
                    return
                if act == "size":
                    v = int(body.get("value"))
                    if v not in (1, 2, 3):
                        raise ValueError("size 1|2|3")
                    self._reply(200, {"ok": True, "controls": _ctl_write({"sizeMult": v})})
                    return
                if act == "close-all":
                    self._reply(200, _spawn_close_all())
                    return
                if act == "scale":
                    side = str(body.get("side") or "").lower()
                    pct = int(body.get("pct") or 0)
                    if side not in ("buy", "sell") or pct not in (25, 50, 75):
                        raise ValueError("scale sell|buy 25|50|75")
                    self._reply(200, _scale(side, pct))
                    return
                if act == "enter":
                    sym = str(body.get("symbol") or "").upper().strip()
                    side = str(body.get("side") or "").lower()
                    if side not in ("long", "short"):
                        raise ValueError("enter symbol long|short")
                    if not sym or not sym.replace(":BG", "").isalnum() or not (2 <= len(sym.replace(":BG", "")) <= 20):
                        raise ValueError("enter symbol long|short")
                    if sym.endswith(":BG"):
                        raise ValueError("instant enter is bybit-demo only")
                    self._reply(200, {"ok": True, "enter": _enter(sym, side)})
                    return
                raise ValueError("bad action")
            except Exception as e:
                self._reply(400, {"ok": False, "err": str(e)[:120]})
                return
        try:
            ln = int(self.headers.get("Content-Length") or 0)
            if not (1 <= ln <= 2048):
                raise ValueError("bad length")
            body = json.loads(self.rfile.read(ln))
            if body.get("action") is not None:
                raise ValueError("action is not accepted on /seat-close; enter posts to /control")
            sym = str(body.get("symbol") or "").upper().strip()
            if not sym or not SYM_RE.match(sym):
                raise ValueError("bad symbol")
            # the card knows its own book: the dashboard sends the lane id,
            # so one venue call closes the seat (four blind probes took 28.8s)
            lane = str(body.get("lane") or "").strip().lower()
            if lane not in LANE_IDS:
                lane = None
            nonce = str(body.get("nonce") or "").strip()
            if not NONCE_RE.match(nonce):
                nonce = None
            with LOCK:
                first = sym not in INFLIGHT_SET
                if first:
                    INFLIGHT_SET.add(sym)
            if not first:
                self._reply(202, {"ok": True, "symbol": sym, "mode": "already-closing"})
                return
            threading.Thread(target=_run_close, args=(sym, lane, nonce), daemon=True).start()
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
