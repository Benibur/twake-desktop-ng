#!/usr/bin/env python3
"""Web part of the « VM Twake Desktop » dashboard (infra/vm-dashboard/README.md). Stdlib only.

Runs in a container that holds NO Docker socket, NO SSH key, NO secret. It only:
- serves the static UI (static/) and the files the host-side runner writes into $VMDASH_STATUS (read-only mount):
  status.json, actions.json, shots/<vm>.png;
- turns a POST /api/action {vm, action, force} into an action request file in $VMDASH_SPOOL (the only writable
  mount): fixed action names and VMs from actions.json, no free-form argument; the runner validates it again.
Reached only through dev-hub's Caddy (import sso: Authelia + TOTP), on a Docker network shared with Caddy alone
(dev-hub_trusted), so the Remote-User header it trusts can only come from Caddy. Actions are reserved to the users
of $VMDASH_ADMINS (default "ben"); every other authenticated user gets a read-only dashboard.
"""
import collections
import json
import os
import re
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
STATUS = os.environ.get("VMDASH_STATUS", "/data")
SPOOL = os.environ.get("VMDASH_SPOOL", "/spool")
ADMINS = {u.strip() for u in os.environ.get("VMDASH_ADMINS", "ben").split(",") if u.strip()}
ORIGIN = os.environ.get("VMDASH_ORIGIN", "https://vms.tdesk.dev.sonadresse.com")
PORT = int(os.environ.get("VMDASH_PORT", "8080"))
BIND = os.environ.get("VMDASH_BIND", "0.0.0.0")
RATE_WINDOW, RATE_MAX, SPOOL_MAX = 60, 10, 8

with open(os.path.join(HERE, "actions.json"), encoding="utf-8") as f:
    SPEC = json.load(f)
STATIC = {"/": ("index.html", "text/html; charset=utf-8"), "/app.js": ("app.js", "text/javascript; charset=utf-8"),
          "/style.css": ("style.css", "text/css; charset=utf-8")}
USER_RE = re.compile(r"^[A-Za-z0-9._@-]{1,64}$")
SHOT_RE = re.compile(r"^/shots/(ubuntu|fedora|windows)\.png$")
_rate = collections.defaultdict(collections.deque)
_rate_lock = threading.Lock()


def read_json(name, default):
    try:
        with open(os.path.join(STATUS, name), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


class Handler(BaseHTTPRequestHandler):
    server_version = "vmdash"
    sys_version = ""

    def log_message(self, fmt, *args):  # one line per request, with the Authelia user
        print(f"{self.log_date_time_string()} {self.user() or '-'} {fmt % args}", flush=True)

    def user(self):
        u = self.headers.get("Remote-User", "")
        return u if USER_RE.match(u) else None

    def send(self, code, body=b"", ctype="application/json; charset=utf-8", extra=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
                         "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        user = self.user()
        if not user:  # never reached through Caddy without an Authelia session
            return self.send(401, {"error": "non authentifié"})
        path = self.path.split("?", 1)[0]
        if path in STATIC:
            name, ctype = STATIC[path]
            with open(os.path.join(HERE, "static", name), "rb") as f:
                return self.send(200, f.read(), ctype)
        if path == "/api/status":
            return self.send(200, {
                "me": {"user": user, "can_act": user in ADMINS},
                "spec": SPEC, "status": read_json("status.json", {}), "actions": read_json("actions.json", {"actions": []}),
                "pending": len([n for n in os.listdir(SPOOL) if n.endswith(".json")]) if os.path.isdir(SPOOL) else 0})
        m = SHOT_RE.match(path)
        if m:
            try:
                with open(os.path.join(STATUS, "shots", f"{m.group(1)}.png"), "rb") as f:
                    return self.send(200, f.read(), "image/png")
            except OSError:
                return self.send(404, {"error": "pas de capture"})
        return self.send(404, {"error": "introuvable"})

    def do_POST(self):
        user = self.user()
        if not user:
            return self.send(401, {"error": "non authentifié"})
        if self.path != "/api/action":
            return self.send(404, {"error": "introuvable"})
        if user not in ADMINS:
            return self.send(403, {"error": "actions réservées aux administrateurs du tableau de bord"})
        # CSRF: same-origin fetch only (custom header + JSON body need a CORS preflight we never grant).
        origin = self.headers.get("Origin")
        if self.headers.get("X-Requested-With") != "vmdash" or (origin is not None and origin != ORIGIN):
            return self.send(403, {"error": "origine refusée"})
        if not self.headers.get("Content-Type", "").startswith("application/json"):
            return self.send(415, {"error": "JSON attendu"})
        try:
            n = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            n = -1
        if not 0 < n <= 512:
            return self.send(413, {"error": "requête trop grande"})
        try:
            req = json.loads(self.rfile.read(n))
        except ValueError:
            return self.send(400, {"error": "JSON invalide"})
        err = validate(req)
        if err:
            return self.send(400, {"error": err})
        now = time.time()
        with _rate_lock:
            q = _rate[user]
            while q and now - q[0] > RATE_WINDOW:
                q.popleft()
            if len(q) >= RATE_MAX:
                return self.send(429, {"error": "trop d'actions, réessayer dans une minute"})
            pending = [x for x in os.listdir(SPOOL) if x.endswith(".json")]
            if len(pending) >= SPOOL_MAX:
                return self.send(503, {"error": "le runner ne suit pas (actions en attente) : réessayer plus tard"})
            q.append(now)
        rid = f"{time.time_ns()}-{secrets.token_hex(4)}"
        data = {"id": rid, "vm": req["vm"], "action": req["action"], "force": bool(req.get("force", False)),
                "user": user, "at": int(now)}
        tmp = os.path.join(SPOOL, f".{rid}.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f)
        os.rename(tmp, os.path.join(SPOOL, f"{rid}.json"))
        return self.send(202, {"id": rid})


def validate(req):
    if not isinstance(req, dict) or not set(req) <= {"vm", "action", "force"}:
        return "champs attendus : vm, action, force"
    if req.get("vm") not in SPEC["vms"]:
        return "VM inconnue"
    a = SPEC["actions"].get(req.get("action")) if isinstance(req.get("action"), str) else None
    if not a or req["vm"] not in a["vms"]:
        return "action inconnue pour cette VM"
    if "force" in req and not isinstance(req["force"], bool):
        return "force : booléen attendu"
    return None


def main():
    srv = ThreadingHTTPServer((BIND, PORT), Handler)
    print(f"vmdash on {BIND}:{PORT}, admins {sorted(ADMINS)}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
