#!/usr/bin/env python3
"""Model-based random tests of the sync engine (« fuzz », docs/tests/catalogue.md § 2 bis).

Runs INSIDE tdesk-e2e:22.04 (FUSE), started by `ONLY=fuzz tests/core/run.sh`, against the dedicated EMPTY
instance "robust" (`bin/stack reset robust`; FUZZ_INSTANCE in run.sh). Stdlib only.

A *case* is generated from a seed: a small starting tree, then rounds. In a round, three actors work AT THE SAME
TIME on the same folder:
  - "a" and "b": two twake-sync services (two computers of the same user, own OAuth clients, own mounts), each
    driven through its mount like a user (create, overwrite, append, atomic save, rename, case change, move,
    delete, mkdir, folder rename / move / rm -r, reads that download on demand; non-ASCII names, NFC and NFD);
  - "s": the platform through the files API, as Twake Drive web does (create, PUT, rename, move, trash,
    destroy, mkdir, folder trash);
while a *chaos* schedule disturbs the services: each talks to the instance through its own ChaosProxy, which can
cut it off (connections dropped), answer 5xx / 429, lose answers (the server did the work, the client gets 502),
truncate downloads, slow everything down; and the services get killed (-9) and restarted.
After the round, everything is healed and the run waits for stabilisation, then checks the invariants:
  I1 tree      each service's database == its mount == the server, below the case folder (and a == b);
  I2 content   no content lost: every content written (each write carries a unique token) is on the server, in a
               conflict copy or in « Récupérés », unless an actor that had SEEN it overwrote or deleted it;
  I3 dupes     no unexplained duplicate: a token in two files only when the extra ones are conflict copies or
               recovered files; no « name (2) » nobody asked for; no « .twake-swap » leftover;
  I4 queue     both queues empty (pending, failed, refused);
  I5 health    services alive, no panic in their logs, no unexpected error returned to a local operation
               (anything but the races ENOENT / EEXIST / ENOTEMPTY ..., and EIO on reads while disturbed);
  I6 liveness  stabilisation within FUZZ_SETTLE seconds.
A failing case is saved (case.json), then reduced automatically (delta debugging over its actions and chaos
events, fresh services and folder at each attempt) into minimal.json and a readable recipe (recipe.txt) to write
the matching EDGE-* regression scenario. Same seed => same case (same actions and schedule); thread timing is not
reproducible, so a reduced case is replayed FUZZ_CONFIRM times and its reproduction rate reported.

Env: FUZZ_PROFILE=short|long   short: ~4 min (bin/test core-fuzz); long: night run (bin/test core-fuzz-long)
     FUZZ_SEED=<int>           base seed (default: time); case i uses seed*1000+i
     FUZZ_BUDGET=<s>           stop starting new cases after this time (profile default)
     FUZZ_CASES=<n>            at most n cases
     FUZZ_ROUNDS / FUZZ_ACTIONS / FUZZ_CHAOS   rounds per case, actions per actor per round, chaos events per
                               service per round
     FUZZ_REPLAY=/out/<file>   replay this case (case.json or minimal.json) instead of generating
     FUZZ_VERBOSE=1            services log at debug level (twake-sync -v), local bases copied into the case folder
     FUZZ_SHRINK=0|1           reduce failing cases (default 1); FUZZ_SHRINK_BUDGET=<s>
     FUZZ_KEEP=1               keep the server folders
Inputs (/out): token-fuzz-a.json, token-fuzz-b.json (accounts of the two services), token-fuzz-api.json.
Output: /out/fuzz/report.json, /out/fuzz/report.html, /out/fuzz/<case>/{case,minimal}.json, recipe.txt, logs.
"""
import base64
import errno
import hashlib
import html
import http.client
import http.server
import json
import os
import random
import re
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import threading
import time
import traceback
import unicodedata
import urllib.error
import urllib.parse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from edge import Api  # noqa: E402  (the platform seen by "another client")

OUT = "/out"
FZ = f"{OUT}/fuzz"
ROOT_ID = "io.cozy.files.root-dir"
TOKEN_RE = re.compile(rb"FZ\{(\d+)\.(\d+)\}")
SUFFIX_RE = re.compile(r" \(\d+\)(\.[^.]*)?$")


def is_conflict_name(path, renamed=()):
    """A conflict copy (« name (conflit <device> <date>).ext », any case: a user may change its case), or a
    file an actor renamed from one."""
    base = unicodedata.normalize("NFC", os.path.basename(path)).lower()
    return "(conflit " in base or base in renamed
RECOVERED = "Récupérés"
PROFILES = {
    "short": {"budget": 200, "rounds": 3, "actions": 10, "chaos": 1, "shrink_budget": 300, "cases": 0},
    "long": {"budget": 3 * 3600, "rounds": 6, "actions": 25, "chaos": 3, "shrink_budget": 1500, "cases": 0},
}
SETTLE = int(os.environ.get("FUZZ_SETTLE", "180"))
# Errors a local operation may get because of the other actors (races), never a finding.
RACE_ERRNOS = {errno.ENOENT, errno.EEXIST, errno.ENOTEMPTY, errno.EISDIR, errno.ENOTDIR, errno.EINVAL, errno.EXDEV,
               errno.EBUSY}

# Names: ASCII, accents (NFC and NFD), case variants, CJK, emoji, spaces, several dots.
FILE_NAMES = ["a.txt", "A.txt", "b.md", "note.txt", "Note.txt", "été.txt", unicodedata.normalize("NFD", "été.txt"),
              "Ünïcødé ok.md", "日本語.txt", "fête 🎉.txt", " espace devant.txt", "archive.tar.gz", "sans extension",
              "rapport final.odt", "x"]
DIR_NAMES = ["D", "d", "Dossier", "Été", unicodedata.normalize("NFD", "Été"), "Ω docs", "sub", "Projets 2027"]


def log(*a):
    print(*a, flush=True)


# ------------------------------------------------------------------------------------------- tokens
def content_for(case_no, tok, size):
    """Unique content of a write: its token, then filler (deterministic, never matching TOKEN_RE)."""
    head = f"FZ{{{case_no}.{tok}}}\n".encode()
    seed = hashlib.sha256(f"{case_no}.{tok}".encode()).hexdigest().encode()
    filler = (seed * (size // len(seed) + 1))[:max(0, size - len(head))]
    return head + filler


def tokens_of(data):
    return {f"{a.decode()}.{b.decode()}" for a, b in TOKEN_RE.findall(data or b"")}


# -------------------------------------------------------------------------------------------- proxy
class ChaosProxy:
    """HTTP proxy on 127.0.0.1 in front of the instance (https), one per service. Modes, switched by the chaos
    schedule: down (connections dropped without an answer), errors (5xx / 429 + Retry-After, not forwarded),
    lost (write requests forwarded, then 502: done by the server, the client does not know), truncate (downloads
    cut in the middle), slow (delay before each request)."""

    def __init__(self, upstream, name, seed):
        u = urllib.parse.urlparse(upstream)
        self.host, self.port, self.name = u.hostname, u.port or 443, name
        self.mode, self.lock, self.rng = None, threading.Lock(), random.Random(seed)
        self.counts = {}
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

            def _reply(self, status, headers, data, cut=False):
                self.send_response(status)
                for k, v in headers:
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                if cut:  # announce everything, send half, hang up
                    self.wfile.write(data[:len(data) // 2])
                    self.wfile.flush()
                    self.close_connection = True
                    try:
                        self.connection.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                    return
                self.wfile.write(data)

            def _any(self):
                body = self._body()
                mode, verdict = proxy.decide(self.command, self.path)
                if verdict == "drop":
                    self.close_connection = True
                    try:
                        self.connection.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                    return
                if verdict == "slow":
                    time.sleep(proxy.rng_uniform(0.3, 1.5))
                eh = [("Content-Type", "application/vnd.api+json")]
                if isinstance(verdict, int):
                    if verdict in (429, 503):
                        eh.append(("Retry-After", "1"))
                    err = json.dumps({"errors": [{"status": str(verdict), "title": "injected by fuzz"}]}).encode()
                    return self._reply(verdict, eh, err)
                skip = {"host", "connection", "keep-alive", "proxy-connection", "transfer-encoding", "content-length"}
                h = {k: v for k, v in self.headers.items() if k.lower() not in skip}
                conn = http.client.HTTPSConnection(proxy.host, proxy.port, timeout=120,
                                                   context=ssl.create_default_context())
                try:
                    conn.request(self.command, self.path, body=body, headers=h)
                    r = conn.getresponse()
                    data = r.read()
                    hs = [(k, v) for k, v in r.getheaders() if k.lower() not in skip]
                except OSError:
                    self.close_connection = True
                    return
                finally:
                    conn.close()
                if verdict == "lost":
                    err = json.dumps({"errors": [{"status": "502", "title": "answer lost (fuzz)"}]}).encode()
                    return self._reply(502, eh, err)
                self._reply(r.status, hs, data, cut=(verdict == "cut" and r.status == 200 and len(data) > 1))

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_HEAD = _any

        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.srv.daemon_threads = True
        self.url = f"http://127.0.0.1:{self.srv.server_port}"
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def rng_uniform(self, a, b):
        with self.lock:
            return self.rng.uniform(a, b)

    def decide(self, method, path):
        with self.lock:
            m = self.mode
            v = None
            if m == "down":
                v = "drop"
            elif m == "errors" and self.rng.random() < 0.5:
                v = self.rng.choice([500, 502, 503, 429])
            elif m == "lost" and method in ("POST", "PUT", "PATCH", "DELETE") and self.rng.random() < 0.5:
                v = "lost"
            elif m == "truncate" and method == "GET" and "/files/download" in path and self.rng.random() < 0.7:
                v = "cut"
            elif m == "slow":
                v = "slow"
            if v is not None:
                k = f"{m}:{v}"
                self.counts[k] = self.counts.get(k, 0) + 1
            return m, v

    def set(self, mode):
        with self.lock:
            self.mode = mode


# ------------------------------------------------------------------------------------------ service
class Svc:
    """One twake-sync service ("a computer"): own data dir, cache, mount point, account, proxy."""

    def __init__(self, name, token, proxy, workdir):
        self.name, self.proxy = name, proxy
        self.data, self.cache, self.mnt = f"{workdir}/data-{name}", f"{workdir}/cache-{name}", f"/mnt/fz-{name}"
        self.proc, self.n, self.epoch, self.down = None, 0, 0, False
        self.gate = threading.Condition()
        self.busy = 0
        for d in (self.data, self.cache):
            os.makedirs(d, mode=0o700, exist_ok=True)
        os.makedirs(self.mnt, exist_ok=True)
        tok = json.load(open(token))
        tok["instance"] = proxy.url
        self.token = f"{workdir}/token-{name}.json"
        with open(os.open(self.token, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
            json.dump(tok, f)
        self.logs = []

    @property
    def sock(self):
        return f"{self.data}/twake-sync.sock"

    def start(self):
        self.n += 1
        logf = f"{self.data}/../mount-{self.name}-{self.n}.log"
        self.logs.append(logf)
        if os.path.exists(self.sock):
            os.unlink(self.sock)
        env = dict(os.environ, TWAKE_TOKEN_FILE=self.token, RUST_BACKTRACE="1")
        self.proc = subprocess.Popen(
            ["twake-sync"] + (["-v"] if os.environ.get("FUZZ_VERBOSE") else []) + ["--data-dir", self.data, "--cache-dir", self.cache, "mount", self.mnt, "--poll", "3",
             "--no-realtime"], stdout=open(logf, "w"), stderr=subprocess.STDOUT, env=env)
        t0 = time.time()
        while time.time() - t0 < 120:
            if os.path.ismount(self.mnt) and os.path.exists(self.sock):
                return
            if self.proc.poll() is not None:
                break
            time.sleep(0.1)
        raise RuntimeError(f"service {self.name} did not come up, see {logf}")

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.send_signal(signal.SIGTERM)
            try:
                self.proc.wait(30)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
        subprocess.run(["fusermount3", "-u", "-z", self.mnt], capture_output=True)

    def kill9(self):
        """Crash: no new local operation starts, the process dies (operations in flight fail), unmount."""
        with self.gate:
            self.down = True
            self.epoch += 1
        if self.proc and self.proc.poll() is None:
            self.proc.send_signal(signal.SIGKILL)
            self.proc.wait()
        subprocess.run(["fusermount3", "-u", "-z", self.mnt], capture_output=True)
        with self.gate:
            self.gate.wait_for(lambda: self.busy == 0, 60)

    def revive(self):
        self.start()
        with self.gate:
            self.down = False
            self.gate.notify_all()

    def alive(self):
        return self.proc is not None and self.proc.poll() is None

    def enter(self, timeout=60):
        """A local operation starts (waits while the service is down). Returns the epoch, or None."""
        with self.gate:
            if not self.gate.wait_for(lambda: not self.down, timeout):
                return None
            self.busy += 1
            return self.epoch

    def leave(self):
        with self.gate:
            self.busy -= 1
            self.gate.notify_all()

    def status(self):
        try:
            return json.load(open(f"{self.data}/status.json"))
        except (OSError, ValueError):
            return {}

    def settled(self, t0):
        """Up to date with an empty queue, at the end of a cycle begun after t0: the one already running
        may have read the server before the last changes."""
        s = self.status()
        return s.get("state") == "up_to_date" and s.get("pending_ops") == 0 and s["at"] - s["last_cycle_s"] > t0

    def kick(self):
        p = os.path.join(self.mnt, f".kick-{time.time_ns()}")
        try:
            open(p, "w").close()
            os.unlink(p)
        except OSError:
            pass

    def dump(self):
        r = subprocess.run(["twake-sync", "--data-dir", self.data, "dump"], capture_output=True, text=True)
        try:
            return json.loads(r.stdout)["entries"]
        except (ValueError, KeyError):
            return {}

    def ops(self):
        r = subprocess.run(["twake-sync", "--data-dir", self.data, "ops", "--all"], capture_output=True, text=True)
        return [json.loads(x) for x in r.stdout.splitlines() if x.strip()]

    def panics(self):
        out = []
        for lf in self.logs:
            try:
                for line in open(lf, errors="replace"):
                    if "panicked" in line:
                        out.append(line.strip()[:300])
            except OSError:
                pass
        return out


# ---------------------------------------------------------------------------------------- generation
LOCAL_KINDS = [("create", 14), ("overwrite", 10), ("append", 5), ("atomic", 5), ("rename", 7), ("case", 3),
               ("move", 7), ("delete", 6), ("mkdir", 6), ("rendir", 3), ("mvdir", 3), ("rmdir", 1), ("read", 8)]
SERVER_KINDS = [("create", 12), ("put", 10), ("append", 4), ("rename", 6), ("move", 6), ("trash", 5),
                ("destroy", 1), ("mkdir", 5), ("rendir", 3), ("mvdir", 2), ("trashdir", 1)]
CHAOS_KINDS = [("down", 4), ("errors", 3), ("lost", 3), ("truncate", 2), ("slow", 2), ("kill", 3)]


def pick(rng, kinds):
    return rng.choices([k for k, _ in kinds], [w for _, w in kinds])[0]


def size_class(rng):
    r = rng.random()
    return rng.randint(20, 400) if r < 0.6 else rng.randint(400, 20000) if r < 0.92 else rng.randint(200_000, 1_500_000)


def gen_case(seed, prof):
    rng = random.Random(seed)
    tok = [0]

    def nt():
        tok[0] += 1
        return tok[0]

    init = {"dirs": [], "files": []}
    for d in rng.sample(["D", "Dossier", "Été", "Ω docs"], 2):
        init["dirs"].append(d)
        if rng.random() < 0.5:
            init["dirs"].append(f"{d}/sub")
    for _ in range(rng.randint(4, 7)):
        parent = rng.choice([""] + init["dirs"])
        name = rng.choice(FILE_NAMES)
        p = f"{parent}/{name}" if parent else name
        if p not in [f["path"] for f in init["files"]]:
            init["files"].append({"path": p, "tok": nt(), "size": size_class(rng)})
    rounds = []
    for _ in range(prof["rounds"]):
        rnd = {"actors": {}, "chaos": {}}
        for actor, kinds in (("a", LOCAL_KINDS), ("b", LOCAL_KINDS), ("s", SERVER_KINDS)):
            acts = []
            for _ in range(prof["actions"]):
                k = pick(rng, kinds)
                act = {"k": k, "u": round(rng.random(), 4), "v": round(rng.random(), 4),
                       "pause": rng.choice([0, 0, 50, 100, 200, 400, 1500])}
                if k in ("create", "mkdir", "rename", "rendir", "case"):
                    act["name"] = rng.choice(DIR_NAMES if k in ("mkdir", "rendir") else FILE_NAMES)
                if k in ("create", "overwrite", "append", "atomic", "put"):
                    act["tok"], act["size"] = nt(), size_class(rng)
                acts.append(act)
            rnd["actors"][actor] = acts
        for svc in ("a", "b"):
            evs, t = [], 0.0
            for _ in range(prof["chaos"]):
                t += round(rng.uniform(0.2, 4.0), 2)
                d = round(rng.uniform(0.5, 6.0), 2)
                evs.append({"k": pick(rng, CHAOS_KINDS), "at": t, "dur": d})
                t += d
            rnd["chaos"][svc] = evs
        rounds.append(rnd)
    return {"seed": seed, "case_no": seed % 1_000_000, "init": init, "rounds": rounds}


# ------------------------------------------------------------------------------------------ the run
class Model:
    """What the actors did: tokens written, tokens superseded by an actor that had seen them, events."""

    def __init__(self):
        self.lock = threading.Lock()
        self.written, self.superseded, self.events, self.errors = {}, {}, [], []
        self.names = {}  # round -> {name: set(actors)} (names produced, to explain « name (2) »)
        self.conflict_names = set()  # conflict copies renamed by an actor: still conflict copies (NFC, lower)
        self.t0 = time.time()

    def ev(self, rnd, actor, i, kind, path, result, wrote=(), saw=()):
        with self.lock:
            t = round(time.time() - self.t0, 2)
            for tk in wrote:
                self.written[tk] = {"actor": actor, "round": rnd, "i": i, "path": path, "t": t}
            for tk in saw:
                self.superseded.setdefault(tk, f"{actor}#{rnd}.{i} {kind} {path}")
            self.events.append({"t": t, "round": rnd, "actor": actor, "i": i, "k": kind, "path": path,
                                "result": result})

    def renamed(self, src, dst):
        """An actor renamed `src` to `dst` (base names): a conflict copy keeps being one under its new name."""
        with self.lock:
            if is_conflict_name(src, self.conflict_names):
                self.conflict_names.add(unicodedata.normalize("NFC", os.path.basename(dst)).lower())

    def named(self, rnd, actor, name):
        with self.lock:
            self.names.setdefault(rnd, {}).setdefault(unicodedata.normalize("NFC", name).lower(), set()).add(actor)


class Run:
    def __init__(self, case, label, tokens):
        self.case, self.label = case, label
        self.dir = f"{FZ}/{label}"
        shutil.rmtree(self.dir, ignore_errors=True)
        os.makedirs(self.dir, mode=0o700)
        self.work = f"/tmp/fz-{label}"
        shutil.rmtree(self.work, ignore_errors=True)
        os.makedirs(self.work, mode=0o700)
        self.api = Api(tokens["api"])
        self.case_no = case["case_no"]
        self.model = Model()
        self.proxies = {n: ChaosProxy(self.api.base, n, case["seed"] * 7 + i) for i, n in enumerate("ab")}
        self.svcs = {n: Svc(n, tokens[n], self.proxies[n], self.work) for n in "ab"}
        self.chaos_windows = {n: [] for n in "ab"}  # (start, end) of disturbances, for expected read errors
        self.findings = []
        self.sabotage = False  # self-test: one content destroyed behind the model's back

    # ---- paths
    def rel_root(self, svc):
        return os.path.join(svc.mnt, RUN, self.folder)

    # ---- setup
    def setup(self):
        self.folder = f"case-{self.label}"
        self.root_id = self.api.mkdir(RUN_ID, self.folder)
        ids = {"": self.root_id}
        for d in self.case["init"]["dirs"]:
            parent, _, name = d.rpartition("/")
            ids[d] = self.api.mkdir(ids[parent], name)
        for f in self.case["init"]["files"]:
            parent, _, name = f["path"].rpartition("/")
            self.api.create(ids[parent], name, content_for(self.case_no, f["tok"], f["size"]))
            self.model.ev(0, "init", 0, "create", f["path"], "ok", wrote=[f"{self.case_no}.{f['tok']}"])
        for s in self.svcs.values():
            s.start()
        ok = self.settle()
        if not ok:
            raise RuntimeError("the starting tree did not settle")

    def teardown(self):
        for p in self.proxies.values():
            p.set(None)
        for s in self.svcs.values():
            s.stop()
        for p in self.proxies.values():
            p.srv.shutdown()
        for s in self.svcs.values():
            for lf in s.logs:
                if os.path.exists(lf):
                    shutil.copy(lf, self.dir)
            db = f"{s.data}/twake.db"
            if os.environ.get("FUZZ_VERBOSE") and os.path.exists(db):
                shutil.copy(db, f"{self.dir}/twake-{s.name}.db")  # local base (no token), for the post-mortem
        if os.environ.get("FUZZ_KEEP") != "1":
            try:
                self.api.trash(self.root_id)
            except Exception:  # noqa: BLE001
                pass
            rec = self.api.meta("/" + RECOVERED)
            if rec:
                try:
                    self.api.trash(rec["id"])
                except Exception:  # noqa: BLE001
                    pass
            self.api.empty_trash()
        shutil.rmtree(self.work, ignore_errors=True)

    # ---- local actor (a, b)
    def lview(self, svc):
        root = self.rel_root(svc)
        files, dirs = [], [""]
        for d, ds, fs in os.walk(root):
            rel = os.path.relpath(d, root)
            rel = "" if rel == "." else rel
            dirs += sorted(os.path.join(rel, x) for x in ds)
            files += sorted(os.path.join(rel, x) for x in fs if not x.startswith(".~fz"))
        return sorted(files), sorted(set(dirs))

    def local_read(self, path):
        with open(path, "rb") as f:
            return f.read()

    def local_act(self, rnd, actor, i, act):
        svc = self.svcs[actor]
        epoch = svc.enter()
        if epoch is None:
            return self.model.ev(rnd, actor, i, act["k"], "", "skipped: service down")
        k, path = act["k"], ""
        try:
            root = self.rel_root(svc)
            files, dirs = self.lview(svc)

            def choose(items, u):
                return items[int(u * len(items)) % len(items)] if items else None

            def full(rel):
                return os.path.join(root, rel) if rel else root

            tok = f"{self.case_no}.{act['tok']}" if "tok" in act else None
            data = content_for(self.case_no, act["tok"], act["size"]) if tok else None
            if k == "create":
                path = os.path.join(choose(dirs, act["u"]), act["name"])
                with open(full(path), "xb") as f:
                    f.write(data)
                self.model.named(rnd, actor, act["name"])
                return self.model.ev(rnd, actor, i, k, path, "ok", wrote=[tok])
            if k in ("overwrite", "atomic", "append", "read", "rename", "case", "move", "delete") and not files:
                return self.model.ev(rnd, actor, i, k, "", "skipped: no file")
            if k == "overwrite":
                path = choose(files, act["u"])
                saw = tokens_of(self.local_read(full(path)))
                with open(full(path), "wb") as f:
                    f.write(data)
                return self.model.ev(rnd, actor, i, k, path, "ok", wrote=[tok], saw=saw)
            if k == "atomic":  # editors: write a temporary file, rename it over the document
                path = choose(files, act["u"])
                saw = tokens_of(self.local_read(full(path)))
                tmp = os.path.join(os.path.dirname(full(path)), f".~fz-{act['tok']}.tmp")
                with open(tmp, "wb") as f:
                    f.write(data)
                os.rename(tmp, full(path))
                return self.model.ev(rnd, actor, i, k, path, "ok", wrote=[tok], saw=saw)
            if k == "append":
                path = choose(files, act["u"])
                with open(full(path), "ab") as f:
                    f.write(data)
                return self.model.ev(rnd, actor, i, k, path, "ok", wrote=[tok])
            if k == "read":
                path = choose(files, act["u"])
                got = tokens_of(self.local_read(full(path)))
                unknown = got - set(self.model.written)
                if unknown:
                    self.findings.append({"kind": "content", "what": f"{actor} read unknown tokens {sorted(unknown)} in {path}"})
                return self.model.ev(rnd, actor, i, k, path, "ok")
            if k in ("rename", "case", "move"):
                path = choose(files, act["u"])
                d, n = os.path.split(path)
                if k == "rename":
                    dst = os.path.join(d, act["name"])
                elif k == "case":
                    dst = os.path.join(d, n.swapcase() if n.swapcase() != n else n.upper() + "_")
                else:
                    dst = os.path.join(choose(dirs, act["v"]), n)
                if dst == path:
                    return self.model.ev(rnd, actor, i, k, path, "skipped: same path")
                saw = set()
                if os.path.isfile(full(dst)):  # rename over an existing file: its content is replaced
                    saw = tokens_of(self.local_read(full(dst)))
                os.rename(full(path), full(dst))
                self.model.named(rnd, actor, os.path.basename(dst))
                self.model.renamed(path, dst)
                return self.model.ev(rnd, actor, i, k, f"{path} -> {dst}", "ok", saw=saw)
            if k == "delete":
                path = choose(files, act["u"])
                saw = tokens_of(self.local_read(full(path)))
                os.unlink(full(path))
                return self.model.ev(rnd, actor, i, k, path, "ok", saw=saw)
            if k == "mkdir":
                path = os.path.join(choose(dirs, act["u"]), act["name"])
                os.mkdir(full(path))
                self.model.named(rnd, actor, act["name"])
                return self.model.ev(rnd, actor, i, k, path, "ok")
            sub = [x for x in dirs if x]
            if not sub:
                return self.model.ev(rnd, actor, i, k, "", "skipped: no folder")
            path = choose(sub, act["u"])
            if k == "rendir":
                dst = os.path.join(os.path.dirname(path), act["name"])
                if dst == path or os.path.exists(full(dst)):
                    return self.model.ev(rnd, actor, i, k, path, "skipped: target exists")
                os.rename(full(path), full(dst))
                self.model.named(rnd, actor, act["name"])
                return self.model.ev(rnd, actor, i, k, f"{path} -> {dst}", "ok")
            if k == "mvdir":
                target = choose(dirs, act["v"])
                if target == path or target.startswith(path + "/") or os.path.dirname(path) == target:
                    return self.model.ev(rnd, actor, i, k, path, "skipped: into itself")
                dst = os.path.join(target, os.path.basename(path))
                if os.path.exists(full(dst)):
                    return self.model.ev(rnd, actor, i, k, path, "skipped: target exists")
                os.rename(full(path), full(dst))
                return self.model.ev(rnd, actor, i, k, f"{path} -> {dst}", "ok")
            if k == "rmdir":
                # Like rm -r, but each file is read right before it is unlinked: what the
                # deletion removes counts as seen, even a file that a pull brought into the
                # folder while it was being emptied (a first walk then rmtree did not see it).
                saw = set()
                top = full(path)
                for attempt in range(5):
                    try:
                        for d, subdirs, fs in os.walk(top, topdown=False):
                            for n in fs:
                                saw |= tokens_of(self.local_read(os.path.join(d, n)))
                                os.unlink(os.path.join(d, n))
                            for sd in subdirs:
                                os.rmdir(os.path.join(d, sd))
                        os.rmdir(top)
                        break
                    except OSError as e:
                        if e.errno != errno.ENOTEMPTY or attempt == 4:
                            raise
                return self.model.ev(rnd, actor, i, k, path, "ok", saw=saw)
            raise ValueError(k)
        except OSError as e:
            crashed = svc.epoch != epoch
            disturbed = self.disturbed(actor)
            # A rename over an existing file reads it first (what it replaces): an error without a file
            # name comes from that read (os.rename errors always carry the names).
            read_like = k in ("read", "append", "overwrite", "atomic", "delete", "rmdir") or (
                k in ("rename", "case", "move") and (not e.filename or os.path.isfile(str(e.filename))))
            expected = (e.errno in RACE_ERRNOS or crashed or (e.errno == errno.EIO and disturbed and read_like)
                        or e.errno == errno.ENOTCONN)
            res = f"{'race' if expected else 'ERROR'}: {errno.errorcode.get(e.errno, e.errno)}"
            if not expected:
                self.findings.append({"kind": "op_error", "what": f"{actor}#{rnd}.{i} {k} {path}: {e} "
                                      f"(file {os.path.relpath(str(e.filename), self.rel_root(svc)) if e.filename else '?'})"})
            return self.model.ev(rnd, actor, i, k, path, res)
        finally:
            svc.leave()

    def disturbed(self, actor):
        """The service had a disturbance running or ended less than 15 s ago (offline hold: 10 s)."""
        now = time.time()
        return any(a <= now <= (b or now) + 15 for a, b in self.chaos_windows[actor])

    # ---- server actor (s): the platform's API, like Drive web
    def sview(self):
        tree = self.api.tree(self.root_id)
        files = sorted((p.lstrip("/"), v[1]) for p, v in tree.items() if v[0] == "file")
        dirs = [("", self.root_id)] + sorted((p.lstrip("/"), v[1]) for p, v in tree.items() if v[0] == "directory")
        return files, dirs

    def raw_children(self, dir_id):
        url, out = "/files/" + dir_id + "?page%5Blimit%5D=1000", []
        while url:
            r = self.api.call("GET", url)
            out += r.get("included", [])
            url = (r.get("links") or {}).get("next")
        return out

    def tokens_below(self, dir_id):
        out = set()
        for c in self.raw_children(dir_id):
            if c["attributes"]["type"] == "directory":
                out |= self.tokens_below(c["id"])
            else:
                out |= tokens_of(self.api.content(c["id"]))
        return out

    def server_act(self, rnd, i, act):
        a, k, path = self.api, act["k"], ""
        try:
            files, dirs = self.sview()

            def choose(items, u):
                return items[int(u * len(items)) % len(items)] if items else None

            tok = f"{self.case_no}.{act['tok']}" if "tok" in act else None
            data = content_for(self.case_no, act["tok"], act["size"]) if tok else None
            if k in ("create", "mkdir"):
                path, pid = choose(dirs, act["u"])
                path = f"{path}/{act['name']}".lstrip("/")
                if k == "create":
                    a.create(pid, act["name"], data)
                    self.model.named(rnd, "s", act["name"])
                    return self.model.ev(rnd, "s", i, k, path, "ok", wrote=[tok])
                a.mkdir(pid, act["name"])
                self.model.named(rnd, "s", act["name"])
                return self.model.ev(rnd, "s", i, k, path, "ok")
            if k in ("put", "append", "rename", "move", "trash", "destroy"):
                if not files:
                    return self.model.ev(rnd, "s", i, k, "", "skipped: no file")
                path, fid = choose(files, act["u"])
                if k in ("put", "append"):
                    doc = a.doc(fid)
                    rev = doc["meta"]["rev"]
                    old = a.content(fid)
                    if a.doc(fid)["meta"]["rev"] != rev:
                        return self.model.ev(rnd, "s", i, k, path, "skipped: changed meanwhile")
                    new = old + data if k == "append" else data
                    md5 = base64.b64encode(hashlib.md5(new).digest()).decode()
                    a.call("PUT", "/files/" + fid, new, {"Content-MD5": md5, "If-Match": rev,
                                                         "Content-Type": "application/octet-stream"})
                    return self.model.ev(rnd, "s", i, k, path, "ok", wrote=[tok],
                                         saw=tokens_of(old) if k == "put" else ())
                if k in ("rename", "move"):
                    if k == "rename":
                        a.patch(fid, name=act["name"])
                        self.model.named(rnd, "s", act["name"])
                        self.model.renamed(path, act["name"])
                        return self.model.ev(rnd, "s", i, k, f"{path} -> {act['name']}", "ok")
                    dpath, did = choose(dirs, act["v"])
                    a.patch(fid, dir_id=did)
                    return self.model.ev(rnd, "s", i, k, f"{path} -> {dpath}/", "ok")
                # trash / destroy: what was trashed is what the server held then (read from the trash)
                saw = tokens_of(a.content(fid))
                a.trash(fid)
                try:
                    saw |= tokens_of(a.content(fid))
                except urllib.error.HTTPError:
                    pass
                if k == "destroy":
                    a.call("DELETE", "/files/trash/" + fid)
                return self.model.ev(rnd, "s", i, k, path, "ok", saw=saw)
            sub = dirs[1:]
            if not sub:
                return self.model.ev(rnd, "s", i, k, "", "skipped: no folder")
            path, did = choose(sub, act["u"])
            if k == "rendir":
                a.patch(did, name=act["name"])
                self.model.named(rnd, "s", act["name"])
                return self.model.ev(rnd, "s", i, k, f"{path} -> {act['name']}", "ok")
            if k == "mvdir":
                tpath, tid = choose(dirs, act["v"])
                if tpath == path or tpath.startswith(path + "/"):
                    return self.model.ev(rnd, "s", i, k, path, "skipped: into itself")
                a.patch(did, dir_id=tid)
                return self.model.ev(rnd, "s", i, k, f"{path} -> {tpath}/", "ok")
            if k == "trashdir":
                saw = self.tokens_below(did)
                a.trash(did)
                try:
                    saw |= self.tokens_below(did)
                except urllib.error.HTTPError:
                    pass
                return self.model.ev(rnd, "s", i, k, path, "ok", saw=saw)
            raise ValueError(k)
        except urllib.error.HTTPError as e:
            return self.model.ev(rnd, "s", i, k, path, f"race: HTTP {e.code}")
        except (OSError, http.client.HTTPException) as e:
            self.findings.append({"kind": "harness", "what": f"server actor {k} {path}: {e}"})
            return self.model.ev(rnd, "s", i, k, path, f"harness error: {e}")

    # ---- chaos
    def chaos(self, name, events, t0):
        svc, proxy = self.svcs[name], self.proxies[name]
        for ev in events:
            wait = t0 + ev["at"] - time.time()
            if wait > 0:
                time.sleep(wait)
            win = [time.time(), None]
            self.chaos_windows[name].append(win)
            self.model.ev(self.cur_round, f"chaos-{name}", 0, ev["k"], "", f"start ({ev['dur']} s)")
            if ev["k"] == "kill":
                svc.kill9()
                time.sleep(ev["dur"])
                svc.revive()
            else:
                proxy.set(ev["k"])
                time.sleep(ev["dur"])
                proxy.set(None)
            win[1] = time.time()

    # ---- one round
    def round(self, rnd, spec):
        self.cur_round = rnd
        threads, t0 = [], time.time()

        def actor_loop(actor, acts):
            for i, act in enumerate(acts):
                if act is None:
                    continue
                if actor == "s":
                    self.server_act(rnd, i, act)
                else:
                    self.local_act(rnd, actor, i, act)
                time.sleep(act["pause"] / 1000)

        for actor, acts in spec["actors"].items():
            threads.append(threading.Thread(target=actor_loop, args=(actor, acts), daemon=True))
        for name, evs in spec["chaos"].items():
            threads.append(threading.Thread(target=self.chaos, args=(name, [e for e in evs if e], t0), daemon=True))
        for th in threads:
            th.start()
        for th in threads:
            th.join(300)
            if th.is_alive():
                self.findings.append({"kind": "hang", "what": "an actor is stuck for 5 min (a mount operation hangs?)"})
                return False
        return True

    # ---- stabilisation and invariants
    def heal(self):
        for n, p in self.proxies.items():
            p.set(None)
            s = self.svcs[n]
            if not s.alive():
                if not s.down:
                    self.findings.append({"kind": "health", "what": f"service {n} died on its own (exit {s.proc.poll()})"})
                    s.kill9()
                s.revive()

    def snapshot(self):
        tree = self.api.tree(self.root_id)
        return {p: (v[0], v[1], v[2]) for p, v in tree.items()}

    def db_tree(self, svc):
        pre = f"/{RUN}/{self.folder}"
        return {k[len(pre):]: (v["type"], v["id"], v["md5"]) for k, v in svc.dump().items() if k.startswith(pre + "/")}

    def mount_tree(self, svc):
        root, out = self.rel_root(svc), set()
        for d, ds, fs in os.walk(root):
            for n in ds + fs:
                out.add(os.path.join(d, n)[len(root):])
        return out

    def settle(self):
        """Both services up to date, empty queues, and the server tree stable across two checks with both
        databases equal to it. False after SETTLE seconds."""
        t_end, prev = time.time() + SETTLE, None
        while time.time() < t_end:
            t0 = time.time()
            for s in self.svcs.values():
                s.kick()
            while time.time() < t_end and not all(s.settled(t0) for s in self.svcs.values()):
                time.sleep(0.3)
            snap = self.snapshot()
            if snap == prev and all(self.db_tree(s) == snap for s in self.svcs.values()):
                return True
            prev = snap
            time.sleep(1)
        return False

    def check(self, rnd, settled_ok, settle_s):
        res = {"round": rnd, "settle_s": round(settle_s, 1), "failures": [],
               "counts": {"server_entries": 0, "conflict_copies": 0}}  # filled below, kept on an early return

        def fail(kind, what):
            res["failures"].append({"kind": kind, "what": what})

        if not settled_ok:
            fail("liveness", f"no stabilisation within {SETTLE} s: "
                 + "; ".join(f"{n}={ {k: s.status().get(k) for k in ('state', 'pending_ops', 'failed_ops', 'error_kind', 'retry_at')} }"
                             for n, s in self.svcs.items()))
        srv = self.snapshot()
        for n, s in self.svcs.items():
            db, fs = self.db_tree(s), self.mount_tree(s)
            if db != srv or fs != set(srv):
                diff = [f"{k!r} db={db.get(k)} server={srv.get(k)} mount={k in fs}"
                        for k in sorted(set(db) | set(srv) | fs) if db.get(k) != srv.get(k) or (k in fs) != (k in srv)]
                fail("tree", f"{n}: database / mount / server differ: " + " | ".join(diff[:12]))
            st = s.status()
            if any(st.get(k) for k in ("pending_ops", "failed_ops", "refused_ops")):
                fail("queue", f"{n}: pending {st.get('pending_ops')}, failed {st.get('failed_ops')}, refused {st.get('refused_ops')}: "
                     + json.dumps([o for o in s.ops() if o.get("state") != "done"][:5], ensure_ascii=False)[:600])
            for p in s.panics():
                fail("health", f"{n}: {p}")
        # Contents: the case folder, « Récupérés », and (to explain losses) the trash. A file
        # that vanishes while it is read (404: a service still moving things, after a failed
        # stabilisation) means the tree changed under the check: read it again from scratch.
        where, missing = None, []
        for attempt in range(3):
            try:
                where = self.contents(srv if attempt == 0 else self.snapshot())
                break
            except urllib.error.HTTPError as e:
                if e.code != 404:
                    raise
                missing.append(getattr(e, "tdesk_path", "?"))
                time.sleep(2)
        if where is None:
            fail("liveness", "the server tree kept changing while the contents were read (404 three times: "
                 + ", ".join(missing) + ")")
            return res
        with self.model.lock:
            alive = {tk: w for tk, w in self.model.written.items() if tk not in self.model.superseded}
        lost = [tk for tk in alive if tk not in where]
        if lost:
            trash = self.trash_tokens()
            for tk in sorted(lost, key=lambda x: int(x.split(".")[1])):
                w = alive[tk]
                fail("content", f"content lost: token {tk} written by {w['actor']} (round {w['round']}, #{w['i']}, "
                     f"{w['path']}, t={w['t']} s){' — found in the TRASH: ' + trash[tk] if tk in trash else ''}")
        for tk, paths in where.items():
            plain = [p for p in paths if not is_conflict_name(p, self.model.conflict_names)
                     and not p.startswith("@") and "(récupéré" not in p]
            if len(plain) > 1:
                fail("dupes", f"token {tk} in several files: {plain}")
        names = {}
        for r_ in range(rnd + 1):
            for nm, actors in self.model.names.get(r_, {}).items():
                names.setdefault(nm, set()).update(actors)
        for p in srv:
            base = os.path.basename(p)
            if ".twake-swap" in base:
                fail("dupes", f"temporary swap name left: {p}")
            m = SUFFIX_RE.search(base)
            if m and not is_conflict_name(base, self.model.conflict_names):
                orig = unicodedata.normalize("NFC", base[:m.start()] + (m.group(1) or "")).lower()
                if len(names.get(orig, ())) < 2:
                    fail("dupes", f"unexplained « (n) » name: {p} (only {sorted(names.get(orig, ()))} produced {orig!r})")
        res["counts"] = {"server_entries": len(srv), "tokens_alive": len(alive), "tokens_written": len(self.model.written),
                         "conflict_copies": sum(is_conflict_name(p) for p in srv)}
        return res

    def contents(self, srv):
        """{token: [paths]} of the files of the case folder (`srv`) and of « Récupérés » (@path)."""
        where = {}

        def read(fid, p):
            try:
                return self.api.content(fid)
            except urllib.error.HTTPError as e:
                e.tdesk_path = p  # named in the liveness finding
                raise
        for p, (typ, fid, _) in srv.items():
            if typ == "file":
                for tk in tokens_of(read(fid, p)):
                    where.setdefault(tk, []).append(p)
        rec = self.api.meta("/" + RECOVERED)
        if rec:
            for p, (typ, fid, _) in self.api.tree(rec["id"], "/" + RECOVERED).items():
                if typ == "file":
                    for tk in tokens_of(read(fid, "@" + p)):
                        where.setdefault(tk, []).append("@" + p)
        return where

    def trash_tokens(self):
        out = {}
        try:
            r = self.api.call("GET", "/files/trash?page%5Blimit%5D=1000")
            for i in r.get("data", []):
                a = i["attributes"]
                if a["type"] == "file":
                    for tk in tokens_of(self.api.content(i["id"])):
                        out[tk] = a["name"]
                else:
                    for tk in self.tokens_below(i["id"]):
                        out[tk] = a["name"] + "/…"
        except Exception as e:  # noqa: BLE001
            log("trash listing:", e)
        return out

    def execute(self):
        """Setup, rounds, checks. Returns the result dict (verdict, failures of the first failing round)."""
        res = {"label": self.label, "seed": self.case["seed"], "rounds": [], "verdict": "PASS"}
        t0 = time.time()
        try:
            self.setup()
            for rnd, spec in enumerate(self.case["rounds"], 1):
                self.findings = []
                ok = self.round(rnd, spec)
                if self.sabotage and rnd == 1:
                    files, _ = self.sview()
                    if files:
                        path, fid = files[0]
                        log(f"  self-test: {path} trashed on the server without telling the model")
                        self.api.trash(fid)
                self.heal()
                ts = time.time()
                settled = ok and self.settle()
                r = self.check(rnd, settled, time.time() - ts)
                r["failures"] = self.findings + r["failures"]
                r["chaos"] = {n: dict(p.counts) for n, p in self.proxies.items()}
                res["rounds"].append(r)
                log(f"  round {rnd}: {'ok' if not r['failures'] else 'FAIL'} (settled in {r['settle_s']} s, "
                    f"{r['counts']['server_entries']} entries, {r['counts']['conflict_copies']} conflict copies, "
                    f"chaos {r['chaos']})")
                for f in r["failures"]:
                    log(f"    {f['kind']:9} {f['what'][:400]}")
                real = [f for f in r["failures"] if f["kind"] != "harness"]
                if real:
                    res["verdict"], res["failed_round"] = "FAIL", rnd
                    res["kinds"] = sorted({f["kind"] for f in real})
                    break
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            res["verdict"], res["error"] = "ERROR", f"{type(e).__name__}: {e}"
        finally:
            res["seconds"] = round(time.time() - t0, 1)
            json.dump(self.model.events, open(f"{self.dir}/events.json", "w"), ensure_ascii=False, indent=0)
            try:
                self.teardown()
            except Exception as e:  # noqa: BLE001
                log("teardown:", e)
        return res


# ------------------------------------------------------------------------------------------ shrinking
def units_of(case, upto):
    out = []
    for r, rnd in enumerate(case["rounds"][:upto]):
        for actor, acts in rnd["actors"].items():
            out += [("a", r, actor, i) for i, x in enumerate(acts) if x is not None]
        for svc, evs in rnd["chaos"].items():
            out += [("c", r, svc, i) for i, x in enumerate(evs) if x is not None]
    return out


def restrict(case, keep, upto):
    keep = set(keep)
    c = json.loads(json.dumps(case))
    c["rounds"] = c["rounds"][:upto]
    for r, rnd in enumerate(c["rounds"]):
        for actor, acts in rnd["actors"].items():
            rnd["actors"][actor] = [x if ("a", r, actor, i) in keep else None for i, x in enumerate(acts)]
        for svc, evs in rnd["chaos"].items():
            rnd["chaos"][svc] = [x if ("c", r, svc, i) in keep else None for i, x in enumerate(evs)]
    return c


def shrink(case, first, tokens, budget):
    """Delta debugging: smallest subset of actions and chaos events that still fails with one of the kinds."""
    kinds, upto = set(first["kinds"]), first["failed_round"]
    units = units_of(case, upto)
    t_end, attempt, best = time.time() + budget, 0, restrict(case, units, upto)
    log(f"  shrinking {len(units)} units (kinds {sorted(kinds)}, budget {budget} s)")

    def fails(keep):
        nonlocal attempt
        attempt += 1
        c = restrict(case, keep, upto)
        r = Run(c, f"{first['label']}-s{attempt}", tokens).execute()
        shutil.rmtree(f"{FZ}/{first['label']}-s{attempt}", ignore_errors=True)
        hit = r["verdict"] == "FAIL" and kinds & set(r.get("kinds", []))
        log(f"    attempt {attempt}: {len(keep)} units -> {r['verdict']} {r.get('kinds', '')}{' (kept)' if hit else ''}")
        return hit

    n = 2
    while len(units) >= 2 and time.time() < t_end:
        chunk = max(1, len(units) // n)
        parts = [units[i:i + chunk] for i in range(0, len(units), chunk)]
        reduced = False
        for p in parts:
            if time.time() >= t_end:
                break
            rest = [u for u in units if u not in p]
            if rest and fails(rest):
                units, n, reduced = rest, max(n - 1, 2), True
                best = restrict(case, units, upto)
                break
        if not reduced:
            if n >= len(units):
                break
            n = min(n * 2, len(units))
    return best, attempt


def recipe(case, events):
    """Readable recipe of a (reduced) case, to write the EDGE-* scenario by hand."""
    lines = [f"# fuzz case seed {case['seed']} — starting tree:"]
    lines += [f"#   mkdir {d}" for d in case["init"]["dirs"]]
    lines += [f"#   file  {f['path']} ({f['size']} B)" for f in case["init"]["files"]]
    for r, rnd in enumerate(case["rounds"], 1):
        lines.append(f"# round {r}: actions in parallel (a, b = the two computers' mounts, s = the server API)")
        for actor, acts in rnd["actors"].items():
            for i, x in enumerate(acts):
                if x is not None:
                    done = [e for e in events if e["round"] == r and e["actor"] == actor and e["i"] == i]
                    lines.append(f"#   {actor}.{i:02} {x['k']:9} → {done[0]['path'] if done else '?'} "
                                 f"[{done[0]['result'] if done else 'not run'}]")
        for svc, evs in rnd["chaos"].items():
            for x in evs:
                if x is not None:
                    lines.append(f"#   chaos {svc}: {x['k']} at {x['at']} s for {x['dur']} s")
    return "\n".join(lines) + "\n"


# ------------------------------------------------------------------------------------------- report
def write_report(meta, cases):
    json.dump({"meta": meta, "cases": cases}, open(f"{FZ}/report.json", "w"), ensure_ascii=False, indent=1)
    rows = []
    for c in cases:
        fails = [f for r in c.get("rounds", []) for f in r["failures"]]
        det = "".join(f"<li><b>{html.escape(f['kind'])}</b> {html.escape(f['what'][:600])}</li>" for f in fails[:20])
        extra = ""
        if c.get("minimal"):
            extra = (f"<p>Réduit à {c['minimal']['units']} actions / pannes en {c['minimal']['attempts']} essais ; "
                     f"reproduit {c['minimal'].get('repro', '?')} ; fichiers : {html.escape(c['label'])}/minimal.json, "
                     f"recipe.txt</p><pre>{html.escape(c['minimal'].get('recipe', ''))}</pre>")
        rows.append(f"<tr class='{c['verdict']}'><td>{html.escape(c['label'])}</td><td>{c['seed']}</td>"
                    f"<td>{c['verdict']}</td><td>{len(c.get('rounds', []))}</td><td>{c.get('seconds')}</td>"
                    f"<td><ul>{det}</ul>{html.escape(c.get('error', ''))}{extra}</td></tr>")
    n = {v: sum(c["verdict"] == v for c in cases) for v in ("PASS", "FAIL", "ERROR")}
    page = f"""<!doctype html><meta charset="utf-8"><title>Twake Desktop NG — tests aléatoires de la synchro</title>
<style>body{{font:14px system-ui;margin:2em}}td,th{{border:1px solid #ccc;padding:4px;vertical-align:top}}
table{{border-collapse:collapse}}.FAIL td,.ERROR td{{background:#fde8e8}}.PASS td{{background:#eef9ee}}pre{{font-size:12px}}</style>
<h1>Tests aléatoires dirigés par un modèle (fuzz)</h1>
<p>{html.escape(meta['started'])} — profil {meta['profile']}, graine de base {meta['seed']}, binaire {html.escape(meta.get('binary', ''))} —
<b>{n['PASS']} réussis, {n['FAIL']} en échec, {n['ERROR']} erreurs du banc</b> en {meta.get('seconds')} s.
Rejouer un cas : <code>FUZZ_REPLAY=/out/fuzz/&lt;cas&gt;/minimal.json ONLY=fuzz tests/core/run.sh &lt;dossier&gt;</code>
(le dossier de sortie doit contenir le fichier).</p>
<table><tr><th>cas</th><th>graine</th><th>verdict</th><th>tours</th><th>s</th><th>détails</th></tr>{''.join(rows)}</table>"""
    open(f"{FZ}/report.html", "w").write(page)


# --------------------------------------------------------------------------------------------- main
def main():
    global RUN, RUN_ID
    prof_name = os.environ.get("FUZZ_PROFILE", "short")
    prof = dict(PROFILES[prof_name])
    for k, env in (("budget", "FUZZ_BUDGET"), ("rounds", "FUZZ_ROUNDS"), ("actions", "FUZZ_ACTIONS"),
                   ("chaos", "FUZZ_CHAOS"), ("shrink_budget", "FUZZ_SHRINK_BUDGET"), ("cases", "FUZZ_CASES")):
        if os.environ.get(env):
            prof[k] = int(os.environ[env])
    seed = int(os.environ.get("FUZZ_SEED") or int(time.time()) % 100000)
    os.makedirs(FZ, mode=0o700, exist_ok=True)
    tokens = {"a": f"{OUT}/token-fuzz-a.json", "b": f"{OUT}/token-fuzz-b.json", "api": f"{OUT}/token-fuzz-api.json"}
    api = Api(tokens["api"])
    RUN = f"fuzz-{time.strftime('%Y%m%d-%H%M%S')}"
    RUN_ID = api.mkdir(ROOT_ID, RUN)
    ver = subprocess.run(["twake-sync", "--version"], capture_output=True, text=True).stdout.strip()
    meta = {"started": time.strftime("%Y-%m-%d %H:%M:%S"), "profile": prof_name, "seed": seed, "binary": ver,
            "params": prof}
    log(f"fuzz: profile {prof_name}, base seed {seed}, {prof}")
    cases, t0 = [], time.time()
    replay = os.environ.get("FUZZ_REPLAY")
    if os.environ.get("FUZZ_SELFTEST", "1" if prof_name == "short" and not replay else "0") == "1":
        # The oracle must see a loss: a content destroyed behind the model's back.
        st = gen_case(seed * 1000 + 999, {"rounds": 1, "actions": 2, "chaos": 0})
        for rnd in st["rounds"]:
            rnd["actors"] = {a: [] for a in rnd["actors"]}
        r = Run(st, f"{seed}-selftest", tokens)
        r.sabotage = True
        sr = r.execute()
        ok = sr["verdict"] == "FAIL" and "content" in sr.get("kinds", [])
        log(f"self-test of the oracle: {'ok (the destroyed content is reported)' if ok else 'BROKEN: ' + json.dumps(sr)[:500]}")
        meta["selftest"] = "ok" if ok else "broken"
        if not ok:
            write_report(meta, [sr])
            return 1
        shutil.rmtree(r.dir, ignore_errors=True)
    i = 0
    try:
        while True:
            if replay:
                if i:
                    break
                case = json.load(open(replay))
            else:
                if time.time() - t0 > prof["budget"] or (prof["cases"] and i >= prof["cases"]):
                    break
                case = gen_case(seed * 1000 + i, prof)
            label = f"{seed}-{i}"
            i += 1
            log(f"\n=== case {label} (seed {case['seed']}) ===")
            run = Run(case, label, tokens)
            json.dump(case, open(f"{run.dir}/case.json", "w"), ensure_ascii=False, indent=1)
            res = run.execute()
            log(f"{res['verdict']:5} case {label} ({res['seconds']} s){' ' + str(res.get('kinds')) if res.get('kinds') else ''}")
            if res["verdict"] == "FAIL" and os.environ.get("FUZZ_SHRINK", "1") == "1":
                small, attempts = shrink(case, res, tokens, prof["shrink_budget"])
                json.dump(small, open(f"{run.dir}/minimal.json", "w"), ensure_ascii=False, indent=1)
                confirm, hits, ev = int(os.environ.get("FUZZ_CONFIRM", "3")), 0, []
                for j in range(confirm):
                    r2 = Run(small, f"{label}-c{j}", tokens)
                    rr = r2.execute()
                    if rr["verdict"] == "FAIL" and set(res["kinds"]) & set(rr.get("kinds", [])):
                        hits += 1
                        ev = r2.model.events
                        shutil.rmtree(f"{FZ}/{label}-min", ignore_errors=True)
                        shutil.copytree(r2.dir, f"{FZ}/{label}-min")
                    shutil.rmtree(r2.dir, ignore_errors=True)
                rec = recipe(small, ev or run.model.events)
                open(f"{run.dir}/recipe.txt", "w").write(rec)
                res["minimal"] = {"units": len(units_of(small, len(small["rounds"]))), "attempts": attempts,
                                  "repro": f"{hits}/{confirm}", "recipe": rec}
                log(f"  reduced to {res['minimal']['units']} units, reproduced {hits}/{confirm}\n{rec}")
            cases.append(res)
            meta["seconds"] = round(time.time() - t0)
            write_report(meta, cases)
    finally:
        if os.environ.get("FUZZ_KEEP") != "1":
            try:
                api.destroy(RUN_ID)
                api.empty_trash()
            except Exception as e:  # noqa: BLE001
                log("cleanup:", e)
    meta["seconds"] = round(time.time() - t0)
    write_report(meta, cases)
    n = {v: sum(c["verdict"] == v for c in cases) for v in ("PASS", "FAIL", "ERROR")}
    log(f"\n=== fuzz: {n['PASS']} passed, {n['FAIL']} failed, {n['ERROR']} harness errors, {len(cases)} cases, "
        f"base seed {seed} ===")
    return n["FAIL"] + n["ERROR"]


if __name__ == "__main__":
    sys.exit(main())
