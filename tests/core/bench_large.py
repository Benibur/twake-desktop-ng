#!/usr/bin/env python3
"""Lot 2 measurements on the `large` dataset (100 000 elements), Ben's validated scenario.

Runs on the host (stdlib only); the client runs in the tdesk-e2e:22.04 container (FUSE,
NET_ADMIN), the server changes are made from the host through the API.
  (a) initial sync of the whole tree (`twake-sync sync`), checked against an independent walk;
  (b) client stopped, nothing changed, restart (`mount`) -> "up to date";
  (c) client mounted then offline (eth0 down): N/2 local changes in the mount; client stopped;
      N/2 server changes (API); network back, restart -> "up to date" both ways; local tree
      compared with an independent server walk;
  (d) client mounted and online: delay server change -> local DB / mount (realtime WebSocket,
      then polling only for comparison).
Writes <out>/results.json and copies it to tests/core/results-large.json.
Prerequisites: `bin/stack reset large`, image tdesk-e2e:22.04, binary built (done here).
Usage: python3 -I tests/core/bench_large.py [outdir] [--changes 1000] [--trials 20] [--skip-a] [--rtt-ms 50]
  --rtt-ms N: adds N ms of latency to every packet leaving the client container (tc netem on eth0,
  egress only), i.e. N ms more round-trip time to the server (thresholds tightened by Ben, 2026-12-14).
  --internal: the client reaches the stack through the internal Docker network (dev-hub Caddy, plain
  HTTP), kernel TCP end to end. Through the public URL, rootless Docker relays the client's TCP in
  userspace (slirp4netns/RootlessKit) with a small window: with 50 ms of latency this caps the
  throughput near 1.2 MB/s, an artefact of the test host, not of the client.
Token and logs live in <outdir> (default /tmp/tdesk-large-bench, mode 700).
"""
import json
import os
import shutil
import subprocess
import sys
import threading
import time

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
args = sys.argv[1:]
OUT = args[0] if args and not args[0].startswith("--") else "/tmp/tdesk-large-bench"
CHANGES = int(args[args.index("--changes") + 1]) if "--changes" in args else 1000
TRIALS = int(args[args.index("--trials") + 1]) if "--trials" in args else 20
SKIP_A = "--skip-a" in args
RTT_MS = int(args[args.index("--rtt-ms") + 1]) if "--rtt-ms" in args else 0
INTERNAL = "--internal" in args
NAME = "tdesk-core-bench"
MNT = "/mnt/twake"
D = ["--data-dir", "/out/data", "--cache-dir", "/out/cache"]
STATUS = os.path.join(OUT, "data", "status.json")
results = {"dataset": "large", "instance": "large.cozy.tdesk.dev.sonadresse.com",
           "date": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "thresholds_s": {"a": 60, "b": 5, "c": 30, "d": 2},
           "thresholds_note": "tightened by Ben on 2026-12-14 (were 300 / 60 / 120 / a few seconds), measured with 50 ms RTT"}


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def sh(cmd, **kw):
    return subprocess.run(cmd, check=True, text=True, capture_output=True, **kw).stdout


def dx(*cmd, check=True):
    r = subprocess.run(["docker", "exec", NAME, *cmd], text=True, capture_output=True)
    if check and r.returncode != 0:
        raise RuntimeError(f"{cmd}: rc={r.returncode}\n{r.stdout[-2000:]}\n{r.stderr[-2000:]}")
    return r.stdout


def save():
    with open(os.path.join(OUT, "results.json"), "w") as f:
        json.dump(results, f, indent=1, ensure_ascii=False)


def db_size():
    sizes = {}
    for ext in ["", "-wal", "-shm"]:
        p = os.path.join(OUT, "data", "twake.db" + ext)
        sizes["twake.db" + ext] = os.path.getsize(p) if os.path.exists(p) else 0
    sizes["total"] = sum(sizes.values())
    return sizes


class ServerSampler(threading.Thread):
    """Samples CPU% of the stack and CouchDB containers (docker stats) while running."""

    def __init__(self):
        super().__init__(daemon=True)
        self.samples, self.stop = [], threading.Event()

    def run(self):
        while not self.stop.is_set():
            out = subprocess.run(["docker", "stats", "--no-stream", "--format", "{{.Name}} {{.CPUPerc}}",
                                  "tdesk-stack-stack-1", "tdesk-stack-couchdb-1"], text=True, capture_output=True).stdout
            row = {l.split()[0].replace("tdesk-stack-", "").replace("-1", ""): float(l.split()[1].rstrip("%"))
                   for l in out.splitlines() if l.strip()}
            if row:
                self.samples.append(row)

    def result(self):
        self.stop.set()
        self.join(timeout=10)
        keys = {k for s in self.samples for k in s}
        return {k: {"mean_cpu_pct": round(sum(s.get(k, 0) for s in self.samples) / max(len(self.samples), 1), 1),
                    "max_cpu_pct": max((s.get(k, 0) for s in self.samples), default=0)} for k in sorted(keys)} | \
               {"samples": len(self.samples)}


def measure(*cmd):
    out = dx("python3", "-I", "/tests/measure.py", *cmd)
    lines = out.strip().splitlines()
    m = json.loads(lines[-1].split(" ", 1)[1])
    return "\n".join(lines[:-1]), m


def status():
    try:
        with open(STATUS) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def start_mount(extra=()):
    try:
        os.remove(STATUS)
    except OSError:
        pass
    t0 = time.time()
    subprocess.run(["docker", "exec", "-d", NAME, "bash", "-c",
                    f"exec twake-sync {' '.join(D)} mount {MNT} {' '.join(extra)} >> /out/mount.log 2>&1"], check=True)
    return t0


def wait_up_to_date(t0, timeout=600):
    while time.time() - t0 < timeout:
        s = status()
        if s.get("state") == "up_to_date" and s.get("pending_ops") == 0 and s.get("at", 0) > t0:
            return time.time() - t0, s
        time.sleep(0.05)
    raise RuntimeError(f"not up to date after {timeout}s: {status()}")


def stop_mount():
    dx("bash", "-c", "pkill -TERM -x twake-sync || true")
    for _ in range(100):
        if not dx("bash", "-c", f"mountpoint -q {MNT} && echo y || true").strip():
            break
        time.sleep(0.1)
    time.sleep(0.5)


def proc_stats():
    return json.loads(dx("python3", "-I", "/tests/proc_stats.py", "twake-sync"))


def compare_trees(label):
    """Local DB dump vs independent server walk (GET /files/:id): full equality."""
    t = time.time()
    if RTT_MS:  # the walk is the test oracle (one request per folder), not a measurement
        dx("tc", "qdisc", "del", "dev", "eth0", "root")
    try:
        srv = json.loads(dx("python3", "-I", "/tests/walk_server.py", "/out/token-client.json"))
    finally:
        netem()
    walk_s = time.time() - t
    loc = json.loads(dx("twake-sync", *D, "dump"))
    pick = lambda e: {p: (v["type"], v["id"], v["size"], v["md5"]) for p, v in e["entries"].items()}
    a, b = pick(loc), pick(srv)
    diffs = [p for p in sorted(set(a) | set(b)) if a.get(p) != b.get(p)]
    r = {"local_dirs": loc["dirs"], "local_files": loc["files"], "server_dirs": srv["dirs"],
         "server_files": srv["files"], "identical": not diffs, "differences": len(diffs),
         "first_differences": [[p, a.get(p), b.get(p)] for p in diffs[:10]], "server_walk_s": round(walk_s, 1)}
    log(f"compare ({label}): local {loc['dirs']}d/{loc['files']}f, server {srv['dirs']}d/{srv['files']}f, "
        f"identical={not diffs} ({len(diffs)} diffs)")
    return r, loc


def netem():
    """Simulated latency (re-applied after a link toggle)."""
    if RTT_MS:
        dx("tc", "qdisc", "replace", "dev", "eth0", "root", "netem", "delay", f"{RTT_MS}ms")


def net(up):
    if up:
        dx("bash", "-c", "ip link set eth0 up; ip route replace $(cat /out/defroute)")
        netem()
    else:
        dx("bash", "-c", "ip route show default > /out/defroute; ip link set eth0 down")


def main():
    if os.path.exists(OUT) and SKIP_A:
        pass
    else:
        shutil.rmtree(OUT, ignore_errors=True)
        os.makedirs(OUT)
    os.chmod(OUT, 0o700)  # holds the OAuth token
    log("build")
    sh(["docker", "run", "--rm", "-v", f"{REPO}:/repo", "-v", "tdesk-cargo:/usr/local/cargo/registry",
        "-w", "/repo/core", "tdesk-rust:22.04", "cargo", "build", "--release"])
    tokpath = os.path.join(OUT, "token.json")
    if not os.path.exists(tokpath):
        tok = sh([os.path.join(REPO, "bin/stack"), "token", "large", "io.cozy.files"])
        fd = os.open(tokpath, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        os.write(fd, tok.encode())
        os.close(fd)
    # Token used inside the client container (http:// through Caddy in --internal mode).
    t = json.load(open(tokpath))
    if INTERNAL:
        t["instance"] = t["instance"].replace("https://", "http://")
    fd = os.open(os.path.join(OUT, "token-client.json"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.write(fd, json.dumps(t).encode())
    os.close(fd)
    netargs = []
    if INTERNAL:
        caddy = sh(["docker", "inspect", "-f", '{{(index .NetworkSettings.Networks "dev-hub_default").IPAddress}}',
                    "dev-hub-caddy-1"]).strip()
        host = t["instance"].split("//", 1)[1].rstrip("/")
        netargs = ["--network", "dev-hub_default", "--add-host", f"{host}:{caddy}"]
    subprocess.run(["docker", "rm", "-f", NAME], capture_output=True)
    sh(["docker", "run", "-d", "--name", NAME, "--init", "--device", "/dev/fuse", "--cap-add", "SYS_ADMIN",
        "--cap-add", "NET_ADMIN", "--security-opt", "apparmor=unconfined", *netargs,
        "-v", f"{REPO}/core/target/release/twake-sync:/usr/local/bin/twake-sync:ro",
        "-v", f"{REPO}/tests/core:/tests:ro", "-v", f"{OUT}:/out", "-e", "TWAKE_TOKEN_FILE=/out/token-client.json",
        "--entrypoint", "sleep", "tdesk-e2e:22.04", "infinity"])
    dx("mkdir", "-p", MNT)
    netem()
    results["network"] = {"rtt_added_ms": RTT_MS, "method": f"tc qdisc netem delay {RTT_MS}ms on eth0 of the client container (egress only = +{RTT_MS} ms per round trip)",
                          "ping": dx("bash", "-c", "ping -c 3 -q large.cozy.tdesk.dev.sonadresse.com 2>&1 | tail -1 || true").strip(),
                          "get_version_s": dx("bash", "-c", "curl -s -o /dev/null -w '%{time_total}' " + t["instance"] + "/version || true").strip(),
                          "path": ("internal Docker network: client -> dev-hub Caddy (HTTP) -> cozy-stack, kernel TCP" if INTERNAL
                                   else "public URL: client -> rootless Docker userspace relay -> host nginx (TLS) -> Caddy -> cozy-stack")}
    results["client_host"] = {"cpus": os.cpu_count(), "note": "shared 16-core server, client in a container, "
                              "server reached through nginx + Caddy (TLS) on the same host"}
    try:
        run()
    finally:
        save()
        subprocess.run(["docker", "rm", "-f", NAME], capture_output=True)
        dst = os.path.join(REPO, "tests/core/results-large.json")
        shutil.copy(os.path.join(OUT, "results.json"), dst)
        log("results:", dst)


def run():
    # --- (a) initial sync ---------------------------------------------------------------
    if not SKIP_A:
        log("(a) initial sync")
        sampler = ServerSampler()
        sampler.start()
        out, m = measure("twake-sync", *D, "sync")
        srv_load = sampler.result()
        st = json.loads(out.strip().splitlines()[-1])
        results["a_initial_sync"] = {"seconds": m["wall_s"], "process": m, "pull": st["pull"], "tree": st["tree"],
                                     "server_cpu_during_sync": srv_load, "db_bytes": db_size(),
                                     "pass": m["wall_s"] < 60}
        log(f"(a) {m['wall_s']} s, {st['pull']['changes']} changes, {st['pull']['pages']} pages, "
            f"http {st['pull']['http_seconds']:.1f} s, db {st['pull']['db_seconds']:.1f} s, rss {m['max_rss_kb']} kB")
        results["a_initial_sync"]["check"], _ = compare_trees("after initial sync")
        save()
        # Same, CLI incremental with nothing to do.
        out, m = measure("twake-sync", *D, "sync")
        results["b_cli_incremental_no_change"] = {"seconds": m["wall_s"], "pull": json.loads(out.strip().splitlines()[-1])["pull"]}

    # --- (b) restart, nothing changed ---------------------------------------------------
    log("(b) restart with no change")
    t0 = start_mount()
    secs, s = wait_up_to_date(t0)
    ps = proc_stats()
    t = time.time()
    n = int(dx("bash", "-c", f"find {MNT} | wc -l").strip())
    find_s = time.time() - t
    ps2 = proc_stats()
    results["b_restart_no_change"] = {"seconds_to_up_to_date": round(secs, 3), "status": s, "process_after": ps,
                                      "find_whole_mount": {"entries": n, "seconds": round(find_s, 2), "process_after": ps2},
                                      "db_bytes": db_size(), "pass": secs < 5}
    log(f"(b) up to date in {secs:.2f} s; rss {ps['rss_kb']} kB; find {n} entries in {find_s:.1f} s")
    save()

    # --- (c) 1000 changes, half local (offline), half server (client stopped) -----------
    log("(c) offline local changes + server changes, then restart")
    before, dump0 = compare_trees("before (c)")
    with open(os.path.join(OUT, "dump-before-c.json"), "w") as f:
        json.dump(dump0, f, ensure_ascii=False)
    net(False)
    t = time.time()
    loc = json.loads(dx("python3", "-I", "/tests/local_changes.py", MNT, str(CHANGES // 2)))
    loc["wall_s"] = round(time.time() - t, 2)
    queued = len(dx("twake-sync", *D, "ops").splitlines())
    log(f"(c) local: {loc['changes']} changes in {loc['wall_s']} s -> {queued} queued ops; {loc['by_kind']}")
    stop_mount()
    t = time.time()
    srv = json.loads(sh(["python3", "-I", os.path.join(REPO, "tests/core/server_changes.py"), os.path.join(OUT, "token.json"),
                         os.path.join(OUT, "dump-before-c.json"), str(CHANGES - CHANGES // 2)]))
    log(f"(c) server: {srv['changes']} changes in {srv['seconds']} s; {srv['by_kind']}")
    net(True)
    sampler = ServerSampler()
    sampler.start()
    t0 = start_mount()
    secs, s = wait_up_to_date(t0)
    srv_load = sampler.result()
    ps = proc_stats()
    results["c_1000_changes"] = {"seconds_to_up_to_date": round(secs, 3), "status": s, "local": loc, "queued_ops": queued,
                                 "server": srv, "process_after": ps, "server_cpu_during_catch_up": srv_load,
                                 "db_bytes": db_size(), "pass": secs < 30}
    log(f"(c) up to date both ways in {secs:.2f} s (pulled {s.get('pulled')}, pushed {s.get('pushed')}); rss {ps['rss_kb']} kB")
    results["c_1000_changes"]["check"], _ = compare_trees("after (c)")
    results["c_1000_changes"]["pass"] = results["c_1000_changes"]["pass"] and results["c_1000_changes"]["check"]["identical"]
    conflicts = dx("twake-sync", *D, "ops", "--all")
    results["c_1000_changes"]["parked_ops"] = [json.loads(l) for l in conflicts.splitlines()][:20]
    save()

    # --- (d) latency server -> client, mounted and online --------------------------------
    folder = "/Archives"
    log("(d) latency with realtime")
    lat = json.loads(dx("python3", "-I", "/tests/latency.py", "/out/token-client.json", "/out/data/twake.db", MNT, folder, str(TRIALS)))
    ps = proc_stats()
    results["d_latency_realtime"] = {"mode": "realtime WebSocket + poll 30 s", **{k: v["summary"] for k, v in lat.items()},
                                     "samples": {k: v["samples"] for k, v in lat.items()}, "process_after": ps}
    log("(d) realtime:", {k: v["summary"] for k, v in lat.items()})
    stop_mount()
    log("(d) latency with polling only (5 s)")
    t0 = start_mount(["--no-realtime", "--poll", "5"])
    wait_up_to_date(t0)
    lat = json.loads(dx("python3", "-I", "/tests/latency.py", "/out/token-client.json", "/out/data/twake.db", MNT, folder, str(max(TRIALS // 2, 5))))
    results["d_latency_polling_5s"] = {"mode": "polling every 5 s, no WebSocket", **{k: v["summary"] for k, v in lat.items()},
                                       "samples": {k: v["samples"] for k, v in lat.items()}}
    log("(d) polling:", {k: v["summary"] for k, v in lat.items()})
    stop_mount()
    results["db_bytes_final"] = db_size()


if __name__ == "__main__":
    main()
