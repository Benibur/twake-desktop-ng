#!/usr/bin/env python3
"""Sync engine edge cases (docs/tests/catalogue.md, « EDGE-* »), against the real test stack.

Runs INSIDE tdesk-e2e:22.04 (FUSE, NET_ADMIN, SYS_ADMIN), started by `ONLY=edge tests/core/run.sh`,
against the dedicated EMPTY instance "edge" (`bin/stack reset edge`): nothing else uses it, so the
suite may trash, purge and revoke freely. Stdlib only.

Each scenario is a function registered with @scenario(id, risk, title, tags, xfail=None):
  - id      EDGE-<AREA>-<NN>, stable (referenced by the catalogue and by bug ids);
  - risk    risk area of the catalogue's matrix (moves, conflicts, data-loss, names, offline, crash,
            perf, disk, auth, types, meta, drives);
  - tags    free tags: "slow", "net" (cuts the network), "restart" (restarts the service), ...
  - xfail   "BUG-EDGE-<n>: <one line>" when the scenario documents a known bug or gap: a failure is
            reported XFAIL (not counted), a pass XPASS (remove the mark!).
Each scenario works in its own folder /<run>/<id> (created in the mount before it starts).

The service runs with --poll 0 --no-realtime: it only talks to the server when something wakes it
up (a local change, resume, the network coming back). A scenario makes the two sides diverge with
pause → local changes + server changes (helper API, "another client") → resume.

Env: EDGE_ONLY=EDGE-MV-01,EDGE-DL   run only these ids (prefix match)
     EDGE_KEEP=1                    keep the run folder on the server
Inputs (/out, from run.sh): token-edge.json and token-edge2.json (two OAuth accounts of "edge", the
service's), token-edge-api.json (the helper's own client); for the shared drive scenarios (EDGE-SD-*):
edge-drives.json (drives owned by the instance "edge2", shared with edge read-write, fresh for the run:
tests/core/edge_drives.py) and token-edge-owner.json (edge2's client). Output: PASS/FAIL/XFAIL/XPASS
lines, /out/edge-results.json, /out/e-mount*.log.
"""
import base64
import contextlib
import errno
import hashlib
import http.client
import http.server
import json
import os
import re
import signal
import socket
import sqlite3
import stat
import ssl
import subprocess
import sys
import threading
import time
import traceback
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

OUT = "/out"
TOK, TOK2, TOK_API = f"{OUT}/token-edge.json", f"{OUT}/token-edge2.json", f"{OUT}/token-edge-api.json"
# Account allowed to watch io.cozy.sharings in realtime (P6 b). New installs have the full scope `*`, which the CLI
# cannot give an uncertified client (e-mail code, ADR 025): io.cozy.sharings:GET grants the same subscription.
TOK_FULL = f"{OUT}/token-edge-full.json"
DATA, CACHE = "/tmp/e-data", "/tmp/e-cache"  # tmpfs mounts (size-limited: disk-full scenarios)
MNT = "/mnt/twake-e"
ROOT_ID = "io.cozy.files.root-dir"


# ------------------------------------------------------------------------------------------ server
class Api:
    """The platform seen by "another client" (its own OAuth client)."""

    def __init__(self, token_file):
        t = json.load(open(token_file))
        self.base, self.token = t["instance"].rstrip("/"), t["access_token"]

    def call(self, method, path, body=None, headers=None, token=None):
        h = {"Authorization": "Bearer " + (token or self.token), "Accept": "application/vnd.api+json"}
        h.update(headers or {})
        req = urllib.request.Request(self.base + path, data=body, method=method, headers=h)
        with urllib.request.urlopen(req, timeout=60) as r:
            data = r.read()
            if data and "json" in r.headers.get("Content-Type", ""):
                return json.loads(data)
            return data

    def doc(self, fid):
        return self.call("GET", "/files/" + fid)["data"]

    def meta(self, path):
        """{id, rev, type, md5, size, dir_id, executable} of a path (outside the trash), or None."""
        try:
            d = self.call("GET", "/files/metadata?Path=" + urllib.parse.quote(path))["data"]
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            raise
        a = d["attributes"]
        if a.get("trashed"):
            return None
        return {"id": d["id"], "rev": d["meta"]["rev"], "type": a["type"], "md5": a.get("md5sum"),
                "size": int(a.get("size") or 0), "dir_id": a.get("dir_id"),
                "executable": bool(a.get("executable"))}

    def info(self, fid):
        """{name, dir_id, trashed, md5, path} of an id, or None when destroyed."""
        try:
            d = self.doc(fid)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            raise
        a = d["attributes"]
        return {"name": a.get("name"), "dir_id": a.get("dir_id"), "md5": a.get("md5sum"),
                "trashed": bool(a.get("trashed")) or (a.get("path") or "").startswith("/.cozy_trash"),
                "path": a.get("path"), "type": a.get("type")}

    def children(self, dir_id):
        url, out = "/files/" + dir_id + "?page%5Blimit%5D=1000", []
        while url:
            r = self.call("GET", url)
            out += [i for i in r.get("included", []) if not i["attributes"].get("trashed")]
            url = (r.get("links") or {}).get("next")
        return out

    def ls(self, path):
        m = self.meta(path)
        return sorted(i["attributes"]["name"] for i in self.children(m["id"])) if m else None

    def tree(self, dir_id, prefix=""):
        """{relative path: (type, id, md5)} below a folder."""
        out = {}
        for i in self.children(dir_id):
            a = i["attributes"]
            p = prefix + "/" + a["name"]
            out[p] = (a["type"], i["id"], a.get("md5sum"))
            if a["type"] == "directory":
                out.update(self.tree(i["id"], p))
        return out

    def mkdir(self, parent_id, name):
        q = "?Type=directory&Name=" + urllib.parse.quote(name)
        return self.call("POST", "/files/" + parent_id + q)["data"]["id"]

    def create(self, parent_id, name, data):
        data = data.encode() if isinstance(data, str) else data
        md5 = base64.b64encode(hashlib.md5(data).digest()).decode()
        q = "?Type=file&Name=" + urllib.parse.quote(name)
        return self.call("POST", "/files/" + parent_id + q, data,
                         {"Content-MD5": md5, "Content-Type": "application/octet-stream"})["data"]["id"]

    def put(self, fid, data):
        data = data.encode() if isinstance(data, str) else data
        md5 = base64.b64encode(hashlib.md5(data).digest()).decode()
        rev = self.doc(fid)["meta"]["rev"]
        self.call("PUT", "/files/" + fid, data,
                  {"Content-MD5": md5, "If-Match": rev, "Content-Type": "application/octet-stream"})

    def patch(self, fid, **attrs):
        rev = self.doc(fid)["meta"]["rev"]
        body = json.dumps({"data": {"type": "io.cozy.files", "id": fid, "attributes": attrs}}).encode()
        self.call("PATCH", "/files/" + fid, body, {"If-Match": rev, "Content-Type": "application/vnd.api+json"})

    def content(self, fid):
        return self.call("GET", "/files/download/" + fid)

    def trash(self, fid):
        self.call("DELETE", "/files/" + fid)

    def destroy(self, fid):
        self.trash(fid)
        self.call("DELETE", "/files/trash/" + fid)

    def trash_names(self):
        r = self.call("GET", "/files/trash?page%5Blimit%5D=1000")
        return sorted(i["attributes"]["name"] for i in r.get("data", []))

    def empty_trash(self):
        try:
            self.call("DELETE", "/files/trash")
        except urllib.error.HTTPError:
            pass

    def revoke_client(self, token_file):
        """Unregister the OAuth client of an account file (what « Disconnect this device » does on
        the platform's side): its access and refresh tokens stop working."""
        t = json.load(open(token_file))
        self.call("DELETE", "/auth/register/" + t["client_id"], token=t["registration_access_token"])


def md5b64(data):
    return base64.b64encode(hashlib.md5(data).digest()).decode()


# ----------------------------------------------------------------------------------------- service
class Service:
    def __init__(self):
        self.proc, self.n, self.token = None, 0, TOK
        self.data, self.cache = DATA, CACHE  # another pair for the proxied service (ER-02/03)

    @property
    def sock(self):
        return f"{self.data}/twake-sync.sock"

    def start(self, token=None, extra=(), realtime=False, umask=None):
        self.token = token or self.token
        self.n += 1
        self.log = f"{OUT}/e-mount-{self.n}.log"
        if os.path.exists(self.sock):  # left by a killed service
            os.unlink(self.sock)
        env = dict(os.environ, TWAKE_TOKEN_FILE=self.token)
        self.proc = subprocess.Popen(
            ["twake-sync", "--data-dir", self.data, "--cache-dir", self.cache, "mount", MNT, "--poll", "0",
             *([] if realtime else ["--no-realtime"]), *extra], stdout=open(self.log, "w"), stderr=subprocess.STDOUT, env=env,
            preexec_fn=(lambda: os.umask(umask)) if umask is not None else None)
        for _ in range(100):
            if os.path.ismount(MNT) and os.path.exists(self.sock):
                return
            time.sleep(0.1)
        raise RuntimeError("mount did not come up, see " + self.log)

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.send_signal(signal.SIGTERM)
            try:
                self.proc.wait(30)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
        self._unmount()

    def kill9(self):
        self.proc.send_signal(signal.SIGKILL)
        self.proc.wait()
        self._unmount()

    def _unmount(self):
        # Also after a crash: a dead FUSE mount is not reported by ismount (ENOTCONN).
        subprocess.run(["fusermount3", "-u", "-z", MNT], capture_output=True)

    def alive(self):
        return self.proc is not None and self.proc.poll() is None

    def rpc(self, method, params=None):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(30)
        s.connect(self.sock)
        f = s.makefile("rwb")
        f.write((json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}) + "\n").encode())
        f.flush()
        r = json.loads(f.readline())
        s.close()
        if "error" in r:
            raise RuntimeError(f"rpc {method}: {r['error']}")
        return r["result"]

    def status(self):
        try:
            return json.load(open(f"{self.data}/status.json"))
        except (OSError, ValueError):
            return {}

    def settle(self, timeout=30):
        """Up to date with an empty queue, in a status written after now."""
        t0 = time.time()
        while time.time() - t0 < timeout:
            s = self.status()
            if s.get("state") == "up_to_date" and s.get("pending_ops") == 0 and s.get("at", 0) > t0:
                return True
            time.sleep(0.25)
        return False

    def kick(self):
        """Wake the engine up (pull, plan, push) with a local change that cancels itself."""
        p = os.path.join(MNT, RUN, f".kick-{time.time_ns()}")
        open(p, "w").close()
        os.unlink(p)

    def pause(self):
        self.rpc("pause")

    def resume(self):
        self.rpc("resume")

    def ops(self, all_=True):
        r = subprocess.run(["twake-sync", "--data-dir", self.data, "ops"] + (["--all"] if all_ else []),
                           capture_output=True, text=True)
        return [json.loads(x) for x in r.stdout.splitlines() if x.strip()]

    def dump(self):
        r = subprocess.run(["twake-sync", "--data-dir", self.data, "dump"], capture_output=True, text=True)
        return json.loads(r.stdout)["entries"]

    def activity(self, limit=50):
        return self.rpc("activity", {"limit": limit})


def xattr(path, name):
    try:
        return os.getxattr(path, "user.twake." + name).decode()
    except OSError:
        return None


def wf(path, data):
    with open(path, "wb") as f:
        f.write(data.encode() if isinstance(data, str) else data)


def rf(path):
    with open(path, "rb") as f:
        return f.read().decode(errors="replace")


def net(up):
    subprocess.run(["ip", "link", "set", "eth0", "up" if up else "down"], check=True)
    if up and DEFAULT_ROUTE:
        subprocess.run(["ip", "route", "replace", *DEFAULT_ROUTE.split()], capture_output=True)


# ------------------------------------------------------------------------- server fault injection
class FaultProxy:
    """Plain HTTP proxy on 127.0.0.1 in front of the instance (https), which answers chosen
    requests with a server error instead of forwarding them (5xx, 429, Retry-After): the test
    stack itself is not modified. Used by a second service (own data dir) whose account file
    points at the proxy, see proxied()."""

    def __init__(self, upstream):
        u = urllib.parse.urlparse(upstream)
        self.host, self.port = u.hostname, u.port or 443
        self.rules, self.injected, self.lock = [], [], threading.Lock()
        proxy = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def _body(self):
                if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
                    out = b""
                    while True:
                        n = int(self.rfile.readline().strip() or b"0", 16)
                        if n == 0:
                            self.rfile.readline()
                            return out
                        out += self.rfile.read(n)
                        self.rfile.readline()
                n = int(self.headers.get("Content-Length") or 0)
                return self.rfile.read(n) if n else None

            def _reply(self, status, headers, data):
                self.send_response(status)
                for k, v in headers:
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _any(self):
                body = self._body()
                rule = proxy.match(self.command, self.path)
                eh = [("Content-Type", "application/vnd.api+json")]
                err = b""
                if rule:
                    if rule.get("retry_after") is not None:
                        eh.append(("Retry-After", str(rule["retry_after"])))
                    err = json.dumps({"errors": [{"status": str(rule["status"]), "title": "injected by the test"}]}).encode()
                if rule and rule.get("delay"):  # held, then forwarded as usual (a request in flight)
                    time.sleep(rule["delay"])
                    rule = None
                if rule and rule.get("drop"):  # the request never reaches the server: no answer at all
                    self.close_connection = True
                    with contextlib.suppress(OSError):
                        self.connection.shutdown(socket.SHUT_RDWR)
                    return
                if rule and not rule.get("forward"):
                    return self._reply(rule["status"], eh, err)
                skip = {"host", "connection", "keep-alive", "proxy-connection", "transfer-encoding", "content-length"}
                h = {k: v for k, v in self.headers.items() if k.lower() not in skip}
                conn = http.client.HTTPSConnection(proxy.host, proxy.port, timeout=120,
                                                   context=ssl.create_default_context())
                try:
                    conn.request(self.command, self.path, body=body, headers=h)
                    r = conn.getresponse()
                    data = r.read()
                    hs = [(k, v) for k, v in r.getheaders() if k.lower() not in skip]
                finally:
                    conn.close()
                if rule and rule.get("cut"):  # the answer announces everything, then stops halfway
                    self.send_response(r.status)
                    for k, v in hs:
                        self.send_header(k, v)
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data[:len(data) // 2])
                    self.wfile.flush()
                    self.close_connection = True
                    with contextlib.suppress(OSError):
                        self.connection.shutdown(socket.SHUT_RDWR)
                    return
                if rule and rule.get("rate"):  # the answer trickles at `rate` bytes/s (a slow link)
                    self.send_response(r.status)
                    for k, v in hs:
                        self.send_header(k, v)
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    step = 64 * 1024
                    with contextlib.suppress(OSError):  # the client may go away (killed) meanwhile
                        for i in range(0, len(data), step):
                            self.wfile.write(data[i:i + step])
                            self.wfile.flush()
                            time.sleep(step / rule["rate"])
                    self.close_connection = True
                    return
                if rule:  # done by the server, but the answer is lost
                    return self._reply(rule["status"], eh, err)
                self._reply(r.status, hs, data)

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_HEAD = _any

        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.srv.daemon_threads = True
        self.url = f"http://127.0.0.1:{self.srv.server_port}"
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def cut(self, method, contains, times=1):
        """The next `times` answers to `method` requests containing `contains` are cut halfway."""
        with self.lock:
            self.rules.append({"method": method, "contains": contains, "status": 200, "times": times,
                               "retry_after": None, "forward": True, "cut": True})

    def slow(self, method, contains, rate, times=1):
        """The next `times` answers to `method` requests containing `contains` trickle at `rate` bytes/s."""
        with self.lock:
            self.rules.append({"method": method, "contains": contains, "status": 200, "times": times,
                               "retry_after": None, "forward": True, "rate": rate})

    def delay(self, method, contains, seconds, times=1):
        """The next `times` requests `method` containing `contains` are held `seconds`, then forwarded."""
        with self.lock:
            self.rules.append({"method": method, "contains": contains, "status": 0, "times": times,
                               "retry_after": None, "forward": True, "delay": seconds})

    def drop(self, method, contains, times=1):
        """The next `times` requests `method` containing `contains` get no answer (connection closed
        before forwarding): for the client, the server is out of reach."""
        with self.lock:
            self.rules.append({"method": method, "contains": contains, "status": 0, "times": times,
                               "retry_after": None, "forward": False, "drop": True})

    def fail(self, method, contains, status, times=1, retry_after=None, forward=False):
        """The next `times` requests `method` whose target contains `contains` get `status`;
        with `forward`, the request reaches the server first (its answer is replaced: the
        server did the work, the client does not know)."""
        with self.lock:
            self.rules.append({"method": method, "contains": contains, "status": status, "times": times,
                               "retry_after": retry_after, "forward": forward})

    def match(self, method, path):
        with self.lock:
            for r in self.rules:
                if r["times"] > 0 and r["method"] == method and r["contains"] in path:
                    r["times"] -= 1
                    self.injected.append((method, path, r["status"]))
                    return r
        return None

    def clear(self):
        with self.lock:
            self.rules, self.injected = [], []


@contextlib.contextmanager
def proxied():
    """Swaps the service for one that talks to the instance through PROXY (fresh data dir,
    same mount point and account), then puts the usual one back. The usual database cannot
    be reused: it is bound to the instance URL."""
    token, data, cache = SVC.token, SVC.data, SVC.cache
    SVC.stop()
    tok = json.load(open(token))
    tok["instance"] = PROXY.url
    ptok = f"{OUT}/token-edge-proxy.json"
    with open(os.open(ptok, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        json.dump(tok, f)
    SVC.data, SVC.cache = "/tmp/e-data-proxy", "/tmp/e-cache-proxy"
    subprocess.run(["rm", "-rf", SVC.data, SVC.cache])
    os.makedirs(SVC.data, mode=0o700)
    os.makedirs(SVC.cache, mode=0o700)
    try:
        SVC.start(token=ptok)
        # The first cycle may end before settle() starts watching: wait for the tree, then kick.
        wait_for(lambda: os.path.isdir(os.path.join(MNT, RUN)), 60)
        SVC.kick(); SVC.settle(60)
        yield PROXY
    finally:
        PROXY.clear()
        SVC.stop()
        SVC.data, SVC.cache = data, cache
        SVC.start(token=token)
        SVC.kick(); SVC.settle(60)


@contextlib.contextmanager
def swapped(data, cache, start=True, **kw):
    """Swaps the service for one with its own data and cache dirs (fresh: removed first, NOT created, so
    that the service creates them), same mount point and account; then puts the usual one back."""
    old = SVC.data, SVC.cache
    SVC.stop()
    subprocess.run(["rm", "-rf", data, cache])
    SVC.data, SVC.cache = data, cache
    try:
        if start:
            SVC.start(**kw)
            wait_for(lambda: os.path.isdir(os.path.join(MNT, RUN)), 60)
            SVC.kick(); SVC.settle(60)
        yield SVC
    finally:
        SVC.stop()
        SVC.data, SVC.cache = old
        SVC.start()
        SVC.kick(); SVC.settle(60)


def tc(*args):
    subprocess.run(["tc", "qdisc", *args], check=True)


def tc_clear():
    subprocess.run(["tc", "qdisc", "del", "dev", "eth0", "root"], capture_output=True)
    subprocess.run(["tc", "qdisc", "del", "dev", "eth0", "ingress"], capture_output=True)


def blackout():
    """Nothing in, nothing out (a Wi-Fi gone without the link going down): drops every packet
    both ways, the interface stays up."""
    tc_clear()
    tc("add", "dev", "eth0", "root", "netem", "loss", "100%")
    tc("add", "dev", "eth0", "handle", "ffff:", "ingress")
    subprocess.run(["tc", "filter", "add", "dev", "eth0", "parent", "ffff:", "protocol", "all", "u32", "match", "u32",
                    "0", "0", "action", "drop"], check=True)


def ingress_limit(rate):
    """Slows DOWNLOADS (incoming traffic, policed: packets over the rate are dropped); the
    qdiscs on "root" only shape what the container sends (uploads)."""
    tc("add", "dev", "eth0", "handle", "ffff:", "ingress")
    subprocess.run(["tc", "filter", "add", "dev", "eth0", "parent", "ffff:", "protocol", "all", "u32", "match", "u32",
                    "0", "0", "police", "rate", rate, "burst", "64k", "drop", "flowid", ":1"], check=True)


def wait_for(cond, timeout=20):
    t0 = time.time()
    while time.time() - t0 < timeout:
        v = cond()
        if v:
            return v
        time.sleep(0.1)
    return None


# ------------------------------------------------------------------------------------------- tests
SCENARIOS = []


def scenario(sid, risk, title, tags=(), xfail=None):
    def deco(fn):
        SCENARIOS.append({"id": sid, "risk": risk, "title": title, "tags": list(tags), "xfail": xfail, "fn": fn})
        return fn
    return deco


class Ctx:
    """What a scenario gets: its local folder, its server path and id, checks."""

    def __init__(self, sid):
        self.sid, self.checks = sid, []
        self.local = os.path.join(MNT, RUN, sid)
        self.rpath = f"/{RUN}/{sid}"

    def check(self, ok, what):
        self.checks.append((bool(ok), what))
        print(("  ok    " if ok else "  FAIL  ") + what, flush=True)
        return bool(ok)

    def p(self, *parts):
        return os.path.join(self.local, *parts)

    def r(self, *parts):
        return "/".join([self.rpath, *parts])

    def same_tree(self, what="local tree == server tree"):
        """Engine database, mount listing and server agree below the scenario folder."""
        dump = SVC.dump()
        pre = self.rpath
        db = {k[len(pre):]: (v["type"], v["id"], v["md5"]) for k, v in dump.items() if k.startswith(pre + "/")}
        srv = API.tree(self.id)
        fs = set()
        for d, dirs, files in os.walk(self.local):
            for n in dirs + files:
                fs.add(os.path.join(d, n)[len(self.local):])
        ok = db == srv and fs == set(srv)
        if not ok:
            for k in sorted(set(db) | set(srv) | fs):
                if db.get(k) != srv.get(k) or (k in fs) != (k in srv):
                    print(f"    DIFF {k!r} db={db.get(k)} server={srv.get(k)} mount={k in fs}")
        return self.check(ok, f"{what} ({len(srv)} entries)")


# ---------------------------------------------------------------- moves and renames (risk: moves)
@scenario("EDGE-MV-01", "moves", "folder renamed on both sides: the server name wins, content follows")
def mv01(t):
    os.mkdir(t.p("A")); wf(t.p("A", "f.txt"), "f")
    SVC.settle()
    aid = xattr(t.p("A"), "id")
    SVC.pause()
    os.rename(t.p("A"), t.p("A-local"))
    API.patch(aid, name="A-serveur")
    SVC.resume(); SVC.settle()
    t.check(os.path.isdir(t.p("A-serveur")) and not os.path.exists(t.p("A-local")), "local: A-serveur (server name)")
    t.check(rf(t.p("A-serveur", "f.txt")) == "f", "content inside the renamed folder")
    t.check(xattr(t.p("A-serveur"), "id") == aid, "same id")
    t.same_tree()


@scenario("EDGE-MV-02", "moves", "file moved locally into a folder trashed on the server: the folder is restored")
def mv02(t):
    wf(t.p("f.txt"), "à ranger"); os.mkdir(t.p("D")); wf(t.p("D", "x.txt"), "x")
    SVC.settle()
    did = xattr(t.p("D"), "id")
    SVC.pause()
    os.rename(t.p("f.txt"), t.p("D", "f.txt"))
    API.trash(did)
    SVC.resume(); SVC.settle(); SVC.kick(); SVC.settle()
    t.check(not API.info(did)["trashed"], "server: D restored from the trash (same id)")
    m = API.meta(t.r("D", "f.txt"))
    t.check(m and API.content(m["id"]) == "à ranger".encode(), "server: D/f.txt with its content")
    t.check(os.path.exists(t.p("D", "f.txt")), "local: D/f.txt still there")
    t.same_tree()


@scenario("EDGE-MV-03", "moves", "file edited locally while its parent folder is moved on the server")
def mv03(t):
    os.makedirs(t.p("P")); os.mkdir(t.p("Q")); wf(t.p("P", "f.txt"), "v1")
    SVC.settle()
    fid, pid, qid = xattr(t.p("P", "f.txt"), "id"), xattr(t.p("P"), "id"), xattr(t.p("Q"), "id")
    SVC.pause()
    wf(t.p("P", "f.txt"), "v2 locale")
    API.patch(pid, dir_id=qid)
    SVC.resume(); SVC.settle(); SVC.kick(); SVC.settle()
    m = API.meta(t.r("Q", "P", "f.txt"))
    t.check(m and m["id"] == fid, "server: Q/P/f.txt, same id")
    t.check(m and API.content(fid) == b"v2 locale", "server: local content sent")
    t.check(rf(t.p("Q", "P", "f.txt")) == "v2 locale" and not os.path.exists(t.p("P")), "local: moved, content kept")
    t.check(not [n for n in API.ls(t.r("Q", "P")) if "conflit" in n], "no conflict copy")
    t.same_tree()


@scenario("EDGE-MV-04", "moves", "file renamed on the server while edited locally: one file, new name, local content")
def mv04(t):
    wf(t.p("f.txt"), "v1"); SVC.settle()
    fid = xattr(t.p("f.txt"), "id")
    SVC.pause()
    wf(t.p("f.txt"), "v2 locale")
    API.patch(fid, name="g.txt")
    SVC.resume(); SVC.settle(); SVC.kick(); SVC.settle()
    t.check(API.ls(t.rpath) == ["g.txt"], f"server: only g.txt ({API.ls(t.rpath)})")
    t.check(API.content(fid) == b"v2 locale", "server: g.txt has the local content")
    t.check(sorted(os.listdir(t.local)) == ["g.txt"] and rf(t.p("g.txt")) == "v2 locale", "local: g.txt, local content")
    t.same_tree()


@scenario("EDGE-MV-05", "moves", "move a → b then create a new a (cozy-desktop move_a_to_b_and_create_a)")
def mv05(t):
    wf(t.p("a.txt"), "original"); SVC.settle()
    aid = xattr(t.p("a.txt"), "id")
    SVC.pause()
    os.rename(t.p("a.txt"), t.p("b.txt")); wf(t.p("a.txt"), "nouveau")
    SVC.resume(); SVC.settle()
    b, a = API.meta(t.r("b.txt")), API.meta(t.r("a.txt"))
    t.check(b and b["id"] == aid and API.content(aid) == b"original", "server: b.txt = the original (same id)")
    t.check(a and a["id"] != aid and API.content(a["id"]) == b"nouveau", "server: a.txt = a new file")
    t.same_tree()


# Regression test of BUG-EDGE-2 (fixed 2026-12-16: moves ordered, a cycle goes through a temporary name).
@scenario("EDGE-MV-06", "moves", "names swapped through a temporary name (a→t, b→a, t→b) while paused")
def mv06(t):
    wf(t.p("a.txt"), "A"); wf(t.p("b.txt"), "B"); SVC.settle()
    aid, bid = xattr(t.p("a.txt"), "id"), xattr(t.p("b.txt"), "id")
    SVC.pause()
    os.rename(t.p("a.txt"), t.p("t.txt")); os.rename(t.p("b.txt"), t.p("a.txt")); os.rename(t.p("t.txt"), t.p("b.txt"))
    SVC.resume(); SVC.settle()
    a, b = API.meta(t.r("a.txt")), API.meta(t.r("b.txt"))
    t.check(a and a["id"] == bid and b and b["id"] == aid, "server: ids swapped (identity follows the content)")
    t.check(API.content(bid) == b"B" and API.content(aid) == b"A", "contents untouched")
    t.check(not API.meta(t.r("t.txt")), "no leftover temporary name")
    t.check(API.ls(t.rpath) == ["a.txt", "b.txt"], f"server: no conflict copy, no swap name ({API.ls(t.rpath)})")
    t.same_tree()


@scenario("EDGE-MV-07", "moves", "folder moved a → b → c → b while paused: one move, same id")
def mv07(t):
    os.mkdir(t.p("a")); wf(t.p("a", "x.txt"), "x"); os.mkdir(t.p("dest"))
    SVC.settle()
    aid = xattr(t.p("a"), "id")
    SVC.pause()
    os.rename(t.p("a"), t.p("b")); os.rename(t.p("b"), t.p("dest", "c")); os.rename(t.p("dest", "c"), t.p("b"))
    SVC.resume(); SVC.settle()
    m = API.meta(t.r("b"))
    t.check(m and m["id"] == aid, "server: b, same id")
    t.check(API.ls(t.rpath) == ["b", "dest"] and API.ls(t.r("dest")) == [], "server: no a, no dest/c")
    t.same_tree()


@scenario("EDGE-MV-08", "moves", "parent renamed, then its child renamed, while paused (rename_subdir_after_parent)")
def mv08(t):
    os.makedirs(t.p("A", "sub")); wf(t.p("A", "sub", "x.txt"), "x"); SVC.settle()
    aid, sid = xattr(t.p("A"), "id"), xattr(t.p("A", "sub"), "id")
    SVC.pause()
    os.rename(t.p("A"), t.p("B")); os.rename(t.p("B", "sub"), t.p("B", "sub2"))
    SVC.resume(); SVC.settle()
    t.check((API.meta(t.r("B")) or {}).get("id") == aid and (API.meta(t.r("B", "sub2")) or {}).get("id") == sid,
            "server: B/sub2, same ids")
    t.same_tree()


# Regression test of BUG-EDGE-3 (fixed 2026-12-16: the planner undoes the local move of a cycle, server wins).
@scenario("EDGE-MV-09", "moves", "crossed moves: A into B locally, B into A on the server (cycle)")
def mv09(t):
    os.mkdir(t.p("A")); os.mkdir(t.p("B")); wf(t.p("A", "a.txt"), "a"); wf(t.p("B", "b.txt"), "b")
    SVC.settle()
    aid, bid = xattr(t.p("A"), "id"), xattr(t.p("B"), "id")
    SVC.pause()
    os.rename(t.p("A"), t.p("B", "A"))
    API.patch(bid, dir_id=aid)
    SVC.resume(); SVC.settle(); SVC.kick(); SVC.settle()
    ia, ib = API.info(aid), API.info(bid)
    t.check(ia and ib and not ia["trashed"] and not ib["trashed"], "server: both folders still exist")
    paths = {p for p, v in API.tree(t.id).items()}
    t.check(any(p.endswith("/a.txt") for p in paths) and any(p.endswith("/b.txt") for p in paths),
            "both files still in the scenario folder")
    t.check(SVC.status().get("state") == "up_to_date", "engine not stuck (no endless replan)")
    t.check(os.path.isdir(t.p("A", "B")) and rf(t.p("A", "a.txt")) == "a" and rf(t.p("A", "B", "b.txt")) == "b",
            "local: the server's arrangement A/B, both files readable")
    t.check("move_cancelled" in [a.get("kind") for a in SVC.activity(20)], "the undone local move is in the activity")
    t.same_tree()


def log_since(mark):
    """Service log written since `mark` (a byte offset, from log_mark())."""
    with open(SVC.log, "rb") as f:
        f.seek(mark)
        return f.read().decode(errors="replace")


def log_mark():
    return os.path.getsize(SVC.log)


@scenario("EDGE-MV-10", "moves", "file moved locally while trashed on the server: restored, then moved in the same cycle (BUG-FUZZ-1)")
def mv10(t):
    wf(t.p("f.txt"), "à déplacer"); os.mkdir(t.p("D"))
    SVC.settle()
    fid, did = xattr(t.p("f.txt"), "id"), xattr(t.p("D"), "id")
    SVC.pause()
    os.rename(t.p("f.txt"), t.p("D", "f.txt"))
    API.trash(fid)
    mark = log_mark()
    SVC.resume(); SVC.settle(); SVC.kick(); SVC.settle()
    info = API.info(fid)
    t.check(info and not info["trashed"] and info["dir_id"] == did, f"server: restored and moved into D ({info})")
    t.check(rf(t.p("D", "f.txt")) == "à déplacer", "local: D/f.txt, content kept")
    parked = [o for o in SVC.ops() if o.get("state") in ("conflict", "failed")]
    t.check(not parked, f"no move parked as a conflict ({parked})")
    # A 412 in a message, not in a timestamp (« 12:58:54.412638Z » made this check flaky).
    t.check(not re.search(r"(?<![\d.:])412(?!\d)", log_since(mark)), "the move carries the restored revision (no 412)")
    t.same_tree()


# --------------------------------------------------------------------- data loss (risk: data-loss)
# Regression test of BUG-EDGE-4 (fixed 2026-12-16: the folder comes back with the server version, in place).
@scenario("EDGE-MV-11", "data-loss", "file renamed over another while its own move is still in flight, then changed on the server: the server change is not overwritten (BUG-FUZZ-6)",
          tags=("restart",))
def mv11(t):
    yid = API.create(t.id, "y.txt", "Y version 1")
    API.create(t.id, "x.txt", "X")
    with proxied() as px:
        SVC.kick(); SVC.settle()
        rf(t.p("y.txt"))  # cached: the rename-over takes its content from the cache
        px.delay("PATCH", "/files/" + yid, 3)
        os.rename(t.p("y.txt"), t.p("z.txt"))
        t.check(wait_for(lambda: px.injected, 10), "the move of y.txt is in flight")
        os.rename(t.p("z.txt"), t.p("x.txt"))  # editor-like save over x.txt
        time.sleep(4)  # the move is answered
        API.put(yid, "Y version 2, autre poste")
        SVC.kick(); SVC.settle(); SVC.kick(); SVC.settle()
        found = {}
        for p, (typ, fid, _) in API.tree(t.id).items():
            if typ == "file":
                found[API.content(fid).decode(errors="replace")] = p
        t.check("Y version 2, autre poste" in found, f"the server change is kept ({found})")
        t.check(found.get("Y version 1", "").endswith("/x.txt"), f"x.txt holds the renamed content ({found})")
        t.check(not SVC.ops(), f"nothing left in the queue ({SVC.ops()[:2]})")
        t.same_tree()


@scenario("EDGE-DL-01", "data-loss", "folder deleted locally (rm -r) while a file inside is modified on the server")
def dl01(t):
    os.mkdir(t.p("F")); wf(t.p("F", "x.txt"), "v1"); wf(t.p("F", "y.txt"), "y"); SVC.settle()
    xid = xattr(t.p("F", "x.txt"), "id")
    SVC.pause()
    subprocess.run(["rm", "-r", t.p("F")], check=True)
    API.put(xid, "v2 serveur")
    SVC.resume(); SVC.settle(); SVC.kick(); SVC.settle()
    i = API.info(xid)
    t.check(i is not None and i["md5"] == md5b64(b"v2 serveur"), "server version of x.txt still exists")
    t.check(i is not None and not i["trashed"], "x.txt not trashed (deleted vs modified: the server version comes back)")
    t.check(os.path.exists(t.p("F", "x.txt")) and rf(t.p("F", "x.txt")) == "v2 serveur", "local: F/x.txt is back")
    t.check(API.ls(t.r("F")) == ["x.txt"], f"server: y.txt (unchanged) still deleted ({API.ls(t.r('F'))})")
    t.same_tree()


# Regression test of BUG-EDGE-6 (fixed 2026-12-16: a restore waits for the restore of its trashed ancestor).
@scenario("EDGE-DL-02", "data-loss", "file edited locally while its folder is trashed on the server: restored")
def dl02(t):
    os.mkdir(t.p("F")); wf(t.p("F", "x.txt"), "v1"); SVC.settle()
    fid, xid = xattr(t.p("F"), "id"), xattr(t.p("F", "x.txt"), "id")
    SVC.pause()
    wf(t.p("F", "x.txt"), "v2 locale")
    API.trash(fid)
    SVC.resume(); SVC.settle(); SVC.kick(); SVC.settle()
    t.check(not API.info(fid)["trashed"] and not API.info(xid)["trashed"], "server: folder and file restored")
    t.check(API.content(xid) == b"v2 locale", "server: local version sent")
    t.check(API.ls(t.rpath) == ["F"], f"server: no duplicate folder ({API.ls(t.rpath)})")
    t.same_tree()


@scenario("EDGE-DL-03", "data-loss", "file destroyed on the server (trash emptied) while edited locally: re-created")
def dl03(t):
    wf(t.p("x.txt"), "v1"); SVC.settle()
    xid = xattr(t.p("x.txt"), "id")
    SVC.pause()
    wf(t.p("x.txt"), "v2 locale")
    API.destroy(xid)
    SVC.resume(); SVC.settle(); SVC.kick(); SVC.settle()
    m = API.meta(t.r("x.txt"))
    t.check(m and API.content(m["id"]) == b"v2 locale", "server: x.txt re-created with the local version (new id)")
    t.check(rf(t.p("x.txt")) == "v2 locale", "local: content kept")
    t.same_tree()


@scenario("EDGE-DL-04", "data-loss", "created then deleted while paused: nothing sent, nothing in the trash")
def dl04(t):
    SVC.pause()
    os.mkdir(t.p("tmp")); wf(t.p("tmp", "brouillon.txt"), "x"); wf(t.p("seul.txt"), "y")
    subprocess.run(["rm", "-r", t.p("tmp")], check=True); os.unlink(t.p("seul.txt"))
    queued = len(SVC.ops(all_=False))
    before = API.trash_names()
    SVC.resume(); SVC.settle()
    t.check(queued == 0, f"queue merged to nothing ({queued} ops left)")
    t.check(API.ls(t.rpath) == [], "server: folder empty")
    t.check(API.trash_names() == before, "server trash unchanged")


@scenario("EDGE-DL-05", "data-loss", "file edited locally, deleted on the server, edited again before the next sync")
def dl05(t):
    wf(t.p("x.txt"), "v1"); SVC.settle()
    xid = xattr(t.p("x.txt"), "id")
    SVC.pause()
    wf(t.p("x.txt"), "v2"); API.trash(xid); wf(t.p("x.txt"), "v3 finale")
    SVC.resume(); SVC.settle(); SVC.kick(); SVC.settle()
    m = API.meta(t.r("x.txt"))
    t.check(m and API.content(m["id"]) == b"v3 finale", "server: the latest local version, out of the trash")
    t.same_tree()


@scenario("EDGE-DL-06", "data-loss", "file changed on the server since the last pull, then read on demand: the new version, whole, not EIO (BUG-FUZZ-2)")
def dl06(t):
    # Four times: the kernel may still hold the old size when the read ends (a race with the
    # engine's own invalidation after its pull); the whole content must come anyway.
    for i in range(4):
        name = f"f{i}.txt"
        fid = API.create(t.id, name, "version 1")
        SVC.kick(); SVC.settle()
        t.check(xattr(t.p(name), "state") == "online", f"{name}: listed, never downloaded")
        t.check(os.path.getsize(t.p(name)) == 9, f"{name}: the kernel knows the old size (stat)")
        new = f"version 2 ({i}), plus longue que la première " * 50  # another size
        API.put(fid, new)  # the service does not know (--poll 0, no realtime)
        try:
            got = rf(t.p(name))
            t.check(got == new, f"{name}: the server's new version, whole ({len(got)} / {len(new)} characters)")
        except OSError as e:
            t.check(False, f"{name}: the server's new version (got {e})")
        SVC.settle()
        size = os.path.getsize(t.p(name))
        t.check(size == len(new.encode()), f"{name}: size of the new version ({size} bytes)")
    t.same_tree()


@scenario("EDGE-DL-07", "data-loss", "file renamed then deleted locally while modified on the server: comes back under the server's name (BUG-FUZZ-3)")
def dl07(t):
    wf(t.p("a.txt"), "v1"); SVC.settle()
    fid = xattr(t.p("a.txt"), "id")
    SVC.pause()
    os.rename(t.p("a.txt"), t.p("b.txt"))
    os.unlink(t.p("b.txt"))
    API.put(fid, "v2 du serveur")
    SVC.resume(); SVC.settle(); SVC.kick(); SVC.settle()
    t.check(sorted(os.listdir(t.local)) == ["a.txt"], f"local: a.txt is back ({sorted(os.listdir(t.local))})")
    t.check(os.path.exists(t.p("a.txt")) and rf(t.p("a.txt")) == "v2 du serveur", "local: the server version")
    t.check(API.ls(t.rpath) == ["a.txt"] and API.info(fid)["name"] == "a.txt", "server: unchanged name, not trashed")
    t.check(not SVC.ops(), "nothing left in the queue")
    t.same_tree()


@scenario("EDGE-DL-08", "data-loss", "file saved again (rewritten, then appended to) while its previous version is being uploaded: the last version reaches the server, nothing left behind", tags=("net", "slow"))
def dl08(t):
    for mode in ("w", "a"):
        name = f"envoi-{mode}.bin"
        v1 = os.urandom(3 * 1024 * 1024)
        tc("add", "dev", "eth0", "root", "tbf", "rate", "4mbit", "burst", "32kbit", "latency", "400ms")
        try:
            with open(t.p(name), "wb") as f:
                f.write(v1)
            t.check(wait_for(lambda: xattr(t.p(name), "state") == "syncing", 15), f"{name}: first version being uploaded")
            time.sleep(1)
            extra = f"version 2 ({mode})".encode() * 100
            with open(t.p(name), "ab" if mode == "a" else "wb") as f:
                f.write(extra)
        finally:
            tc_clear()
        want = v1 + extra if mode == "a" else extra
        SVC.kick()
        t.check(SVC.settle(120), f"{name}: up to date")
        m = API.meta(t.r(name))
        got = API.content(m["id"]) if m else b""
        t.check(got == want, f"{name}: the last version on the server ({len(got)} / {len(want)} bytes)")
        t.check(open(t.p(name), "rb").read() == want, f"{name}: the last version locally")
    t.check(not SVC.ops(), f"nothing left in the queue ({SVC.ops()[:2]})")
    t.check(sorted(API.ls(t.rpath)) == ["envoi-a.bin", "envoi-w.bin"], f"no duplicate ({API.ls(t.rpath)})")
    t.same_tree()


@scenario("EDGE-DL-09", "data-loss", "file trashed on the server just before it is written locally (the open's pull brings the trash): restored with the local change, not lost in the trash (BUG-FUZZ-7)")
def dl09(t):
    fid = API.create(t.id, "rapport.txt", "version 1")
    SVC.kick(); SVC.settle()
    t.check(xattr(t.p("rapport.txt"), "state") == "online", "listed, never downloaded")
    v2 = "version 2 du serveur\n"
    API.put(fid, v2)
    API.trash(fid)  # the service does not know yet (no realtime, no poll in between)
    with open(t.p("rapport.txt"), "a") as f:  # open: content changed on the server -> pull, download
        f.write("ajout local\n")
    SVC.settle(); SVC.kick(); SVC.settle()
    local = rf(t.p("rapport.txt")) if os.path.exists(t.p("rapport.txt")) else None
    t.check(local is not None and local.endswith("ajout local\n"), f"local: rapport.txt visible with the local change ({local!r})")
    m = API.meta(t.r("rapport.txt"))
    t.check(m is not None and m["id"] == fid, "server: restored at its place (same id, out of the trash)")
    t.check(m is not None and API.content(m["id"]).decode() == local, "server: the local version")
    t.check(not SVC.ops(), f"nothing left in the queue ({SVC.ops()})")
    t.same_tree()


@scenario("EDGE-DL-10", "data-loss", "folder renamed then deleted with its content (rm -r) while a file inside is modified on the server: the folder and the file come back under the server's names (BUG-FUZZ-8)")
def dl10(t):
    os.mkdir(t.p("Dossier")); wf(t.p("Dossier", "a.txt"), "v1"); wf(t.p("Dossier", "b.txt"), "b"); SVC.settle()
    fid = xattr(t.p("Dossier", "a.txt"), "id")
    SVC.pause()
    os.rename(t.p("Dossier"), t.p("Renommé"))
    subprocess.run(["rm", "-r", t.p("Renommé")], check=True)
    API.put(fid, "v2 du serveur")
    SVC.resume(); SVC.settle(); SVC.kick(); SVC.settle()
    names = sorted(os.listdir(t.local))
    t.check(names == ["Dossier"], f"local: the folder is back under the server's name ({names})")
    t.check(os.path.exists(t.p("Dossier", "a.txt")) and rf(t.p("Dossier", "a.txt")) == "v2 du serveur", "local: the server's version of the file")
    t.check(API.ls(t.rpath) == ["Dossier"] and "a.txt" in API.ls(t.r("Dossier")), "server: folder and file kept under their names")
    t.check(not SVC.ops(), f"nothing left in the queue ({SVC.ops()})")
    t.same_tree()

@scenario("EDGE-DL-11", "data-loss", "folder deleted locally (rm -r) while the server adds a file in it that the computer has not seen: the folder and the new file are kept, the rest stays deleted (BUG-FUZZ-10)")
def dl11(t):
    os.mkdir(t.p("Dossier")); wf(t.p("Dossier", "a.txt"), "a"); SVC.settle()
    did = xattr(t.p("Dossier"), "id")
    SVC.pause()
    subprocess.run(["rm", "-r", t.p("Dossier")], check=True)
    API.create(did, "nouveau.txt", "créé sur le serveur pendant la suppression")
    SVC.resume(); SVC.settle(); SVC.kick(); SVC.settle()
    t.check(API.ls(t.r("Dossier")) == ["nouveau.txt"], f"server: the new file kept in its folder, a.txt deleted ({API.ls(t.rpath)})")
    t.check(os.path.exists(t.p("Dossier", "nouveau.txt")), "local: the new file shows up in the folder")
    t.check(not os.path.exists(t.p("Dossier", "a.txt")), "local: a.txt stays deleted")
    t.check(not SVC.ops(), f"nothing left in the queue ({SVC.ops()[:2]})")
    t.same_tree()

@scenario("EDGE-DL-12", "data-loss", "file renamed then trashed on the server while edited locally: restored with the local version under the server's name, nothing left to send (BUG-FUZZ-11)")
def dl12(t):
    wf(t.p("a.txt"), "v1"); SVC.settle()
    fid = xattr(t.p("a.txt"), "id")
    SVC.pause()
    wf(t.p("a.txt"), "v2 locale")
    API.patch(fid, name="x.txt")
    API.trash(fid)
    SVC.resume(); SVC.settle(); SVC.kick(); SVC.settle()
    i = API.info(fid)
    t.check(i is not None and not i["trashed"] and API.ls(t.rpath) == ["x.txt"], f"server: restored as x.txt ({API.ls(t.rpath)})")
    t.check(API.content(fid) == b"v2 locale", "server: the local version sent")
    names = sorted(os.listdir(t.local))
    t.check(names == ["x.txt"], f"local: shown under the server's name ({names})")
    t.check(not SVC.ops(), f"nothing left in the queue ({SVC.ops()[:2]})")
    t.same_tree()

@scenario("EDGE-DL-13", "data-loss", "folder created locally (with a file) while its parent is trashed on the server, after the last pull: the parent is restored, the new folder and its file reach the server (BUG-FUZZ-12)",
          tags=("net",))
def dl13(t):
    os.mkdir(t.p("F")); wf(t.p("F", "a.txt"), "a"); SVC.settle()
    fid = xattr(t.p("F"), "id")
    with proxied() as px:
        px.delay("POST", "Name=Nouveau", 3)  # the creation of the folder, held
        os.mkdir(t.p("F", "Nouveau")); wf(t.p("F", "Nouveau", "n.txt"), "contenu de n")
        t.check(wait_for(lambda: px.injected, 10), "the creation of F/Nouveau is in flight")
        API.trash(fid)
        time.sleep(4)
        SVC.kick(); SVC.settle(); SVC.kick(); SVC.settle()
    i = API.info(fid)
    t.check(i is not None and not i["trashed"], "server: F restored")
    m = API.meta(t.r("F/Nouveau/n.txt"))
    t.check(m is not None and API.content(m["id"]) == b"contenu de n", f"server: F/Nouveau/n.txt with its content ({API.ls(t.r('F'))})")
    t.check(not SVC.ops(), f"nothing left in the queue ({SVC.ops()[:2]})")
    t.same_tree()


@scenario("EDGE-DL-14", "data-loss", "file edited then deleted locally while modified on the server: the server version comes back, the local edit goes to the trash (BUG-FUZZ-13)")
def dl14(t):
    wf(t.p("dl14.txt"), "v1"); SVC.settle()
    fid = xattr(t.p("dl14.txt"), "id")
    before, conflicts = API.trash_names(), SVC.rpc("status")["conflicts"]
    SVC.pause()
    wf(t.p("dl14.txt"), "v2 locale")
    t.check([o["kind"] for o in SVC.ops()] == ["upload"], "our edit is queued")
    os.unlink(t.p("dl14.txt"))
    API.put(fid, "v2 du serveur")
    SVC.resume(); SVC.settle(); SVC.kick(); SVC.settle()
    t.check(API.ls(t.rpath) == ["dl14.txt"] and API.content(fid) == b"v2 du serveur",
            f"server: its version is still there ({API.ls(t.rpath)}, {API.content(fid)})")
    names = sorted(os.listdir(t.local))
    t.check(names == ["dl14.txt"] and rf(t.p("dl14.txt")) == "v2 du serveur", f"local: the server version is back ({names})")
    kept = [n for n in API.trash_names() if n.startswith("dl14 (conflit ") and n not in before]
    t.check(len(kept) == 1, f"server: our edit is in the trash ({kept})")
    t.check(SVC.rpc("status")["conflicts"] == conflicts, "no conflict to settle")
    t.check(not SVC.ops(), f"nothing left in the queue ({SVC.ops()[:2]})")
    t.same_tree()

# ----------------------------------------------------------------------------- types (risk: types)
@scenario("EDGE-TY-01", "types", "file replaced locally by a folder of the same name")
def ty01(t):
    wf(t.p("x"), "fichier"); SVC.settle()
    xid = xattr(t.p("x"), "id")
    os.unlink(t.p("x")); os.mkdir(t.p("x")); wf(t.p("x", "dedans.txt"), "d")
    SVC.settle()
    m = API.meta(t.r("x"))
    t.check(m and m["type"] == "directory" and m["id"] != xid, "server: x is a new folder")
    t.check(API.ls(t.r("x")) == ["dedans.txt"], "server: its content")
    t.check(API.info(xid)["trashed"], "server: the old file x in the trash (restorable)")
    t.same_tree()


@scenario("EDGE-TY-02", "types", "file replaced on the server by a folder of the same name")
def ty02(t):
    wf(t.p("x"), "fichier"); SVC.settle()
    xid = xattr(t.p("x"), "id")
    rf(t.p("x"))  # in the cache
    API.trash(xid)
    nid = API.mkdir(t.id, "x"); API.create(nid, "dedans.txt", "d")
    SVC.kick(); SVC.settle()
    t.check(os.path.isdir(t.p("x")) and os.listdir(t.p("x")) == ["dedans.txt"], "local: x is a folder with its content")
    t.check(xattr(t.p("x"), "id") == nid, "local: the folder's id")
    t.same_tree()


@scenario("EDGE-TY-03", "types", "same name created on both sides: a file locally, a folder on the server")
def ty03(t):
    SVC.pause()
    wf(t.p("X"), "fichier local")
    nid = API.mkdir(t.id, "X"); API.create(nid, "serveur.txt", "s")
    SVC.resume(); SVC.settle(); SVC.kick(); SVC.settle()
    names = API.ls(t.rpath)
    t.check(len(names) == 2 and "X" in names, f"server: both kept, one with a suffix ({names})")
    other = [n for n in names if n != "X"]
    t.check(other and API.meta(t.r(other[0]))["type"] == "file" and API.meta(t.r("X"))["type"] == "directory",
            "the server's folder keeps the name, the local file gets the suffix")
    t.same_tree()


@scenario("EDGE-TY-04", "types", "folder (with content) replaced locally by a file of the same name")
def ty04(t):
    os.mkdir(t.p("x")); wf(t.p("x", "dedans.txt"), "d"); SVC.settle()
    xid, did = xattr(t.p("x"), "id"), xattr(t.p("x", "dedans.txt"), "id")
    subprocess.run(["rm", "-r", t.p("x")], check=True); wf(t.p("x"), "fichier")
    SVC.settle()
    m = API.meta(t.r("x"))
    t.check(m and m["type"] == "file" and API.content(m["id"]) == b"fichier", "server: x is a new file")
    t.check(API.info(xid)["trashed"] and API.info(did)["trashed"], "server: the old folder and its content in the trash")
    t.same_tree()


# ----------------------------------------------------------------------------- names (risk: names)
@scenario("EDGE-NM-01", "names", "case-only rename of a folder (Docs → docs)")
def nm01(t):
    os.mkdir(t.p("Docs")); wf(t.p("Docs", "f.txt"), "f"); SVC.settle()
    did = xattr(t.p("Docs"), "id")
    os.rename(t.p("Docs"), t.p("docs")); SVC.settle()
    t.check(API.ls(t.rpath) == ["docs"] and API.meta(t.r("docs"))["id"] == did, "server: docs, same id")
    t.same_tree()


@scenario("EDGE-NM-02", "names", "same name created at once in NFC (here) and NFD (a Mac, on the server)")
def nm02(t):
    nfc, nfd = unicodedata.normalize("NFC", "Café.txt"), unicodedata.normalize("NFD", "Café.txt")
    SVC.pause()
    wf(t.p(nfc), "version Linux")
    API.create(t.id, nfd, "version Mac")
    SVC.resume(); SVC.settle(); SVC.kick(); SVC.settle()
    contents = sorted(API.content(i["id"]).decode() for i in API.children(t.id))
    t.check(contents == ["version Linux", "version Mac"], f"server: both versions kept ({contents})")
    t.check(SVC.status().get("state") == "up_to_date", "engine up to date (no endless 409)")
    t.same_tree()


@scenario("EDGE-NM-03", "names", "long name: 229 UTF-8 bytes of multi-byte characters")
def nm03(t):
    # 255 bytes is the Linux limit, but the test stack stores files on disk under "<name><random>"
    # (HTTP 500 "file name too long" above ~245 bytes on the stack of 2026-12-16); production uses Swift.
    name = "é" * 110 + "_long.txt"  # 220 + 9 = 229 bytes
    assert len(name.encode()) == 229, len(name.encode())
    wf(t.p(name), "long"); SVC.settle()
    t.check(API.meta(t.r(name)) is not None, "server: created under the same name")
    t.same_tree()


@scenario("EDGE-NM-04", "names", "names needing URL encoding, spaces at the ends, emoji")
def nm04(t):
    names = [" espace devant.txt", "espace derrière .txt", "100% #1 & ?=+;.txt", "📁 dossier ✓", "a'b\"c.txt",
             "point final.", "tab\there.txt"]
    for n in names:
        if "dossier" in n:
            os.mkdir(t.p(n))
        else:
            wf(t.p(n), n)
    SVC.settle()
    srv = API.ls(t.rpath)
    t.check(srv == sorted(names), f"server: same names, byte for byte ({srv})")
    t.same_tree()


# Regression test of BUG-EDGE-5 (fixed 2026-12-16: 5xx retried with a backoff, visible, content readable).
# The refusal is injected by the FaultProxy (2026-12-22): the scenario used to rely on the test stack answering 500 to a
# 255-byte name, which the rebuilt stack now accepts.
@scenario("EDGE-ER-01", "errors", "server refuses an upload (HTTP 500, injected): queued, retried, visible, then sent",
          tags=("restart",))
def er01(t):
    with proxied() as px:
        px.fail("POST", "Type=file", 500, times=10_000)  # every upload refused until clear()
        wf(t.p("refusé.txt"), "contenu jamais envoyé")
        t.check(wait_for(lambda: px.injected), "the server answered 500 to the upload")
        # Wait for states: the op retried at least once, the status showing the failure.
        ops = wait_for(lambda: [o for o in SVC.ops() if o.get("kind") == "upload" and o.get("attempts", 0) >= 1], 30) or \
            [o for o in SVC.ops() if o.get("kind") == "upload"]
        print(f"    upload ops: {[(o.get('state'), o.get('attempts'), (o.get('last_error') or '')[:60]) for o in ops]}, "
              f"{len(px.injected)} refusals")
        t.check(ops and all(o.get("state") == "pending" and o.get("attempts", 0) >= 1 for o in ops),
                "the upload stays queued (pending, retried), not parked")
        try:
            t.check(rf(t.p("refusé.txt")) == "contenu jamais envoyé", "local content still readable in the mount")
        except OSError as e:
            t.check(False, f"local content still readable in the mount ({e.strerror})")
        pending = f"{SVC.data}/pending"
        kept = [f for f in os.listdir(pending) if open(f"{pending}/{f}", "rb").read() == "contenu jamais envoyé".encode()]
        t.check(kept, f"content still in the pending folder ({kept})")
        t.check(API.meta(t.r("refusé.txt")) is None, "not on the server (500)")
        s = wait_for(lambda: (lambda s: s if s.get("state") == "error" else None)(SVC.status()), 10) or SVC.status()
        t.check(s.get("state") == "error" and s.get("error_kind") == "server_unavailable" and s.get("pending_ops", 0) >= 1,
                f"status: not up to date (state {s.get('state')}, {s.get('error_kind')}, pending {s.get('pending_ops')})")
        acts = [a.get("kind") for a in SVC.activity(20)]
        t.check("sync_retry" in acts, f"activity entry for the failure ({acts[:6]})")
        px.clear()  # the server accepts again: sent once, nothing left stuck for the next scenarios
        SVC.kick()
        t.check(SVC.settle(60), "up to date once the server accepts the upload")
        m = API.meta(t.r("refusé.txt"))
        t.check(m and API.content(m["id"]) == "contenu jamais envoyé".encode(), "server: sent once the refusal ends")
        t.check(API.ls(t.rpath) == ["refusé.txt"], f"no duplicate ({API.ls(t.rpath)})")
        t.same_tree()


@scenario("EDGE-ER-02", "errors", "server unavailable (503 + Retry-After) on uploads: retried, visible, then sent",
          tags=("restart",))
def er02(t):
    with proxied() as px:
        px.fail("POST", "Type=file", 503, times=2, retry_after=2)
        wf(t.p("x.txt"), "contenu")
        t.check(wait_for(lambda: px.injected), "the server answered 503 to the upload")
        s = wait_for(lambda: (lambda s: s if s.get("state") == "error" else None)(SVC.status()), 10) or SVC.status()
        t.check(s.get("error_kind") == "server_unavailable" and s.get("pending_ops", 0) >= 1 and s.get("retry_at"),
                f"status while waiting: error / server_unavailable, retry time given ({s.get('state')}, "
                f"{s.get('error_kind')}, pending {s.get('pending_ops')})")
        t.check(rf(t.p("x.txt")) == "contenu", "local content readable meanwhile")
        t.check("sync_retry" in [a.get("kind") for a in SVC.activity(20)], "activity: sync_retry")
        t0 = time.time()
        t.check(SVC.settle(30), f"up to date once the server answers again ({time.time() - t0:.1f} s)")
        t.check(len(px.injected) == 2, f"retried after each error, Retry-After respected ({len(px.injected)} errors)")
        m = API.meta(t.r("x.txt"))
        t.check(m and API.content(m["id"]) == b"contenu", "server: x.txt sent once")
        t.check(API.ls(t.rpath) == ["x.txt"], f"no duplicate ({API.ls(t.rpath)})")
        t.same_tree()


@scenario("EDGE-ER-03", "errors", "server errors while reading the changes (500, then 429): the engine retries alone",
          tags=("restart",))
def er03(t):
    with proxied() as px:
        px.fail("GET", "/_changes", 500, times=1)
        px.fail("GET", "/_changes", 429, times=1, retry_after=1)
        API.create(t.id, "du serveur.txt", "s")
        SVC.kick()
        t.check(wait_for(lambda: len(px.injected) >= 1), "the changes feed answered 500")
        s = wait_for(lambda: (lambda s: s if s.get("state") == "error" else None)(SVC.status()), 10) or SVC.status()
        t.check(s.get("error_kind") == "server_unavailable", f"status: error / server_unavailable ({s.get('error_kind')})")
        t0 = time.time()
        t.check(SVC.settle(30), f"up to date without any local action ({time.time() - t0:.1f} s, {len(px.injected)} errors)")
        t.check(os.path.exists(t.p("du serveur.txt")), "local: the server's file arrived")
        t.same_tree()


@scenario("EDGE-ER-04", "errors", "server error (503) and an answer cut halfway during on-demand downloads: retried, the reader gets the whole content, never a partial one", tags=("restart",))
def er04(t):
    data = os.urandom(3 * 1024 * 1024)
    with proxied() as P:
        f1 = API.create(t.id, "a.bin", data)
        f2 = API.create(t.id, "b.bin", data[::-1])
        SVC.kick(); SVC.settle()
        for name, fid, inject, want in (("a.bin", f1, lambda f: P.fail("GET", "/files/download/" + f, 503, retry_after=1), data),
                                        ("b.bin", f2, lambda f: P.cut("GET", "/files/download/" + f), data[::-1])):
            t.check(xattr(t.p(name), "state") == "online", f"{name}: not downloaded yet")
            inject(fid)
            t0 = time.time()
            try:
                got = open(t.p(name), "rb").read()
                t.check(got == want, f"{name}: whole content at the first read despite the {'503' if name == 'a.bin' else 'cut answer'} ({time.time() - t0:.1f} s)")
            except OSError as e:
                t.check(False, f"{name}: read retried after a transient error (got {e} after {time.time() - t0:.1f} s)")
            t.check(P.injected, f"{name}: the fault was injected ({P.injected})")
            t.check(not SVC.status().get("offline"), f"{name}: not reported offline (the server answered)")
            P.clear()
            try:
                t.check(open(t.p(name), "rb").read() == want, f"{name}: next read whole")
            except OSError as e:
                t.check(False, f"{name}: next read whole (got {e}: mount still « offline » after a cut answer?)")
        tmp_dir = os.path.join(SVC.cache, "tmp")
        t.check(not (os.path.isdir(tmp_dir) and os.listdir(tmp_dir)), "no partial download left in the cache")


@scenario("EDGE-ER-05", "errors", "upload that cannot reach the server for several cycles (connection dropped), then a 503: sent a few seconds after, not ten minutes (BUG-FUZZ-4)",
          tags=("restart",))
def er05(t):
    with proxied() as px:
        px.drop("POST", "Name=x.txt", times=6)
        wf(t.p("x.txt"), "contenu")
        t.check(wait_for(lambda: px.injected), "first upload: no answer")
        for _ in range(30):  # every cycle tries again while the server is out of reach
            if len(px.injected) >= 6:
                break
            SVC.kick(); time.sleep(0.5)
        t.check(len(px.injected) >= 6, f"tried at each cycle ({len(px.injected)} times without an answer)")
        px.fail("POST", "Name=x.txt", 503, times=1)
        SVC.kick()
        t.check(wait_for(lambda: len(px.injected) >= 7, 15), "then the server answered 503")
        t0 = time.time()
        t.check(SVC.settle(30), f"sent a few seconds after the server answers again ({time.time() - t0:.1f} s; "
                                f"with the attempts piled up offline it waited more than ten minutes)")
        m = API.meta(t.r("x.txt"))
        t.check(m and API.content(m["id"]) == b"contenu", "server: x.txt sent once")
        t.check(API.ls(t.rpath) == ["x.txt"], f"no duplicate ({API.ls(t.rpath)})")
        t.same_tree()


# ---------------------------------------------------------------- crashes and restarts (risk: crash)
@scenario("EDGE-CR-01", "crash", "service killed (-9) in the middle of an upload, then restarted", tags=("restart", "net"))
def cr01(t):
    data = os.urandom(6 * 1024 * 1024)
    subprocess.run(["tc", "qdisc", "add", "dev", "eth0", "root", "tbf", "rate", "4mbit", "burst", "32kbit",
                    "latency", "400ms"], check=True)
    try:
        wf(t.p("gros.bin"), data)
        time.sleep(4)  # upload under way (about 12 s at 4 Mbit/s)
        t.check(SVC.status().get("pending_ops", 0) >= 1, "upload under way when killed")
        SVC.kill9()
    finally:
        subprocess.run(["tc", "qdisc", "del", "dev", "eth0", "root"], capture_output=True)
    SVC.start(); SVC.settle(60); SVC.kick(); SVC.settle(60)
    m = API.meta(t.r("gros.bin"))
    t.check(m and m["md5"] == md5b64(data), "server: complete file (md5) after the restart")
    t.check(API.ls(t.rpath) == ["gros.bin"], f"exactly one file, no duplicate ({API.ls(t.rpath)})")
    with open(t.p("gros.bin"), "rb") as f:
        t.check(hashlib.md5(f.read()).digest() == hashlib.md5(data).digest(), "local content intact")
    t.same_tree()



@scenario("EDGE-ER-06", "errors", "creation done on the server but its answer lost (502), sent again: the file is adopted, not created twice, also when renamed meanwhile (BUG-FUZZ-9)",
          tags=("net",))
def er06(t):
    with proxied() as px:
        # Same name: used to come back as a « (conflit …) » copy of itself.
        px.fail("POST", "y.txt", 502, forward=True)
        wf(t.p("y.txt"), "contenu unique de y")
        t.check(wait_for(lambda: px.injected, 10), "the creation of y.txt is answered 502 after it is made")
        # Renamed before it is sent again: used to leave a second file under the old name.
        px.fail("POST", "Note.txt", 502, forward=True)
        wf(t.p("Note.txt"), "contenu unique de Note")
        t.check(wait_for(lambda: len(px.injected) >= 2, 10), "the creation of Note.txt is answered 502 after it is made")
        os.rename(t.p("Note.txt"), t.p("x.txt"))
        SVC.settle(60); SVC.kick(); SVC.settle()
        files = {p: API.content(fid).decode(errors="replace") for p, (typ, fid, _) in API.tree(t.id).items() if typ == "file"}
        t.check(sorted(files) == ["/x.txt", "/y.txt"], f"server: one file each, under the local names ({sorted(files)})")
        t.check(sorted(files.values()) == ["contenu unique de Note", "contenu unique de y"], f"server: their contents ({files})")
        t.check(not SVC.ops(), f"nothing left in the queue ({SVC.ops()[:2]})")
        t.same_tree()

@scenario("EDGE-CR-02", "crash", "service killed (-9) with a queue of tree changes (paused), then restarted",
          tags=("restart",))
def cr02(t):
    wf(t.p("a.txt"), "a"); SVC.settle()
    SVC.pause()
    os.mkdir(t.p("N")); wf(t.p("N", "n.txt"), "n"); os.rename(t.p("a.txt"), t.p("N", "a2.txt"))
    queued = len(SVC.ops(all_=False))
    SVC.kill9(); SVC.start()
    try:
        SVC.resume()
    except RuntimeError:
        pass
    SVC.settle(); SVC.kick(); SVC.settle()
    t.check(queued >= 2, f"{queued} ops queued before the crash")
    t.check(API.ls(t.rpath) == ["N"] and API.ls(t.r("N")) == ["a2.txt", "n.txt"], "server: queue replayed after restart")
    t.same_tree()


@scenario("EDGE-CR-03", "crash", "service killed (-9) during the initial sync (changes feed read page by page), restarted: complete tree, nothing twice", tags=("restart", "slow"))
def cr03(t):
    # 12 folders x 15 files on the server, then a computer that has never synced: its first pull is cut.
    names = {}
    for i in range(12):
        d = API.mkdir(t.id, f"dossier {i:02}")
        for j in range(15):
            names[f"/dossier {i:02}/f{j:02}.txt"] = API.create(d, f"f{j:02}.txt", f"{i}-{j}")
    with swapped("/tmp/e-data-cr03", "/tmp/e-cache-cr03", start=False):
        os.makedirs(SVC.data, mode=0o700); os.makedirs(SVC.cache, mode=0o700)
        env = dict(os.environ, TWAKE_TOKEN_FILE=SVC.token)
        db = f"{SVC.data}/twake.db"
        p = subprocess.Popen(["twake-sync", "--data-dir", SVC.data, "--cache-dir", SVC.cache, "sync", "--page-size", "10"],
                             env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        def rows():
            try:
                c = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=1)
                n = c.execute("SELECT count(*) FROM nodes").fetchone()[0]
                c.close()
                return n
            except sqlite3.Error:
                return 0
        wait_for(lambda: rows() >= 40 or p.poll() is not None, 60)
        p.send_signal(signal.SIGKILL); p.wait()
        partial = rows()
        t.check(p.returncode == -signal.SIGKILL and 0 < partial, f"initial sync killed after {partial} rows (pages committed)")
        statuses = []
        SVC.start()
        t0 = time.time()
        while time.time() - t0 < 3:
            n = sum(len(fs) for _, _, fs in os.walk(t.local)) if os.path.isdir(t.local) else 0
            statuses.append((SVC.status().get("state"), n))
            time.sleep(0.05)
        print("    states while catching up (state, files visible):", sorted(set(statuses))[:12])
        lying = [x for x in statuses if x[0] == "up_to_date" and x[1] < len(names)]
        t.check(not lying, f"never « up to date » with a partial tree ({lying[:3]})")
        SVC.kick(); SVC.settle(90)
        dump = SVC.dump()
        ids = [v["id"] for v in dump.values()]
        t.check(len(ids) == len(set(ids)), f"every item once in the database ({len(ids)} rows)")
        here = {k[len(t.rpath):]: v["id"] for k, v in dump.items() if k.startswith(t.rpath + "/") and v["type"] == "file"}
        t.check(here == names, f"all {len(names)} files known after the restart ({len(here)})")
        t.check(rf(t.p("dossier 11", "f14.txt")) == "11-14", "a file of the last page is readable")
        t.same_tree()


@scenario("EDGE-CR-04", "crash", "service killed (-9) in the middle of an on-demand download: no leftover in the cache, the next read is whole", tags=("restart", "net"))
def cr04(t):
    data = os.urandom(6 * 1024 * 1024)
    fid = API.create(t.id, "gros.bin", data)
    SVC.kick(); SVC.settle()
    tmp_dir = os.path.join(SVC.cache, "tmp")
    t.check(xattr(t.p("gros.bin"), "state") == "online", "not downloaded yet")
    ingress_limit("4mbit")
    res = {}

    def reader():
        try:
            res["data"] = open(t.p("gros.bin"), "rb").read()
        except OSError as e:
            res["err"] = e
    th = threading.Thread(target=reader, daemon=True)
    try:
        th.start()
        t.check(wait_for(lambda: os.path.isdir(tmp_dir) and os.listdir(tmp_dir), 10), "download under way (cache/tmp)")
        time.sleep(2)
        SVC.kill9()
    finally:
        tc_clear()
    th.join(30)
    t.check("data" not in res or res["data"] == data, "the interrupted reader never got a partial content")
    SVC.start(); SVC.kick(); SVC.settle()
    left = os.listdir(tmp_dir) if os.path.isdir(tmp_dir) else []
    t.check(not left, f"no leftover download in the cache after the restart ({len(left)} files)")
    got = open(t.p("gros.bin"), "rb").read()
    t.check(got == data, "next read: whole content (md5)")
    t.check(API.info(fid)["md5"] == md5b64(data), "server untouched")


# ---------------------------------------------------------------------- offline (risk: offline)
@scenario("EDGE-OF-01", "offline", "folder renamed offline while the server adds a file into it", tags=("net",))
def of01(t):
    os.mkdir(t.p("R")); SVC.settle()
    rid = xattr(t.p("R"), "id")
    # The helper shares the container's network: the server change is made first (not seen yet:
    # no realtime, no polling), then the network is cut and the folder renamed offline.
    API.create(rid, "du serveur.txt", "s")
    net(False)
    try:
        os.rename(t.p("R"), t.p("R final"))
        t.check(SVC.ops(all_=False), "rename queued offline")
    finally:
        net(True)
    SVC.settle(60); SVC.kick(); SVC.settle()
    t.check(API.ls(t.rpath) == ["R final"] and API.ls(t.r("R final")) == ["du serveur.txt"],
            "server: renamed folder with the server's file")
    t.check(os.path.exists(t.p("R final", "du serveur.txt")), "local: the server's file in the renamed folder")
    t.same_tree()


@scenario("EDGE-OF-02", "offline", "network flapping during an upload: sent once, complete", tags=("net",))
def of02(t):
    data = os.urandom(3 * 1024 * 1024)
    subprocess.run(["tc", "qdisc", "add", "dev", "eth0", "root", "tbf", "rate", "8mbit", "burst", "32kbit",
                    "latency", "400ms"], check=True)
    try:
        wf(t.p("flap.bin"), data)
        for _ in range(3):
            time.sleep(1); net(False); time.sleep(1); net(True)
    finally:
        subprocess.run(["tc", "qdisc", "del", "dev", "eth0", "root"], capture_output=True)
    SVC.settle(90); SVC.kick(); SVC.settle()
    m = API.meta(t.r("flap.bin"))
    t.check(m and m["md5"] == md5b64(data), "server: complete file (md5)")
    t.check(API.ls(t.rpath) == ["flap.bin"], f"exactly one file ({API.ls(t.rpath)})")


@scenario("EDGE-OF-03", "offline", "slow network with losses (netem: 150 ms ± 50, 5 % loss, 8 Mbit/s): 4 MB up and 4 MB down, whole, once", tags=("net", "slow"))
def of03(t):
    up, down = os.urandom(4 * 1024 * 1024), os.urandom(4 * 1024 * 1024)
    fid = API.create(t.id, "du serveur.bin", down)
    SVC.kick(); SVC.settle()
    tc("add", "dev", "eth0", "root", "netem", "delay", "150ms", "50ms", "loss", "5%", "rate", "8mbit")
    ingress_limit("8mbit")
    try:
        t0 = time.time()
        wf(t.p("du poste.bin"), up)
        ok = SVC.settle(180)
        t.check(ok, f"upload settled under netem ({time.time() - t0:.0f} s)")
        t0 = time.time()
        got = open(t.p("du serveur.bin"), "rb").read()
        t.check(got == down, f"download under netem: whole ({time.time() - t0:.0f} s)")
    finally:
        tc_clear()
    SVC.kick(); SVC.settle()
    m = API.meta(t.r("du poste.bin"))
    t.check(m and m["md5"] == md5b64(up), "server: uploaded file whole (md5)")
    t.check(API.ls(t.rpath) == ["du poste.bin", "du serveur.bin"], f"no duplicate ({API.ls(t.rpath)})")
    t.check(API.info(fid)["md5"] == md5b64(down), "server file untouched")
    t.same_tree()


@scenario("EDGE-OF-04", "offline", "network stalled both ways (all packets dropped, link up) for 45 s during an upload and a download: the read returns, both complete after", tags=("net", "slow"))
def of04(t):
    up, down = os.urandom(4 * 1024 * 1024), os.urandom(4 * 1024 * 1024)
    API.create(t.id, "du serveur.bin", down)
    SVC.kick(); SVC.settle()
    tc("add", "dev", "eth0", "root", "netem", "rate", "4mbit")
    ingress_limit("2mbit")
    res = {}

    def reader():
        t0 = time.time()
        try:
            res["data"] = open(t.p("du serveur.bin"), "rb").read()
        except OSError as e:
            res["err"] = e
        res["s"] = time.time() - t0
    try:
        wf(t.p("du poste.bin"), up)
        th = threading.Thread(target=reader, daemon=True); th.start()
        time.sleep(3)
        blackout()
        th.join(45)
        t.check(not th.is_alive(), f"the stalled read returns (error or data) instead of hanging ({res.get('s', 'still blocked')})")
        t.check(res.get("s", 0) > 3, f"the read was under way when the network stalled ({res.get('s')})")
    finally:
        tc_clear()
    t.check("data" not in res or res["data"] == down, "the stalled reader never got a partial content")
    SVC.settle(120); SVC.kick(); SVC.settle(60)
    m = API.meta(t.r("du poste.bin"))
    t.check(m and m["md5"] == md5b64(up), "server: upload complete after the stall (md5)")
    t.check(open(t.p("du serveur.bin"), "rb").read() == down, "read after the stall: whole")
    t.check(API.ls(t.rpath) == ["du poste.bin", "du serveur.bin"], f"no duplicate ({API.ls(t.rpath)})")
    t.same_tree()


# ------------------------------------------------------------------------------- disk (risk: disk)
def fill(path):
    """Fills the filesystem of `path` (a tmpfs) and returns the filler file."""
    filler = os.path.join(path, "filler")
    subprocess.run(["dd", "if=/dev/zero", "of=" + filler, "bs=1M"], capture_output=True)
    return filler


@scenario("EDGE-DK-01", "disk", "content cache full: a read fails cleanly, the service survives, then recovers")
def dk01(t):
    data = os.urandom(2 * 1024 * 1024)
    API.create(t.id, "gros.bin", data); API.create(t.id, "petit.txt", "petit")
    SVC.kick(); SVC.settle()
    filler = fill(CACHE)
    try:
        t0 = time.time()
        try:
            with open(t.p("gros.bin"), "rb") as f:
                got = f.read()
            ok = got == data  # a complete read would be fine too (memory), a partial one is not
            t.check(ok, "read with a full cache: complete content or an error, never a truncated file")
        except OSError as e:
            t.check(True, f"read with a full cache refused ({e.strerror}) in {time.time() - t0:.1f} s")
        t.check(SVC.alive(), "service still running")
        t.check(xattr(t.p("gros.bin"), "state") != "cached", "not marked cached without its content")
    finally:
        os.unlink(filler)
    with open(t.p("gros.bin"), "rb") as f:
        t.check(f.read() == data, "space freed: the read works")
    t.check(rf(t.p("petit.txt")) == "petit", "other files readable")


@scenario("EDGE-DK-02", "disk", "data disk (pending folder, database) full: the write fails, nothing is corrupted")
def dk02(t):
    wf(t.p("avant.txt"), "avant"); SVC.settle()
    filler = fill(DATA)
    err = None
    try:
        try:
            wf(t.p("pendant.bin"), os.urandom(512 * 1024))
        except OSError as e:
            err = e
        t.check(err is not None, f"write refused with an error ({err and err.strerror})")
        t.check(err is not None and err.errno == errno.ENOSPC, f"the error is ENOSPC (« disk full »), not EIO ({err and err.errno})")
        s = SVC.status()
        print(f"    status: {s.get('state')} {s.get('error_kind')} (ENOSPC would let applications say « disk full »)")
        t.check(SVC.alive(), "service still running")
        t.check(sorted(os.listdir(t.local)) in (["avant.txt"], ["avant.txt", "pendant.bin"]), "listing works")
    finally:
        os.unlink(filler)
    if os.path.exists(t.p("pendant.bin")):
        os.unlink(t.p("pendant.bin"))
    wf(t.p("apres.txt"), "après"); SVC.settle()
    t.check(API.ls(t.rpath) == ["apres.txt", "avant.txt"], f"space freed: sync works again ({API.ls(t.rpath)})")
    db = sqlite3.connect(f"file:{DATA}/twake.db?mode=ro", uri=True)
    t.check(db.execute("PRAGMA integrity_check").fetchone()[0] == "ok", "database integrity_check: ok")
    db.close()
    t.same_tree()


# ------------------------------------------------------------------------- metadata (risk: meta)
@scenario("EDGE-MT-01", "meta", "local file dated far in the future and before 1980 (clock skew): sent normally")
def mt01(t):
    failed_before = len([o for o in SVC.ops() if o.get("state") == "failed"])
    wf(t.p("futur.txt"), "f"); wf(t.p("passe.txt"), "p")
    os.utime(t.p("futur.txt"), (4102444800, 4102444800))  # 2100-01-01
    os.utime(t.p("passe.txt"), (86400, 86400))  # 1970-01-02
    SVC.settle()
    t.check(API.ls(t.rpath) == ["futur.txt", "passe.txt"], "server: both files")
    t.check(len([o for o in SVC.ops() if o.get("state") == "failed"]) == failed_before,
            "no failed op (cozy-desktop had 422 here)")


# Regression test of BUG-EDGE-1 (fixed 2026-12-16: chmod +x/-x sent as `executable`).
@scenario("EDGE-MT-02", "meta", "executable bit: set on the server → 755 locally; chmod +x locally → sent")
def mt02(t):
    fid = API.create(t.id, "script.sh", "#!/bin/sh\necho srv\n"); API.patch(fid, executable=True)
    SVC.kick(); SVC.settle()
    t.check(os.stat(t.p("script.sh")).st_mode & 0o111, "server executable → local mode has x")
    wf(t.p("local.sh"), "#!/bin/sh\necho local\n"); SVC.settle()
    os.chmod(t.p("local.sh"), 0o755); SVC.kick(); SVC.settle()
    t.check(os.stat(t.p("local.sh")).st_mode & 0o111, "chmod +x kept locally")
    t.check((API.meta(t.r("local.sh")) or {}).get("executable"), "server: executable = true")
    os.chmod(t.p("local.sh"), 0o644); SVC.kick(); SVC.settle()
    t.check(not (API.meta(t.r("local.sh")) or {}).get("executable") and not os.stat(t.p("local.sh")).st_mode & 0o111,
            "chmod -x: sent too")


@scenario("EDGE-MT-03", "meta", "symbolic link in the Twake Drive folder: refused, nothing sent")
def mt03(t):
    try:
        os.symlink("/etc/hostname", t.p("lien"))
        made = True
    except OSError as e:
        made = False
        t.check(True, f"symlink refused ({e.strerror})")
    SVC.kick(); SVC.settle()
    t.check(API.ls(t.rpath) == [], "server: nothing created")
    if made:
        t.check(False, "symlink created in the mount (ignored items must be refused or stay local)")


# ------------------------------------------------------------------------- security (risk: security)
def loose_modes(root):
    """Paths below root (included) readable or writable by group or others, with their mode."""
    out = []
    for d, ds, fs in os.walk(root):
        for p in [d] + [os.path.join(d, x) for x in fs]:
            try:
                m = os.lstat(p).st_mode
            except OSError:
                continue
            if m & 0o077 and not stat.S_ISSOCK(m):
                out.append(f"{p} {oct(m & 0o777)}")
    return out


@scenario("EDGE-SE-01", "security", "data and cache folders created by the service under umask 022: private (700 / 600), pending content included", tags=("restart",))
def se01(t):
    fid = API.create(t.id, "lu.txt", "contenu en cache")
    os.makedirs("/tmp/e-perm", mode=0o755, exist_ok=True)
    with swapped("/tmp/e-perm/data", "/tmp/e-perm/cache", umask=0o022):
        SVC.pause()
        wf(t.p("en attente.txt"), "contenu pas encore envoyé")  # stays in the pending folder
        t.check(rf(t.p("lu.txt")) == "contenu en cache", "a file read (cached)")
        loose = loose_modes("/tmp/e-perm/data") + loose_modes("/tmp/e-perm/cache")
        t.check(not loose, "nothing readable by other users: " + ("; ".join(loose[:8]) or "ok"))
        sock = os.stat(SVC.sock).st_mode & 0o777
        t.check(sock == 0o600, f"API socket 600 ({oct(sock)})")
        SVC.resume(); SVC.settle()
    t.check(API.info(fid) is not None, "server file untouched")


# ------------------------------------------------------------------------------- perf (risk: perf)
@scenario("EDGE-TR-01", "perf", "very deep tree (60 levels) created locally", tags=("slow",))
def tr01(t):
    deep = t.p(*[f"n{i:02d}" for i in range(60)])
    os.makedirs(deep); wf(os.path.join(deep, "fond.txt"), "fond")
    t0 = time.time()
    t.check(SVC.settle(120), f"settled in {time.time() - t0:.1f} s")
    t.check(API.meta(t.r(*[f"n{i:02d}" for i in range(60)], "fond.txt")) is not None, "server: the bottom file")
    t.same_tree()


@scenario("EDGE-TR-02", "perf", "1000 files written in one folder, then rm -r", tags=("slow",))
def tr02(t):
    os.mkdir(t.p("beaucoup"))
    t0 = time.time()
    for i in range(1000):
        wf(t.p("beaucoup", f"f{i:04d}.txt"), f"fichier {i}\n")
    tw = time.time() - t0
    t.check(SVC.settle(300), f"1000 files written in {tw:.1f} s, uploaded in {time.time() - t0:.1f} s")
    t.check(len(API.ls(t.r("beaucoup"))) == 1000, "server: 1000 files")
    # BUG-EDGE-8: a file orphaned in the database is missing from the mount, the server and the
    # dump alike (same_tree agrees on 999 + the folder): count what was written.
    n = len(os.listdir(t.p("beaucoup")))
    t.check(n == 1000, f"mount: the 1000 files written are listed ({n})")
    t.same_tree()
    bid = xattr(t.p("beaucoup"), "id")
    subprocess.run(["rm", "-r", t.p("beaucoup")], check=True)
    t0 = time.time()
    t.check(SVC.settle(120), f"rm -r settled in {time.time() - t0:.1f} s")
    t.check(API.info(bid)["trashed"] and API.ls(t.rpath) == [], "server: the folder in the trash, as one item")


def proc_fds(pid):
    return len(os.listdir(f"/proc/{pid}/fd"))


def proc_rss_kb(pid):
    # Memory the service allocated (RssAnon), not the files it maps (tantivy index files count
    # in VmRSS and the system takes them back when needed).
    for line in open(f"/proc/{pid}/status"):
        if line.startswith("RssAnon:"):
            return int(line.split()[1])
    return 0


@scenario("EDGE-TR-03", "perf", "long run (EDGE_SOAK_S, default 90 s): edits, reads, renames, deletes, server changes in a loop; descriptors and memory stay flat", tags=("slow",))
def tr03(t):
    dur = int(os.environ.get("EDGE_SOAK_S", "90"))
    pid = SVC.proc.pid
    samples, i, t0 = [], 0, time.time()
    while time.time() - t0 < dur:
        n = f"f{i % 20:02}.txt"
        wf(t.p(n), f"tour {i} " * (1 + i % 50))
        if i % 3 == 0 and os.path.exists(t.p(f"f{(i + 7) % 20:02}.txt")):
            rf(t.p(f"f{(i + 7) % 20:02}.txt"))
        if i % 5 == 0 and os.path.exists(t.p(n)):
            os.rename(t.p(n), t.p(f"r{i % 20:02}.txt"))
        if i % 7 == 0:
            for x in os.listdir(t.local):
                if x.startswith("r"):
                    os.unlink(t.p(x))
        if i % 4 == 0:
            API.create(t.id, f"srv{i}.txt", f"serveur {i}")
            SVC.kick()
        if i % 11 == 0:
            for c in API.children(t.id):
                if c["attributes"]["name"].startswith("srv"):
                    API.trash(c["id"])
        if i % 10 == 0:
            SVC.settle(30)
            samples.append((round(time.time() - t0), proc_fds(pid), proc_rss_kb(pid)))
        i += 1
    SVC.settle(60)
    samples.append((round(time.time() - t0), proc_fds(pid), proc_rss_kb(pid)))
    print("    samples (s, fds, rss_kb):", samples)
    warm = samples[len(samples) // 3] if len(samples) >= 3 else samples[0]
    end = samples[-1]
    t.check(end[1] <= warm[1] + 10, f"descriptors flat: {warm[1]} after warm-up, {end[1]} at the end ({i} rounds)")
    t.check(end[2] <= warm[2] + 30 * 1024, f"memory flat: {warm[2] // 1024} MB after warm-up, {end[2] // 1024} MB at the end")
    t.check(SVC.alive(), "service alive")
    t.same_tree()


# ------------------------------------------------------------------------------- auth (risk: auth)
@scenario("EDGE-AU-01", "auth", "device disconnected on the platform (OAuth client revoked) with unsent changes",
          tags=("restart",))
def au01(t):
    wf(t.p("x.txt"), "v1"); SVC.settle()
    SVC.pause()
    wf(t.p("x.txt"), "v2 non envoyée"); wf(t.p("nouveau.txt"), "nouveau")
    API.revoke_client(SVC.token)
    SVC.resume()
    for _ in range(40):
        if SVC.status().get("state") == "error":
            break
        time.sleep(0.25)
    s = SVC.status()
    t.check(s.get("error_kind") == "auth_expired", f"status error / auth_expired ({s.get('state')}, {s.get('error_kind')})")
    ops = SVC.ops()
    t.check(len([o for o in ops if o.get("state") != "failed"]) >= 2, f"changes still queued ({[o.get('state') for o in ops]})")
    t.check(rf(t.p("x.txt")) == "v2 non envoyée", "local content kept")
    # The user signs in again: new account, same database.
    SVC.stop(); SVC.start(token=TOK2); SVC.kick(); SVC.settle()
    t.check(API.content(API.meta(t.r("x.txt"))["id"]) == "v2 non envoyée".encode() and API.meta(t.r("nouveau.txt")),
            "after signing in again: everything sent")
    t.same_tree()



# ------------------------------------------------------------ shared drives (risk: drives)
# Drives owned by "edge2" and shared with edge read-write (tests/core/edge_drives.py, fresh for each
# run): A and B (two drives of one owner), R (edge is removed from it), L (turned read-only), P1/P2
# (same name). OWNER is edge2's API; API (edge, another client) uses the member routes. Each scenario
# works in its own folder of the drive, "<run>-<id>", created by the owner.
SD_DIR = "Drives partagés"


def needs_drives(fn):
    def wrapper(t):
        if not DRIVES:
            t.check(False, "shared drives missing: instance edge2 (bin/stack reset edge), see run.sh output")
            return
        fn(t)
    wrapper.__name__ = fn.__name__
    return wrapper


def dlocal(key, *parts):
    """Path in the mount of a drive (A, B, R, L: their name is unique)."""
    return os.path.join(MNT, SD_DIR, DRIVES[key]["name"], *parts)


def drive_folder(t, key):
    """The scenario's folder in drive `key` (created by the owner, seen by the service)."""
    did = OWNER.mkdir(DRIVES[key]["root_id"], f"{RUN}-{t.sid}")
    SVC.kick()
    ok = wait_for(lambda: os.path.isdir(dlocal(key, f"{RUN}-{t.sid}")), 60)
    SVC.settle()
    if not ok:
        raise RuntimeError(f"drive folder {key} not seen locally")
    return did, dlocal(key, f"{RUN}-{t.sid}")


def owner_member_index(key):
    """Index of edge among the members of drive `key` (owner's view)."""
    for d in OWNER.call("GET", "/sharings/drives")["data"]:
        if d["id"] == DRIVES[key]["sharing_id"]:
            for i, m in enumerate(d["attributes"]["members"]):
                if (m.get("instance") or "").rstrip("/") == API.base:
                    return i
    raise RuntimeError(f"edge is not a member of drive {key}")


def drives_move(api, item_id, is_dir, src_key, dst_key, dst_dir):
    """POST /sharings/drives/move by `api` (src_key None: from `api`'s personal drive)."""
    src = {"dir_id" if is_dir else "file_id": item_id}
    if src_key:
        src.update(instance=OWNER.base, sharing_id=DRIVES[src_key]["sharing_id"])
    body = {"source": src, "dest": {"instance": OWNER.base, "sharing_id": DRIVES[dst_key]["sharing_id"],
                                    "dir_id": dst_dir}}
    return api.call("POST", "/sharings/drives/move", json.dumps(body).encode(),
                    {"Content-Type": "application/json"})["data"]["id"]


def local_tree(path):
    """{relative path: (type, id)} of a local folder, ids from the xattr."""
    out = {}
    for d, dirs, files in os.walk(path):
        for n in dirs + files:
            p = os.path.join(d, n)
            out[p[len(path):]] = ("directory" if n in dirs else "file", xattr(p, "id"))
    return out


def same_drive_tree(t, dir_id, path, what, api=None):
    srv = {k: (v[0], v[1]) for k, v in (api or OWNER).tree(dir_id).items()}
    loc = local_tree(path)
    ok = srv == loc
    if not ok:
        for k in sorted(set(srv) | set(loc)):
            if srv.get(k) != loc.get(k):
                print(f"    DIFF {k!r} server={srv.get(k)} local={loc.get(k)}")
    return t.check(ok, f"{what} ({len(srv)} entries)")


def activity_kinds(n=100):
    return [a["kind"] for a in SVC.activity(n)]


@scenario("EDGE-SD-01", "drives", "folder (with files) moved by its owner into a drive: its files reach the member (H1)")
@needs_drives
def sd01(t):
    xid, xloc = drive_folder(t, "A")
    # Made in the owner's personal drive before the move, so that the drive's feed only
    # reports the folders (the server rewrites folders' paths, not files').
    rid = OWNER.mkdir(ROOT_ID, f"{RUN}-Rapports")
    OWNER.create(rid, "r1.txt", "rapport 1")
    sub = OWNER.mkdir(rid, "Annexes")
    OWNER.create(sub, "r2.txt", "annexe 2")
    body = {"source": {"dir_id": rid}, "dest": {"instance": OWNER.base,
            "sharing_id": DRIVES["A"]["sharing_id"], "dir_id": xid}}
    OWNER.call("POST", "/sharings/drives/move", json.dumps(body).encode(), {"Content-Type": "application/json"})
    SVC.kick(); SVC.settle(60)
    base = os.path.join(xloc, f"{RUN}-Rapports")
    t.check(os.path.isdir(os.path.join(base, "Annexes")), "local: the folder and its sub-folder")
    t.check(os.path.exists(os.path.join(base, "r1.txt")) and rf(os.path.join(base, "r1.txt")) == "rapport 1",
            "local: r1.txt, readable (listed through the drive's route)")
    t.check(os.path.exists(os.path.join(base, "Annexes", "r2.txt"))
            and rf(os.path.join(base, "Annexes", "r2.txt")) == "annexe 2", "local: Annexes/r2.txt")
    same_drive_tree(t, xid, xloc, "drive folder: local == server")


def sd_move_file(t, src, dst):
    """A pinned, cached file moved between two drives of one owner by another client."""
    sid_, sloc = drive_folder(t, src)
    did_, dloc = drive_folder(t, dst)
    fid = OWNER.create(sid_, "épinglé.txt", "contenu épinglé")
    SVC.kick(); SVC.settle()
    p = os.path.join(sloc, "épinglé.txt")
    t.check(wait_for(lambda: os.path.exists(p), 20), f"{src}: file seen")
    SVC.rpc("pin", {"local_path": p}); SVC.settle()
    ino = os.stat(p).st_ino
    t.check(rf(p) == "contenu épinglé", "pinned and read (cached)")
    fetched = activity_kinds(200).count("pinned_downloaded")
    SVC.pause()
    new_id = drives_move(API, fid, False, src, dst, did_)
    t.check(new_id == fid, f"server: same id after the move {src} -> {dst} (same owner)")
    SVC.resume(); SVC.kick(); SVC.settle()
    q = os.path.join(dloc, "épinglé.txt")
    t.check(os.path.exists(q) and not os.path.exists(p), f"local: now in {dst}")
    if os.path.exists(q):
        info = SVC.rpc("item.info", {"local_path": q})
        t.check(os.stat(q).st_ino == ino, "same inode (row kept, not dropped and recreated)")
        t.check(info.get("pinned") and info.get("available"), f"still pinned and available offline ({info.get('pinned')}, {info.get('available')})")
        t.check(activity_kinds(200).count("pinned_downloaded") == fetched, "nothing downloaded again")
    same_drive_tree(t, did_, dloc, f"{dst} folder: local == server")


@scenario("EDGE-SD-02", "drives", "pinned file moved from drive A to drive B (same owner) by another client: same inode, pin, cache (H2)")
@needs_drives
def sd02(t):
    sd_move_file(t, "A", "B")


@scenario("EDGE-SD-02b", "drives", "same, from drive B to drive A (the other feed order) (H2)")
@needs_drives
def sd02b(t):
    sd_move_file(t, "B", "A")


@scenario("EDGE-SD-03", "drives", "folder with files moved from drive A to B by another client, then a file edited locally: sent through B (H2, H1)")
@needs_drives
def sd03(t):
    aid, aloc = drive_folder(t, "A")
    bid, bloc = drive_folder(t, "B")
    fold = OWNER.mkdir(aid, "Dossier")
    fid = OWNER.create(fold, "f.txt", "v1")
    SVC.kick(); SVC.settle()
    t.check(wait_for(lambda: os.path.exists(os.path.join(aloc, "Dossier", "f.txt")), 20), "A: folder and file seen")
    ino = os.stat(os.path.join(aloc, "Dossier", "f.txt")).st_ino
    SVC.pause()
    drives_move(API, fold, True, "A", "B", bid)
    SVC.resume(); SVC.kick(); SVC.settle()
    f = os.path.join(bloc, "Dossier", "f.txt")
    t.check(os.path.exists(f) and os.stat(f).st_ino == ino, "local: B/Dossier/f.txt, same inode")
    wf(f, "v2 locale"); SVC.settle()
    t.check(OWNER.content(fid) == b"v2 locale", "server: the edit reached the file (through drive B's routes)")
    t.check(not [o for o in SVC.ops() if o.get("state") in ("failed", "refused")], "no refused or failed change")
    same_drive_tree(t, bid, bloc, "B folder: local == server")


@scenario("EDGE-SD-04", "data-loss", "cached file moved offline out of a drive, then the drive removed before the move is sent: kept (H3)")
@needs_drives
def sd04(t):
    rid, rloc = drive_folder(t, "R")
    OWNER.create(rid, "plan.txt", "plan de la réunion")
    wf(t.p("perso.txt"), "à moi")
    SVC.kick(); SVC.settle()
    p = os.path.join(rloc, "plan.txt")
    t.check(wait_for(lambda: os.path.exists(p), 20) and rf(p) == "plan de la réunion", "R: file seen and read (cached)")
    perso_id = xattr(t.p("perso.txt"), "id")
    SVC.pause()
    os.rename(p, t.p("plan.txt"))                       # out of the drive (not sent yet)
    os.rename(t.p("perso.txt"), os.path.join(rloc, "perso.txt"))  # into the drive (not sent yet)
    OWNER.call("DELETE", f"/sharings/{DRIVES['R']['sharing_id']}/recipients/{owner_member_index('R')}")
    SVC.resume(); SVC.kick()
    t.check(wait_for(lambda: not os.path.exists(dlocal("R")), 60), "drive R gone from the mount")
    SVC.kick(); SVC.settle(60)
    t.check(os.path.exists(t.p("plan.txt")) and rf(t.p("plan.txt")) == "plan de la réunion",
            "local: plan.txt still where it was moved, same content")
    m = API.meta(t.r("plan.txt"))
    t.check(m and API.content(m["id"]) == "plan de la réunion".encode(), "server: plan.txt created in the personal drive")
    t.check(os.path.exists(t.p("perso.txt")) and xattr(t.p("perso.txt"), "id") == perso_id,
            "local: perso.txt (moved into the drive) back at its place, same id")
    a = [x for x in SVC.activity(50) if x["kind"] == "share_removed"]
    t.check(a and a[0]["data"].get("kept_moved_out") == 1, f"activity share_removed: kept_moved_out = 1 ({a[:1]})")
    t.same_tree()


@scenario("EDGE-SD-05", "drives", "one drive unreachable (502): the personal drive and the other drive go on, the drive is named; deletions of the same owner wait (H4)", tags=("slow",))
@needs_drives
def sd05(t):
    with proxied() as proxy:
        aid, aloc = drive_folder(t, "A")
        bid, bloc = drive_folder(t, "B")
        OWNER.create(bid, "q.txt", "q")
        SVC.kick(); SVC.settle()
        t.check(wait_for(lambda: os.path.exists(os.path.join(bloc, "q.txt")), 20), "B: q.txt seen")
        ino = os.stat(os.path.join(bloc, "q.txt")).st_ino
        proxy.fail("GET", f"/sharings/drives/{DRIVES['A']['sharing_id']}/_changes", 502, times=10000)
        # The owner moves q.txt from B to A (B's feed reports it deleted; A cannot be read).
        body = {"source": {"instance": OWNER.base, "sharing_id": DRIVES["B"]["sharing_id"],
                           "file_id": xattr(os.path.join(bloc, "q.txt"), "id")},
                "dest": {"instance": OWNER.base, "sharing_id": DRIVES["A"]["sharing_id"], "dir_id": aid}}
        OWNER.call("POST", "/sharings/drives/move", json.dumps(body).encode(), {"Content-Type": "application/json"})
        OWNER.create(bid, "nouveau-b.txt", "b")
        wf(t.p("perso.txt"), "envoyé malgré la panne du drive A")
        t.check(wait_for(lambda: API.meta(t.r("perso.txt")), 40), "server: the personal file was sent")
        t.check(wait_for(lambda: os.path.exists(os.path.join(bloc, "nouveau-b.txt")), 30), "B: its new file arrived")
        s = wait_for(lambda: SVC.status() if SVC.status().get("state") == "warning" else None, 30) or SVC.status()
        names = [d.get("name") for d in s.get("drives_unavailable") or []]
        # P49: everything else synchronized -> a warning (orange), not an error.
        t.check(s.get("state") == "warning" and s.get("warning_kind") == "drive_unavailable" and names == ["Drive A"]
                and not s.get("error_kind"),
                f"status: warning naming the drive ({s.get('state')}, {s.get('warning_kind')}, {s.get('error_kind')}, {names})")
        t.check("drive_unavailable" in activity_kinds(), "activity drive_unavailable")
        t.check(os.path.exists(os.path.join(bloc, "q.txt")), "B: q.txt still shown (its deletion waits for A)")
        proxy.clear()
        SVC.kick()
        t.check(wait_for(lambda: SVC.status().get("state") == "up_to_date" and SVC.status().get("pending_ops") == 0, 60),
                "drive A back: up to date")
        q = os.path.join(aloc, "q.txt")
        t.check(os.path.exists(q) and not os.path.exists(os.path.join(bloc, "q.txt")), "local: q.txt now in A")
        t.check(os.path.exists(q) and os.stat(q).st_ino == ino, "same inode (moved, not dropped then recreated)")
        t.check("drive_available" in activity_kinds(), "activity drive_available")
        same_drive_tree(t, aid, aloc, "A folder: local == server")
        same_drive_tree(t, bid, bloc, "B folder: local == server")


@scenario("EDGE-SD-15", "drives", "one drive refused (403) while still listed: the deletions of the same owner's other drives do not wait for it (H4, Q11)", tags=("slow",))
@needs_drives
def sd15(t):
    with proxied() as proxy:
        aid, aloc = drive_folder(t, "A")
        bid, bloc = drive_folder(t, "B")
        OWNER.create(bid, "q.txt", "q")
        SVC.kick(); SVC.settle()
        t.check(wait_for(lambda: os.path.exists(os.path.join(bloc, "q.txt")), 20), "B: q.txt seen")
        proxy.fail("GET", f"/sharings/drives/{DRIVES['A']['sharing_id']}/_changes", 403, times=10000)
        # The owner moves q.txt from B to A (B's feed reports it deleted; A is refused to us).
        body = {"source": {"instance": OWNER.base, "sharing_id": DRIVES["B"]["sharing_id"],
                           "file_id": xattr(os.path.join(bloc, "q.txt"), "id")},
                "dest": {"instance": OWNER.base, "sharing_id": DRIVES["A"]["sharing_id"], "dir_id": aid}}
        OWNER.call("POST", "/sharings/drives/move", json.dumps(body).encode(), {"Content-Type": "application/json"})
        OWNER.create(bid, "nouveau-b.txt", "b")
        SVC.kick()
        t.check(wait_for(lambda: os.path.exists(os.path.join(bloc, "nouveau-b.txt")), 30), "B: its new file arrived")
        t.check(wait_for(lambda: not os.path.exists(os.path.join(bloc, "q.txt")), 30),
                "B: q.txt gone (its deletion does not wait for the refused drive A)")
        proxy.clear()
        SVC.kick()
        t.check(wait_for(lambda: SVC.status().get("state") == "up_to_date" and SVC.status().get("pending_ops") == 0, 60),
                "drive A readable again: up to date")
        t.check(wait_for(lambda: os.path.exists(os.path.join(aloc, "q.txt")), 30), "local: q.txt now in A")
        same_drive_tree(t, aid, aloc, "A folder: local == server")
        same_drive_tree(t, bid, bloc, "B folder: local == server")


@scenario("EDGE-SD-06", "drives", "move personal -> drive of another instance, answer lost (502 after the server did it), retried: no duplicate (H5)", tags=("slow",))
@needs_drives
def sd06(t):
    with proxied() as proxy:
        aid, aloc = drive_folder(t, "A")
        wf(t.p("m.txt"), "déplacé une seule fois"); SVC.settle()
        proxy.fail("POST", "/sharings/drives/move", 502, times=1, forward=True)
        os.rename(t.p("m.txt"), os.path.join(aloc, "m.txt"))
        t.check(wait_for(lambda: proxy.injected, 20), "the move reached the server, its answer was lost")
        SVC.kick(); SVC.settle(90)
        names = sorted(i["attributes"]["name"] for i in OWNER.children(aid))
        t.check(names == ["m.txt"], f"server: one m.txt in the drive ({names})")
        t.check(API.meta(t.r("m.txt")) is None, "server: no longer in the personal drive")
        t.check(sorted(os.listdir(aloc)) == ["m.txt"] and rf(os.path.join(aloc, "m.txt")) == "déplacé une seule fois",
                "local: once, with its content")
        t.check("forbidden" not in activity_kinds() and not SVC.ops(), "no « refused » change, queue empty")
        same_drive_tree(t, aid, aloc, "A folder: local == server")
        t.same_tree()


@scenario("EDGE-SD-07", "names", "two drives with the same name: both reachable under distinct local names (M1)")
@needs_drives
def sd07(t):
    OWNER.create(DRIVES["P1"]["root_id"], f"{RUN}-un.txt", "un")
    OWNER.create(DRIVES["P2"]["root_id"], f"{RUN}-deux.txt", "deux")
    SVC.kick(); SVC.settle()
    names = sorted(n for n in os.listdir(os.path.join(MNT, SD_DIR)) if n.startswith("Projet"))
    t.check(names == ["Projet", "Projet (2)"], f"local: Projet and Projet (2) ({names})")
    seen = {}
    for n in names:
        for f in os.listdir(os.path.join(MNT, SD_DIR, n)):
            if f.startswith(RUN):
                seen[f] = (n, rf(os.path.join(MNT, SD_DIR, n, f)))
    t.check(len(seen) == 2 and seen.get(f"{RUN}-un.txt", ("", ""))[1] == "un"
            and seen.get(f"{RUN}-deux.txt", ("", ""))[1] == "deux"
            and seen[f"{RUN}-un.txt"][0] != seen[f"{RUN}-deux.txt"][0], f"each drive shows its own file ({seen})")


@scenario("EDGE-SD-08", "drives", "drive turned read-only with pending edits: kept, one alert, conflict -> « Récupérés », send now, cancel (P35)", tags=("restart",))
@needs_drives
def sd08(t):
    lid, lloc = drive_folder(t, "L")
    ids = {n: OWNER.create(lid, n, f"{n} serveur v1") for n in ("n1.txt", "n2.txt", "n3.txt")}
    SVC.kick(); SVC.settle()
    t.check(wait_for(lambda: os.path.exists(os.path.join(lloc, "n3.txt")), 20), "L: files seen")
    idx = owner_member_index("L")
    sid = DRIVES["L"]["sharing_id"]
    # « Récupérés » is a folder of the personal drive, outside the run folder: only what this
    # run adds counts (and it is removed at the end).
    before = set(API.ls("/Récupérés/Drive Lecture") or [])
    SVC.pause()
    wf(os.path.join(lloc, "n1.txt"), "n1 version locale")
    wf(os.path.join(lloc, "n2.txt"), "n2 version locale")
    OWNER.call("POST", f"/sharings/{sid}/recipients/{idx}/readonly")
    SVC.resume(); SVC.kick()
    t.check(wait_for(lambda: SVC.status().get("refused_ops") == 2, 40), f"2 changes refused, kept ({SVC.status().get('refused_ops')})")
    kinds = activity_kinds()
    t.check(kinds.count("write_refused") == 1, f"one alert for the drive ({kinds.count('write_refused')})")
    t.check(sorted(i["attributes"]["name"] for i in OWNER.children(lid)) == ["n1.txt", "n2.txt", "n3.txt"],
            "server: nothing new in the drive (no conflict copy)")
    t.check(rf(os.path.join(lloc, "n1.txt")) == "n1 version locale", "local: our version still shown")
    r = SVC.rpc("drives.refused")
    t.check(len(r) == 1 and r[0]["name"] == "Drive Lecture" and r[0]["ops"] == 2, f"drives.refused: one entry, 2 changes ({r})")
    t.check(SVC.rpc("drives.refused.send", {"sharing_id": sid}).get("retried") == 2, "« Envoyer maintenant »: tried again")
    SVC.kick()
    t.check(wait_for(lambda: [o for o in SVC.ops() if o.get("state") == "refused"]
                     and all(o.get("attempts", 0) >= 2 for o in SVC.ops() if o.get("state") == "refused"), 30),
            "refused again (second attempt)")
    t.check(activity_kinds().count("write_refused") == 1, "refused again, still one alert")
    # The owner edits n1: modified on both sides in a read-only drive -> ours to « Récupérés ».
    OWNER.put(ids["n1.txt"], "n1 version du propriétaire")
    SVC.kick(); SVC.settle(40)
    t.check(rf(os.path.join(lloc, "n1.txt")) == "n1 version du propriétaire", "local n1: the server version")
    rec = sorted(set(API.ls("/Récupérés/Drive Lecture") or []) - before)
    t.check(len(rec) == 1 and rec[0].startswith("n1 (récupéré "), f"server: our n1 in « Récupérés/Drive Lecture » ({rec})")
    if rec:
        m = API.meta("/Récupérés/Drive Lecture/" + rec[0])
        t.check(m and API.content(m["id"]) == b"n1 version locale", "with our content")
    # Rights back: the service sees it (discovery at start) and sends n2 at once.
    OWNER.call("DELETE", f"/sharings/{sid}/recipients/{idx}/readonly")
    SVC.stop(); SVC.start(); SVC.kick(); SVC.settle(60)
    t.check(OWNER.content(ids["n2.txt"]) == b"n2 version locale", "writable again: n2 sent")
    t.check("drive_writable" in activity_kinds(), "activity drive_writable")
    # Read-only again with an edit of n3, then « Annuler ».
    SVC.pause()
    wf(os.path.join(lloc, "n3.txt"), "n3 version locale")
    OWNER.call("POST", f"/sharings/{sid}/recipients/{idx}/readonly")
    SVC.resume(); SVC.kick()
    t.check(wait_for(lambda: SVC.status().get("refused_ops") == 1, 40), "n3 refused")
    c = SVC.rpc("drives.refused.cancel", {"sharing_id": sid})
    t.check(c == {"cancelled": 1, "recovered": 1}, f"« Annuler »: {c}")
    SVC.kick(); SVC.settle(40)
    n3 = wait_for(lambda: rf(os.path.join(lloc, "n3.txt")) == "n3.txt serveur v1", 10)
    t.check(n3, f"local n3: back to the server version ({rf(os.path.join(lloc, 'n3.txt'))!r})")
    rec = sorted(set(API.ls("/Récupérés/Drive Lecture") or []) - before)
    t.check(any(n.startswith("n3 (récupéré ") for n in rec), f"server: n3 in « Récupérés/Drive Lecture » ({rec})")
    t.check(SVC.status().get("refused_ops") == 0, "nothing refused left")
    same_drive_tree(t, lid, lloc, "L folder: local == server")
    OWNER.call("DELETE", f"/sharings/{sid}/recipients/{idx}/readonly")
    m = API.meta("/Récupérés")
    if m:
        API.destroy(m["id"])


def sharing_of(key, filter_="all"):
    """The sharing of drive `key` as the service keeps it (`sharings.list`)."""
    for s in SVC.rpc("sharings.list", {"filter": filter_})["sharings"]:
        if s["id"] == DRIVES[key]["sharing_id"]:
            return s
    return None


def my_member(s):
    return next((m for m in s["attributes"].get("members") or [] if (m.get("instance") or "").rstrip("/") == API.base), {})


def is_read_only(key):
    return bool(my_member(sharing_of(key) or {"attributes": {}}).get("read_only"))


def write_refused(path):
    """True when the mount refuses a new file here (read-only drive: EACCES)."""
    try:
        wf(path, "x")
        os.unlink(path)
        return False
    except PermissionError:
        return True


@scenario("EDGE-SD-09", "drives", "sharings kept locally, realtime: a drive turned read-only is seen at once, pending change held before any refused write; writable again: sent (P6 b, P35)", tags=("restart",))
@needs_drives
def sd09(t):
    if not os.path.exists(TOK_FULL):
        t.check(False, "token-edge-full.json missing (run.sh)")
        return
    SVC.stop(); SVC.start(token=TOK_FULL, realtime=True)
    sid = DRIVES["L"]["sharing_id"]
    try:
        lid, lloc = drive_folder(t, "L")
        fid = OWNER.create(lid, "r.txt", "r serveur")
        SVC.kick(); SVC.settle()
        t.check(wait_for(lambda: os.path.exists(os.path.join(lloc, "r.txt")), 20), "L: file seen")
        s = wait_for(lambda: sharing_of("L"), 10)
        t.check(bool(s and s["attributes"].get("drive") and my_member(s) and not my_member(s).get("read_only")),
                "sharings.list: drive L with its members, edge writable")
        st = SVC.rpc("sharings.list", {"filter": "drives"})
        t.check(st["status"] == "ok" and bool(st["synced_at"]) and all(x["attributes"].get("drive") for x in st["sharings"]),
                f"sharings.list drives: {len(st['sharings'])} drives, synced")
        t.check(any(x["doctype"] == "io.cozy.sharings" and x["status"] == "ok" for x in SVC.rpc("mirror.status")),
                "mirror.status: io.cozy.sharings ok")
        idx = owner_member_index("L")
        # Without any write: rights seen through the realtime event on io.cozy.sharings.
        t0 = time.time()
        OWNER.call("POST", f"/sharings/{sid}/recipients/{idx}/readonly")
        seen = wait_for(lambda: is_read_only("L"), 20)
        dt = time.time() - t0
        t.check(bool(seen) and dt < 10, f"read-only seen by the service without polling nor write ({dt:.1f} s)")
        t.check(bool(wait_for(lambda: write_refused(os.path.join(lloc, "nouveau.txt")), 10)), "mount: new file refused (EACCES)")
        t.check("drive_read_only" in activity_kinds(), "activity drive_read_only")
        OWNER.call("DELETE", f"/sharings/{sid}/recipients/{idx}/readonly")
        t.check(bool(wait_for(lambda: not write_refused(os.path.join(lloc, "probe.txt")), 20)), "writable again: the mount accepts writes")
        SVC.settle()
        # A change queued while paused, then the drive turns read-only: held, never sent to a 403.
        SVC.pause()
        wf(os.path.join(lloc, "r.txt"), "r version locale")
        OWNER.call("POST", f"/sharings/{sid}/recipients/{idx}/readonly")
        time.sleep(2)  # the realtime event arrives while paused
        SVC.resume()
        t.check(bool(wait_for(lambda: SVC.status().get("refused_ops") == 1, 30)),
                f"the change is held as refused ({SVC.status().get('refused_ops')})")
        held = [o for o in SVC.ops() if o.get("state") == "refused"]
        t.check(bool(held) and (held[0].get("last_error") or "").startswith("read-only"),
                f"held before any request: no 403 from the server ({held[0].get('last_error') if held else None})")
        t.check(OWNER.content(fid) == b"r serveur", "server: unchanged")
        # Writable again: the held change is sent at once.
        OWNER.call("DELETE", f"/sharings/{sid}/recipients/{idx}/readonly")
        t.check(bool(wait_for(lambda: OWNER.content(fid) == b"r version locale", 30)), "writable again: the change reached the drive")
        t.check("drive_writable" in activity_kinds(), "activity drive_writable")
        SVC.settle()
        same_drive_tree(t, lid, lloc, "L folder: local == server")
    finally:
        try:
            OWNER.call("DELETE", f"/sharings/{sid}/recipients/{owner_member_index('L')}/readonly")
        except Exception:  # noqa: BLE001 - already writable
            pass
        SVC.stop(); SVC.start(token=TOK)


@scenario("EDGE-SD-10", "drives", "older authorization without io.cozy.sharings: realtime keeps working for the files, sharings read by polling (P6 b)", tags=("restart",))
@needs_drives
def sd10(t):
    SVC.stop(); SVC.start(token=TOK, realtime=True)
    try:
        t.check(bool(wait_for(lambda: "not allowed to watch it" in open(SVC.log).read(), 15)),
                "realtime: io.cozy.sharings refused, dropped (logged)")
        SVC.settle()
        t0 = time.time()
        API.create(t.id, "signal.txt", "via le temps réel")
        ok = wait_for(lambda: os.path.exists(t.p("signal.txt")), 15)
        t.check(bool(ok), f"files realtime still works ({time.time() - t0:.1f} s, no kick)")
        n = open(SVC.log).read().count("realtime: connected")
        t.check(n == 1, f"no reconnection loop ({n} connection)")
        st = SVC.rpc("sharings.list")
        t.check(st["status"] == "ok" and sharing_of("A") is not None,
                "sharings kept anyway (the listing route only needs io.cozy.files)")
    finally:
        SVC.stop(); SVC.start(token=TOK)


@scenario("EDGE-SD-11", "drives", "drive removed with a folder created and a rename made offline: named in the activity, files in « Récupérés » (P51)")
@needs_drives
def sd11(t):
    xid, xloc = drive_folder(t, "X")
    OWNER.create(xid, "a.txt", "a")
    SVC.kick(); SVC.settle()
    t.check(bool(wait_for(lambda: os.path.exists(os.path.join(xloc, "a.txt")), 20)), "X: file seen")
    SVC.pause()
    os.mkdir(os.path.join(xloc, "Nouveau dossier"))
    wf(os.path.join(xloc, "Nouveau dossier", "note.txt"), "note faite ici")
    os.rename(os.path.join(xloc, "a.txt"), os.path.join(xloc, "b.txt"))
    OWNER.call("DELETE", f"/sharings/{DRIVES['X']['sharing_id']}/recipients/{owner_member_index('X')}")
    SVC.resume(); SVC.kick()
    t.check(bool(wait_for(lambda: not os.path.exists(dlocal("X")), 60)), "drive X gone from the mount")
    SVC.kick(); SVC.settle(60)
    a = [x for x in SVC.activity(50) if x["kind"] == "drive_changes_dropped"]
    d = a[0]["data"] if a else {}
    t.check(any(f.endswith("/Nouveau dossier") for f in d.get("folders", [])), f"activity names the folder ({d.get('folders')})")
    t.check(any(r.get("from") == "a.txt" and r.get("path", "").endswith("/b.txt") for r in d.get("renames", [])),
            f"activity names the rename a.txt -> b.txt ({d.get('renames')})")
    rec = API.ls("/Récupérés/Drive Retiré 2") or []
    t.check(any(n.startswith("note") for n in rec), f"server: the new file in « Récupérés/Drive Retiré 2 » ({rec})")
    m = API.meta("/Récupérés")
    if m:
        API.destroy(m["id"])


def cache_rows(fid):
    """Cached contents of server id `fid` in the service's database (one per download kept)."""
    db = sqlite3.connect(f"file:{DATA}/twake.db?mode=ro", uri=True)
    try:
        return db.execute("SELECT count(*) FROM cache WHERE id = ?", (fid,)).fetchone()[0]
    finally:
        db.close()


def ids_below(path):
    """Server ids (xattr) of everything below `path`, symbolic links not followed."""
    out = []
    for d, dirs, files in os.walk(path):
        for n in dirs + files:
            p = os.path.join(d, n)
            if not os.path.islink(p):
                out.append(xattr(p, "id"))
    return out


@scenario("EDGE-SD-12", "drives", "drive nested in another drive: shown once inside it, link in « Drives partagés », one download, edits and moves through the enclosing drive, kept when the enclosing drive is left (P50)")
@needs_drives
def sd12(t):
    n, e = DRIVES.get("N"), DRIVES.get("E")
    if not n or not e:
        t.check(False, "nested drive N missing (tests/core/edge_drives.py setup)")
        return
    SVC.kick(); SVC.settle(60)
    inner = dlocal("E", n["folder"])
    link = os.path.join(MNT, SD_DIR, n["name"])
    t.check(wait_for(lambda: os.path.isfile(os.path.join(inner, "budget.txt")), 60),
            f"inside the enclosing drive: {SD_DIR}/{e['name']}/{n['folder']}/budget.txt")
    t.check(os.path.islink(link), f"« {SD_DIR}/{n['name']} » is a link (not a second copy)")
    target = os.readlink(link) if os.path.islink(link) else ""
    t.check(target == f"{e['name']}/{n['folder']}", f"relative target ({target!r})")
    t.check(os.path.realpath(link) == os.path.realpath(inner), "the link leads to the folder inside the enclosing drive")
    t.check(sorted(os.listdir(link)) == sorted(os.listdir(inner)) == ["2026", "budget.txt"],
            f"same content through the link ({sorted(os.listdir(link)) if os.path.isdir(link) else None})")
    ids = ids_below(os.path.join(MNT, SD_DIR))
    t.check(len(ids) == len(set(ids)), f"every item once in « {SD_DIR} » ({len(ids)} items)")
    fid = xattr(os.path.join(inner, "budget.txt"), "id")
    # One download: read through the link and through the folder.
    t.check(rf(os.path.join(link, "budget.txt")) == "budget 2027", "read through the link")
    t.check(rf(os.path.join(inner, "budget.txt")) == "budget 2027", "read inside the enclosing drive")
    t.check(os.stat(os.path.join(link, "budget.txt")).st_ino == os.stat(os.path.join(inner, "budget.txt")).st_ino,
            "same inode both ways")
    t.check(cache_rows(fid) == 1, f"one cached content ({cache_rows(fid)})")
    # Edit through the link: sent (through the enclosing drive's routes).
    wf(os.path.join(link, "budget.txt"), "budget 2027 revu"); SVC.settle()
    t.check(OWNER.content(fid) == "budget 2027 revu".encode(), "server: edit made through the link")
    # Local move out of the nested drive into the enclosing one: same id, no refusal.
    os.rename(os.path.join(inner, "2026", "bilan.txt"), dlocal("E", "bilan.txt")); SVC.settle()
    moved = OWNER.info(xattr(dlocal("E", "bilan.txt"), "id"))
    t.check(moved and moved["dir_id"] == e["root_id"] and moved["name"] == "bilan.txt",
            f"server: bilan.txt moved to the enclosing drive's root ({moved})")
    t.check(not [o for o in SVC.ops() if o.get("state") in ("failed", "refused")], "no refused or failed change")
    # A change by the owner inside the nested drive: seen once, through both paths.
    OWNER.create(n["root_id"], "nouveau.txt", "du propriétaire"); SVC.kick(); SVC.settle()
    t.check(wait_for(lambda: os.path.exists(os.path.join(inner, "nouveau.txt")), 30)
            and os.path.exists(os.path.join(link, "nouveau.txt")), "owner's new file: seen, also through the link")
    # The link is local: not on the server, not removable, not renamable.
    t.check(API.meta(f"/{SD_DIR}") is None, f"server: no « {SD_DIR} » folder")
    t.check(n["name"] not in [c["attributes"]["name"] for c in OWNER.children(e["root_id"])],
            "server: no link in the enclosing drive")
    for what, op in (("removed", lambda: os.unlink(link)),
                     ("renamed", lambda: os.rename(link, os.path.join(MNT, SD_DIR, "autre")))):
        try:
            op()
            t.check(False, f"the link cannot be {what}")
        except OSError as x:
            t.check(x.errno == errno.EACCES, f"the link cannot be {what} (EACCES: {x.errno})")
    # Pinned file, then edge leaves the enclosing drive: the nested drive takes its content back.
    p = os.path.join(inner, "budget.txt")
    SVC.rpc("pin", {"local_path": p}); SVC.settle()
    ino = os.stat(p).st_ino
    OWNER.call("DELETE", f"/sharings/{e['sharing_id']}/recipients/{owner_member_index('E')}")
    SVC.kick()
    t.check(wait_for(lambda: not os.path.exists(dlocal("E")), 90), "enclosing drive gone from the mount")
    SVC.kick(); SVC.settle(60)
    real = os.path.join(MNT, SD_DIR, n["name"])
    t.check(os.path.isdir(real) and not os.path.islink(real), f"« {SD_DIR}/{n['name']} » is now the drive itself")
    q = os.path.join(real, "budget.txt")
    t.check(os.path.exists(q) and os.stat(q).st_ino == ino, "same inode (rows handed over, not downloaded again)")
    if os.path.exists(q):
        info = SVC.rpc("item.info", {"local_path": q})
        t.check(info.get("pinned") and info.get("available"), f"still pinned and available offline ({info.get('pinned')}, {info.get('available')})")
        t.check(cache_rows(fid) == 1, "still one cached content")
    same_drive_tree(t, n["root_id"], real, "nested drive on its own: local == server")
    wf(q, "budget 2027 après"); SVC.settle()
    t.check(OWNER.content(fid) == "budget 2027 après".encode(), "server: edit sent through the nested drive itself")


@scenario("EDGE-SD-13", "drives", "drive inside a folder shared with us: shown once, in the folder, link in « Drives partagés » (P50)")
@needs_drives
def sd13(t):
    d = DRIVES.get("FD")
    if not d:
        t.check(False, "drive inside a shared folder missing (tests/core/edge_drives.py setup, see its log)")
        return
    fs = d["folder_sharing"]
    SVC.kick(); SVC.settle(60)
    folder = os.path.join(MNT, fs["name"], d["folder"])
    link = os.path.join(MNT, SD_DIR, d["name"])
    t.check(wait_for(lambda: os.path.isfile(os.path.join(folder, "note.txt")), 90),
            f"in the shared folder: {fs['name']}/{d['folder']}/note.txt")
    SVC.kick(); SVC.settle(60)
    t.check(wait_for(lambda: os.path.islink(link), 30), f"« {SD_DIR}/{d['name']} » is a link")
    target = os.readlink(link) if os.path.islink(link) else ""
    t.check(target == f"../{fs['name']}/{d['folder']}", f"relative target ({target!r})")
    t.check(os.path.isdir(link) and sorted(os.listdir(link)) == ["note.txt"], "content through the link")
    t.check(xattr(folder, "id") == fs.get("replica_id"), "the link leads to the replica of the shared folder")
    links = SVC.rpc("drives.links")
    t.check(any(x["sharing_id"] == d["sharing_id"] and x["enclosure"] == f"folder:{fs['sharing_id']}" for x in links),
            f"RPC drives.links ({links})")
    wf(os.path.join(link, "note.txt"), "note modifiée"); SVC.settle()
    fid = d["root_id"]
    t.check(wait_for(lambda: "note modifiée".encode() in b"".join(
        OWNER.content(c["id"]) for c in OWNER.children(fid) if c["attributes"]["name"] == "note.txt"), 90),
        "owner: the edit reached the drive's file (through the folder sharing)")


@scenario("EDGE-SD-14", "data-loss", "folder sharing (not a drive) left by force with pending changes: nothing lost, local == server", tags=("restart",))
@needs_drives
def sd14(t):
    fr = DRIVES.get("FR")
    if not fr:
        t.check(False, "folder sharing FR missing (tests/core/edge_drives.py setup, see its log)")
        return
    SVC.kick(); SVC.settle(60)
    local = os.path.join(MNT, fr["name"])
    t.check(wait_for(lambda: os.path.isfile(os.path.join(local, "a.txt")), 90), f"shared folder in the mount: {fr['name']}/a.txt")
    rf(os.path.join(local, "a.txt"))
    SVC.pause()
    wf(os.path.join(local, "a.txt"), "modifié par le membre")
    wf(os.path.join(local, "nouveau.txt"), "créé par le membre")
    os.mkdir(os.path.join(local, "Sous")); wf(os.path.join(local, "Sous", "c.txt"), "dans un sous-dossier")
    s = OWNER.call("GET", f"/sharings/{fr['sharing_id']}")["data"]
    idx = next(i for i, m in enumerate(s["attributes"]["members"]) if m.get("email", "").startswith(os.environ.get("EDGE_INSTANCE", "edge") + "@"))
    OWNER.call("DELETE", f"/sharings/{fr['sharing_id']}/recipients/{idx}")
    time.sleep(2)
    SVC.resume(); SVC.kick(); SVC.settle(90); SVC.kick(); SVC.settle(60)
    # Every content written by the member is on its instance: in its copy of the folder or in « Récupérés ».
    found = {}
    for root in [fr["replica_root"]] + ([m["id"]] if (m := API.meta("/Récupérés")) else []):
        for p, (typ, fid, _) in API.tree(root).items():
            if typ == "file":
                found.setdefault(API.content(fid).decode(errors="replace"), []).append(p)
    for content in ("modifié par le membre", "créé par le membre", "dans un sous-dossier"):
        t.check(content in found, f"kept on the member's instance: « {content} » ({found.get(content)})")
    bad = [o for o in SVC.ops() if o.get("state") in ("failed", "refused", "conflict")]
    t.check(not bad, f"no failed / refused / parked change ({bad[:3]})")
    st = SVC.status()
    t.check(st.get("state") in ("up_to_date", "warning"), f"state {st.get('state')} ({st.get('error_kind') or st.get('warning_kind')})")
    t0 = time.time()
    seen = False
    while not seen and time.time() - t0 < 80:
        SVC.kick(); time.sleep(2)
        seen = any(a.get("kind") == "share_removed" for a in SVC.activity(100))
    t.check(seen, f"activity: share removed (sharings re-read every minute; {time.time() - t0:.0f} s)")
    if os.path.isdir(local):
        same_drive_tree(t, fr["replica_root"], local, "member's copy: local == server", api=API)


# -------------------------------------------------------------------------------------------- main
def main():
    global API, SVC, RUN, DEFAULT_ROUTE, PROXY, OWNER, DRIVES
    API = Api(TOK_API)
    DRIVES, OWNER = None, None
    if os.path.exists(f"{OUT}/edge-drives.json") and os.path.exists(f"{OUT}/token-edge-owner.json"):
        DRIVES = json.load(open(f"{OUT}/edge-drives.json"))
        OWNER = Api(f"{OUT}/token-edge-owner.json")
    SVC = Service()
    PROXY = FaultProxy(API.base)
    DEFAULT_ROUTE = subprocess.run(["ip", "route", "show", "default"], capture_output=True, text=True).stdout.strip()
    only = [x for x in os.environ.get("EDGE_ONLY", "").split(",") if x]
    chosen = [s for s in SCENARIOS if not only or any(s["id"].startswith(o) for o in only)]
    # AU-01 revokes the service's OAuth client: always last.
    chosen.sort(key=lambda s: s["id"] == "EDGE-AU-01")
    # twake-core evicts the cache when less than 1 GB is free: stay above it in normal operation.
    for d, size in ((DATA, "1300m"), (CACHE, "1300m")):
        os.makedirs(d, exist_ok=True)
        subprocess.run(["mount", "-t", "tmpfs", "-o", f"size={size},mode=700", "tmpfs", d], check=True)
    os.makedirs(MNT, exist_ok=True)
    RUN = f"edge-{time.strftime('%Y%m%d-%H%M%S')}"
    run_id = API.mkdir(ROOT_ID, RUN)
    env = dict(os.environ, TWAKE_TOKEN_FILE=TOK)
    subprocess.run(["twake-sync", "--data-dir", DATA, "--cache-dir", CACHE, "sync"], env=env, check=True,
                   capture_output=True)
    SVC.start()
    results = []
    for s in chosen:
        t = Ctx(s["id"])
        print(f"\n=== {s['id']} [{s['risk']}] {s['title']} ===", flush=True)
        t0 = time.time()
        err = None
        try:
            if not SVC.alive():
                SVC.start()
            try:
                SVC.resume()
            except Exception:
                pass
            os.mkdir(t.local)
            SVC.settle()
            t.id = xattr(t.local, "id")
            s["fn"](t)
        except Exception as e:  # noqa: BLE001 - a scenario error is a failure, the run goes on
            err = f"{type(e).__name__}: {e}"
            traceback.print_exc()
            t.checks.append((False, "exception: " + err))
            subprocess.run(["tc", "qdisc", "del", "dev", "eth0", "root"], capture_output=True)
            if subprocess.run(["ip", "link", "show", "eth0"], capture_output=True, text=True).stdout.find("state DOWN") >= 0:
                net(True)
        ok = all(c for c, _ in t.checks) and t.checks
        verdict = ("XPASS" if ok else "XFAIL") if s["xfail"] else ("PASS" if ok else "FAIL")
        dt = time.time() - t0
        print(f"{verdict:5} {s['id']} {s['title']} ({dt:.1f} s)" + (f"  [{s['xfail']}]" if s["xfail"] else ""), flush=True)
        results.append({"id": s["id"], "risk": s["risk"], "title": s["title"], "tags": s["tags"], "verdict": verdict,
                        "seconds": round(dt, 1), "xfail": s["xfail"],
                        "failed_checks": [w for c, w in t.checks if not c]})
    SVC.stop()
    if os.environ.get("EDGE_KEEP") != "1":
        try:
            API.destroy(run_id)
            API.empty_trash()
        except Exception as e:  # noqa: BLE001
            print("cleanup:", e)
    json.dump({"run": RUN, "results": results}, open(f"{OUT}/edge-results.json", "w"), ensure_ascii=False, indent=1)
    print("\n| id | risk | verdict | s |\n|---|---|---|---|")
    for r in results:
        print(f"| {r['id']} | {r['risk']} | {r['verdict']} | {r['seconds']} |")
    n = {v: sum(r["verdict"] == v for r in results) for v in ("PASS", "FAIL", "XFAIL", "XPASS")}
    print(f"\n=== edge: {n['PASS']} passed, {n['FAIL']} failed, {n['XFAIL']} known failures, {n['XPASS']} unexpected passes ===")
    for d in (DATA, CACHE):
        subprocess.run(["umount", "-l", d], capture_output=True)
    return n["FAIL"]


if __name__ == "__main__":
    sys.exit(main())
