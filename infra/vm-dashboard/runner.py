#!/usr/bin/env python3
"""Host-side runner of the « VM Twake Desktop » dashboard (infra/vm-dashboard/README.md).

Runs as ben (systemd --user unit tdesk-vmdash-runner.service), never as root, outside any container:
- every STATUS_EVERY seconds, cheap read-only checks of the test VMs (container state, SSH, Twake cut, network
  card, app version and processes, Windows session, reservations) -> <state>/status/status.json;
  screenshots every SHOT_EVERY seconds -> <state>/status/shots/<vm>.png;
- executes the action requests the web container drops into <state>/spool/: a fixed action name + a VM, validated
  again here against web/actions.json; each action maps to ONE fixed command of the repository scripts (COMMANDS),
  run with TDESK_STREAM=ben so the reservation rules apply (bin/lib/reservation.sh); no free-form argument ever
  reaches a command. Results and log tails -> <state>/status/actions.json, full logs in <state>/logs/ (not
  served), audit trail (who asked what) in <state>/logs/audit.log.
The web container only sees <state>/status (read-only) and <state>/spool (write). Stdlib only.
Usage: python3 -I runner.py [--once]   (--once: one status refresh, then exit; for tests and `bin/vm-dashboard status`)
"""
import argparse
import base64
import collections
import datetime
import json
import os
import queue
import re
import secrets
import subprocess
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.environ.get("TDESK_VMDASH_REPO") or os.path.dirname(os.path.dirname(HERE))
STATE = os.environ.get("TDESK_VMDASH_STATE") or os.path.expanduser("~/.local/state/tdesk-vmdash")
OWNER = "ben"  # identity of the dashboard's actions for the reservations (TDESK_STREAM)
STATUS_EVERY = int(os.environ.get("TDESK_VMDASH_STATUS_EVERY", "15"))
SHOT_EVERY = int(os.environ.get("TDESK_VMDASH_SHOT_EVERY", "60"))
KEY = os.path.expanduser("~/.config/tdesk/vm_ed25519")
VM_RUN = os.path.expanduser("~/vm/run")
SSH_PORT = {"ubuntu": 8230, "fedora": 8232, "windows": 8236}
MAX_ACTIONS_KEPT = 40
RATE_WINDOW, RATE_MAX = 600, 30  # at most 30 accepted actions per 10 minutes
TIMEOUT = {"deploy": 3600, "resume": 600, "stop": 300}

with open(os.path.join(HERE, "web", "actions.json"), encoding="utf-8") as f:
    SPEC = json.load(f)
VMS = list(SPEC["vms"])
ID_RE = re.compile(r"^[0-9]{10,20}-[0-9a-f]{8}$")
USER_RE = re.compile(r"^[A-Za-z0-9._@-]{1,64}$")
SSH_OPTS = ["-q", "-i", KEY, "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null",
            "-o", "ConnectTimeout=4", "-o", "BatchMode=yes"]


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, file=sys.stderr, flush=True)


def write_json(path, data):
    tmp = f"{path}.tmp.{os.getpid()}.{threading.get_ident()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


# Secrets must never reach the status files: scrub log lines before exposing their tail.
SCRUB = [
    (re.compile(r"\x1b\[[0-9;?]*[A-Za-z]"), ""),
    (re.compile(r"(?i)\bbearer\s+[^\s\"']+"), "Bearer [masqué]"),
    (re.compile(r"(?i)(token|password|passwd|secret|authorization|pwd)([\"']?\s*[:=]\s*[\"']?)[^\s\"',}\[]{6,}"), r"\1\2[masqué]"),
    (re.compile(r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"), "[jeton masqué]"),
    (re.compile(r"\b(gh[pousr]_[A-Za-z0-9]{20,})"), "[jeton masqué]"),
    (re.compile(r"[A-Za-z0-9+_-]{40,}={0,2}"), "[valeur longue masquée]"),
]


def scrub(text):
    for rx, rep in SCRUB:
        text = rx.sub(rep, text)
    return text


def tail(path, lines=30, max_bytes=65536):
    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - max_bytes))
            data = f.read().decode("utf-8", "replace")
    except OSError:
        return ""
    # Progress bars rewrite the same line with \r: keep the last state of each line.
    out = [ln.split("\r")[-1] for ln in data.splitlines()][-lines:]
    return scrub("\n".join(out))[-6000:]


def run(cmd, timeout=20, **kw):
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=timeout, cwd=REPO, **kw)
        return p.returncode, p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace")
    except subprocess.TimeoutExpired:
        return 124, "", "timeout"
    except OSError as e:
        return 127, "", str(e)


# ------------------------------------------------------------------ status

def parse_kv(text, keys):
    """key=value lines of a probe, whitelisted keys, values reduced to a safe charset and length."""
    out = {}
    for line in text.splitlines():
        k, sep, v = line.strip().partition("=")
        if sep and k in keys:
            out[k] = re.sub(r"[^A-Za-z0-9._ :+~-]", "", v)[:64]
    return out


def docker_states():
    rc, out, _ = run(["docker", "inspect", "-f", "{{.Name}}|{{.State.Status}}|{{.State.StartedAt}}"]
                     + [f"tdesk-vm-{vm}" for vm in VMS])
    states = {vm: {"state": "absent", "started_at": None} for vm in VMS}
    for line in out.splitlines():
        name, _, rest = line.strip().lstrip("/").partition("|")
        st, _, started = rest.partition("|")
        vm = name.removeprefix("tdesk-vm-")
        if vm in states:
            ts = None
            try:
                ts = datetime.datetime.fromisoformat(started[:19] + "+00:00").timestamp()
            except ValueError:
                pass
            states[vm] = {"state": st, "started_at": ts}
    return states


def probe_linux(vm, st):
    # Network card: QEMU does not report set_link back; `bin/vm net` writes ~/vm/run/<vm>/link (reset at start).
    st["link"] = "up"
    try:
        p = os.path.join(VM_RUN, vm, "link")
        with open(p, encoding="utf-8") as f:
            if f.read().strip() == "down" and os.path.getmtime(p) >= (st["container"].get("started_at") or 0):
                st["link"] = "down"
    except OSError:
        pass
    with open(os.path.join(HERE, "probe-linux.sh"), "rb") as f:
        script = f.read()
    if st["link"] == "down":  # SSH would only hang until the timeout
        return
    rc, out, _ = run(["ssh", *SSH_OPTS, "-p", str(SSH_PORT[vm]), "tdesk@127.0.0.1", "bash -s"], timeout=15, input=script)
    st["ssh"] = rc == 0
    if rc == 0:
        kv = parse_kv(out, {"version", "app", "service", "offline", "uptime"})
        st["app"] = {"version": kv.get("version") or None, "running": kv.get("app") == "1",
                     "service": kv.get("service") or None}
        st["offline"] = kv.get("offline") == "1"
        st["guest_uptime"] = int(kv["uptime"]) if kv.get("uptime", "").isdigit() else None


def probe_windows(st):
    rc, out, _ = run(["docker", "exec", "tdesk-vm-windows", "iptables", "-S", "FORWARD"], timeout=10)
    st["link"] = ("down" if "tdesk-netcut" in out else "up") if rc == 0 else None
    with open(os.path.join(HERE, "probe-windows.ps1"), encoding="utf-8") as f:
        script = '$ProgressPreference="SilentlyContinue";\n' + f.read()
    enc = base64.b64encode(script.encode("utf-16-le")).decode()
    rc, out, _ = run(["ssh", *SSH_OPTS, "-p", str(SSH_PORT["windows"]), "tdesk@127.0.0.1",
                      f"powershell -NoProfile -NonInteractive -EncodedCommand {enc}"], timeout=40)
    st["ssh"] = rc == 0
    if rc == 0:
        kv = parse_kv(out, {"version", "app", "service", "offline", "session", "uptime"})
        st["app"] = {"version": kv.get("version") or None, "running": kv.get("app") == "1",
                     "service": "active" if kv.get("service") == "1" else "inactive"}
        st["offline"] = kv.get("offline") == "1"
        st["session"] = kv.get("session") if kv.get("session") in ("active", "locked", "disconnected", "none") else None
        st["guest_uptime"] = int(kv["uptime"]) if kv.get("uptime", "").isdigit() else None


def reservations():
    rc, out, err = run([os.path.join(REPO, "bin/stream"), "vm", "status", "--json"], timeout=10)
    try:
        d = json.loads(out)
    except ValueError:
        log("reservations:", err.strip()[:200])
        return {}, 7200
    res = {}
    for vm, r in d.get("vms", {}).items():
        if vm in VMS and isinstance(r, dict):
            res[vm] = {"owner": str(r.get("owner"))[:41], "since": int(r.get("since", 0)),
                       "renewed": int(r.get("renewed", 0)), "stale": bool(r.get("stale")), "legacy": bool(r.get("legacy"))}
    return res, int(d.get("ttl", 7200))


def screenshot(vm):
    shots = os.path.join(STATE, "status", "shots")
    tmp = os.path.join(shots, f".{vm}.png")
    cmd = ["bin/vm-windows", "screenshot", tmp] if vm == "windows" else ["bin/vm", "screenshot", vm, tmp]
    rc, _, err = run(cmd, timeout=30)
    if rc == 0 and os.path.getsize(tmp) > 0:
        os.chmod(tmp, 0o644)
        os.replace(tmp, os.path.join(shots, f"{vm}.png"))
        return True
    log(f"screenshot {vm}: {err.strip()[:200]}")
    return False


class Dashboard:
    def __init__(self):
        self.lock = threading.Lock()
        self.status = {}
        self.actions = collections.deque(maxlen=MAX_ACTIONS_KEPT)
        self.busy = {}  # vm -> action id
        self.queues = {vm: queue.Queue() for vm in VMS}
        self.accepted = collections.deque()
        self.last_shot = {vm: 0 for vm in VMS}
        for d in ("status", "status/shots", "spool", "logs"):
            os.makedirs(os.path.join(STATE, d), exist_ok=True)
        os.chmod(STATE, 0o711)
        os.chmod(os.path.join(STATE, "logs"), 0o700)
        try:  # actions of the previous run, if any
            with open(os.path.join(STATE, "status", "actions.json"), encoding="utf-8") as f:
                for a in json.load(f).get("actions", [])[::-1]:
                    if a.get("state") in ("queued", "running"):
                        a["state"], a["message"] = "interrupted", "interrompue (redémarrage du runner)"
                    self.actions.appendleft(a)
        except (OSError, ValueError):
            pass

    # ---- status
    def refresh(self, shots=True):
        t0 = time.time()
        states = docker_states()
        res, ttl = reservations()
        new = {}

        def one(vm):
            st = {"label": SPEC["vms"][vm]["label"], "os": SPEC["vms"][vm]["os"], "viewer": SPEC["vms"][vm]["viewer"],
                  "container": states[vm], "ssh": False, "link": None, "offline": None, "app": None,
                  "session": None, "guest_uptime": None, "errors": []}
            if states[vm]["state"] == "running":
                try:
                    probe_windows(st) if vm == "windows" else probe_linux(vm, st)
                except Exception as e:  # a broken probe must not stop the dashboard
                    st["errors"].append(f"sonde : {type(e).__name__}")
                if shots and time.time() - self.last_shot[vm] >= SHOT_EVERY:
                    self.last_shot[vm] = time.time()
                    screenshot(vm)
            new[vm] = st

        threads = [threading.Thread(target=one, args=(vm,)) for vm in VMS]
        for t in threads:
            t.start()
        for t in threads:
            t.join(90)
        shots_dir = os.path.join(STATE, "status", "shots")
        with self.lock:
            for vm in VMS:
                st = new.get(vm) or {"label": SPEC["vms"][vm]["label"], "errors": ["sonde trop lente"]}
                st["reservation"] = res.get(vm)
                st["busy"] = self.busy.get(vm)
                p = os.path.join(shots_dir, f"{vm}.png")
                st["screenshot_at"] = int(os.path.getmtime(p)) if os.path.exists(p) else None
                self.status[vm] = st
            self.write_status(ttl, time.time() - t0)

    def write_status(self, ttl=7200, took=None):
        write_json(os.path.join(STATE, "status", "status.json"), {
            "generated_at": int(time.time()), "took_s": round(took, 1) if took is not None else None,
            "every_s": STATUS_EVERY, "reservation_ttl_s": ttl, "owner": OWNER, "vms": self.status})

    def write_actions(self):
        write_json(os.path.join(STATE, "status", "actions.json"), {"actions": list(self.actions)})

    # ---- actions
    def record(self, a):
        with self.lock:
            self.write_actions()

    def validate(self, req):
        if not isinstance(req, dict) or set(req) - {"id", "vm", "action", "force", "user", "at"}:
            return "requête invalide"
        if not isinstance(req.get("id"), str) or not ID_RE.match(req["id"]):
            return "identifiant invalide"
        if req.get("vm") not in VMS:
            return "VM inconnue"
        spec = SPEC["actions"].get(req.get("action"))
        if not spec or req["vm"] not in spec["vms"]:
            return "action inconnue pour cette VM"
        if not isinstance(req.get("force", False), bool):
            return "force invalide"
        if not isinstance(req.get("user"), str) or not USER_RE.match(req["user"]):
            return "utilisateur invalide"
        return None

    def take_spool(self):
        spool = os.path.join(STATE, "spool")
        for name in sorted(os.listdir(spool)):
            if not name.endswith(".json"):
                continue
            path = os.path.join(spool, name)
            try:
                if os.path.getsize(path) > 2048:
                    raise ValueError("too big")
                with open(path, encoding="utf-8") as f:
                    req = json.load(f)
            except (OSError, ValueError):
                req = None
            try:
                os.unlink(path)
            except OSError:
                pass
            err = self.validate(req) if req is not None else "requête illisible"
            now = time.time()
            while self.accepted and now - self.accepted[0] > RATE_WINDOW:
                self.accepted.popleft()
            a = {"id": (req or {}).get("id") if isinstance(req, dict) and isinstance(req.get("id"), str) and ID_RE.match(req["id"]) else f"{time.time_ns()}-{secrets.token_hex(4)}",
                 "vm": req.get("vm") if isinstance(req, dict) and req.get("vm") in VMS else None,
                 "action": req.get("action") if isinstance(req, dict) and req.get("action") in SPEC["actions"] else None,
                 "force": bool(isinstance(req, dict) and req.get("force") is True),
                 "user": req.get("user") if isinstance(req, dict) and isinstance(req.get("user"), str) and USER_RE.match(req["user"]) else None,
                 "requested_at": int(now), "started_at": None, "finished_at": None, "state": "queued",
                 "rc": None, "message": "", "log_tail": ""}
            if not err and len(self.accepted) >= RATE_MAX:
                err = "trop d'actions (limite : 30 par 10 minutes)"
            if not err and a["action"] == "deploy" and any(
                    x["vm"] == a["vm"] and x["action"] == "deploy" and x["state"] in ("queued", "running") for x in self.actions):
                err = "un déploiement est déjà en cours sur cette VM"
            self.audit(a, "refused: " + err if err else "accepted")
            if err:
                a.update(state="refused", message=err, finished_at=int(now))
                with self.lock:
                    self.actions.appendleft(a)
                    self.write_actions()
                continue
            self.accepted.append(now)
            with self.lock:
                self.actions.appendleft(a)
                self.write_actions()
            self.queues[a["vm"]].put(a)

    def audit(self, a, what):
        with open(os.path.join(STATE, "logs", "audit.log"), "a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%F %T')} user={a['user']} vm={a['vm']} action={a['action']} "
                    f"force={a['force']} id={a['id']} {what}\n")

    def worker(self, vm):
        while True:
            a = self.queues[vm].get()
            with self.lock:
                self.busy[vm] = a["id"]
                if vm in self.status:
                    self.status[vm]["busy"] = a["id"]
            try:
                self.execute(a)
            except Exception as e:
                a.update(state="failed", message=f"erreur interne : {type(e).__name__}")
            a["finished_at"] = int(time.time())
            self.audit(a, f"{a['state']} rc={a['rc']}")
            with self.lock:
                self.busy.pop(vm, None)
                if vm in self.status:
                    self.status[vm]["busy"] = None
                self.write_actions()
            # Refresh this VM's screenshot right away: the action probably changed what it shows.
            self.last_shot[vm] = 0
            # Show the result at once instead of at the next status cycle (up to STATUS_EVERY later): the
            # reservations are cheap to read; the probes run in the background right after.
            try:
                res, ttl = reservations()
                with self.lock:
                    for v in VMS:
                        if v in self.status:
                            self.status[v]["reservation"] = res.get(v)
                    self.write_status(ttl)
            except Exception as e:
                log("quick refresh failed:", repr(e))
            threading.Thread(target=self.refresh, kwargs={"shots": True}, daemon=True).start()

    def execute(self, a):
        vm, action = a["vm"], a["action"]
        a.update(state="running", started_at=int(time.time()))
        self.record(a)
        logfile = os.path.join(STATE, "logs", f"{a['id']}.log")
        env = dict(os.environ, TDESK_STREAM=OWNER)
        env.pop("TDESK_RES_WARNED", None)
        if a["force"] and action not in ("reserve", "release", "screenshot"):
            env["TDESK_VM_FORCE"] = "1"  # one-shot override: acts despite another stream's reservation, keeps it
        steps = commands(vm, action, a["force"])
        took_res = False
        if action == "deploy":  # a long action: hold the VM for ben while it runs, if it is free
            rc, out, _ = run([os.path.join(REPO, "bin/stream"), "vm", "status", "--json"], timeout=10)
            try:
                if json.loads(out)["vms"].get(vm) is None:
                    steps.insert(0, ["bin/stream", "vm", "reserve", vm, OWNER])
                    took_res = True
            except (ValueError, KeyError):
                pass
        rc = 0
        with open(logfile, "ab") as lf:
            for cmd in steps:
                lf.write(f"$ {' '.join(cmd if isinstance(cmd, list) else cmd[0])}\n".encode())
                lf.flush()
                if isinstance(cmd, tuple):  # (argv, stdin file)
                    argv, stdin_path = cmd
                    stdin = open(stdin_path, "rb")
                else:
                    argv, stdin = cmd, subprocess.DEVNULL
                try:
                    p = subprocess.Popen(argv, cwd=REPO, env=env, stdin=stdin, stdout=lf, stderr=subprocess.STDOUT,
                                         start_new_session=True)
                    deadline = time.time() + TIMEOUT.get(action, 240)
                    while p.poll() is None:
                        time.sleep(2)
                        a["log_tail"] = tail(logfile)
                        self.record(a)
                        if time.time() > deadline:
                            p.kill()
                            lf.write(b"\n[timeout]\n")
                    rc = p.returncode
                finally:
                    if stdin is not subprocess.DEVNULL:
                        stdin.close()
                if rc != 0:
                    break
            if took_res:
                subprocess.run(["bin/stream", "vm", "release", vm, OWNER], cwd=REPO, env=env, stdout=lf, stderr=subprocess.STDOUT)
        a["rc"] = rc
        a["log_tail"] = tail(logfile)
        if action == "screenshot" and rc == 0:
            a["message"] = "capture à jour"
        if rc == 0:
            a["state"] = "ok"
        elif rc == 3:
            a["state"], a["message"] = "refused", "VM réservée par un autre chantier (voir le journal ; « forcer » pour passer outre)"
        else:
            a["state"] = "failed"


def commands(vm, action, force):
    """The fixed command(s) of each action: argv lists (or (argv, stdin file) tuples), relative to the repo."""
    win = vm == "windows"
    shot = os.path.join(STATE, "status", "shots", f".{vm}.action.png")
    final = os.path.join(STATE, "status", "shots", f"{vm}.png")
    table = {
        "screenshot": [["bin/vm-windows", "screenshot", shot] if win else ["bin/vm", "screenshot", vm, shot],
                       ["mv", "-f", shot, final], ["chmod", "644", final]],
        "reserve": ([["bin/stream", "vm", "release", vm, OWNER, "--force"]] if force else [])
                   + [["bin/stream", "vm", "reserve", vm, OWNER]],
        "release": [["bin/stream", "vm", "release", vm, OWNER] + (["--force"] if force else [])],
        "offline_on": [["bin/vm", "offline", vm, "on"]],
        "offline_off": [["bin/vm", "offline", vm, "off"]],
        "net_down": [["tests/windows/net.sh", "down"] if win else ["bin/vm", "net", vm, "down"]],
        "net_up": [["tests/windows/net.sh", "up"] if win else ["bin/vm", "net", vm, "up"]],
        "unlock": [["bin/vm-windows", "unlock"]],
        "restart_app": ([["bin/vm-windows", "unlock"], ["tests/windows/winps",
                         "Get-Process twake-desktop-ng, twake-vfs -ErrorAction SilentlyContinue | Stop-Process -Force; "
                         "Start-Sleep 2; Start-ScheduledTask TwakeDesktopNG-UI; Start-Sleep 5; "
                         "\"app: $(@(Get-Process twake-desktop-ng -ErrorAction SilentlyContinue).Count) process(es)\""]]
                        if win else [(["bin/vm", "ssh", vm, "bash -s"], os.path.join(HERE, "restart-app-linux.sh"))]),
        "resume": [["infra/vm-dashboard/resume-if-stopped.sh", vm]],
        "stop": [["bin/vm-windows", "stop"] if win else ["bin/vm", "stop", vm]],
        "deploy": [["infra/vm-dashboard/deploy-windows-latest.sh"] if win
                   else ["bin/deploy-vms", "--vms", vm]],
    }
    return table[action]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--once", action="store_true")
    args = ap.parse_args()
    d = Dashboard()
    if args.once:
        d.refresh(shots=False)
        print(json.dumps(d.status, ensure_ascii=False, indent=1))
        return
    log(f"runner started: repo {REPO}, state {STATE}")
    for vm in VMS:
        threading.Thread(target=d.worker, args=(vm,), daemon=True).start()

    def status_loop():
        while True:
            try:
                d.refresh()
            except Exception as e:
                log("refresh failed:", repr(e))
            time.sleep(STATUS_EVERY)

    threading.Thread(target=status_loop, daemon=True).start()
    while True:
        try:
            d.take_spool()
        except Exception as e:
            log("spool failed:", repr(e))
        time.sleep(1)


if __name__ == "__main__":
    main()
