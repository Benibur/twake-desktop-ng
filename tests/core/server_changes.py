#!/usr/bin/env python3
"""Scenario (c), server half: N metadata changes made through the Twake API ("another client").

Targets only items below the top-level folders given with --roots (disjoint from the local
half, local_changes.py), picked from a `twake-sync dump` of the synced tree. Deterministic.
Mix for N=500: 100 create (small files), 50 mkdir, 75 small content modifications (PUT),
100 file renames, 65 file moves, 20 folder renames, 10 folder moves, 80 trash (DELETE).
Prints JSON: counts per kind, total seconds, mean/p95 request latency per kind.
Stdlib only. Usage: server_changes.py <token.json> <dump.json> <n> [--roots A,B,C] [--seed S]
"""
import base64
import hashlib
import json
import random
import sys
import time
# Run tag: names stay unique when the scenario is replayed on the same instance.
TAG = format(int(time.time()) % 1000000, "x")
import urllib.parse
import urllib.request

tok = json.load(open(sys.argv[1]))
BASE, TOKEN = tok["instance"].rstrip("/"), tok["access_token"]


def call(method, path, body=None, headers=None):
    h = {"Authorization": "Bearer " + TOKEN, "Accept": "application/vnd.api+json"}
    h.update(headers or {})
    req = urllib.request.Request(BASE + path, data=body, method=method, headers=h)
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read() or b"{}")


def main():
    dump = json.load(open(sys.argv[2]))
    n = int(sys.argv[3])
    roots = ["Marketing", "Juridique", "Développement"]
    seed = 2
    args = sys.argv[4:]
    for i, a in enumerate(args):
        if a == "--roots":
            roots = args[i + 1].split(",")
        if a == "--seed":
            seed = int(args[i + 1])
    rnd = random.Random(seed)
    inside = lambda p: any(p == "/" + r or p.startswith("/" + r + "/") for r in roots)
    entries = {p: e for p, e in dump["entries"].items() if inside(p)}
    # Names already lengthened by earlier runs (the seed is fixed: the same items are picked again) are left
    # alone: one more suffix would pass the server's limit (422).
    short = lambda p: len(p.rsplit("/", 1)[1].encode()) <= 120
    files = sorted(p for p, e in entries.items() if e["type"] == "file" and short(p))
    dirs = sorted(p for p, e in entries.items() if e["type"] == "directory")
    depth = lambda p: p.count("/")
    leaves = sorted(d for d in dirs if depth(d) == 4 and short(d)
                    and not any(x.startswith(d + "/") for x in dirs if depth(x) == 5))
    rnd.shuffle(files)
    rnd.shuffle(leaves)
    scale = n / 500
    reserved = set(leaves[: round(30 * scale)])
    # Files below a reserved folder are left alone (the folder moves).
    files = [f for f in files if not any(f.startswith(d + "/") for d in reserved)]
    dirs = [d for d in dirs if d not in reserved]
    rid = lambda p: entries[p]["id"]
    lat, counts = {}, {}

    def timed(kind, fn):
        t = time.monotonic()
        r = fn()
        lat.setdefault(kind, []).append(time.monotonic() - t)
        counts[kind] = counts.get(kind, 0) + 1
        return r

    def patch(fid, attrs):
        body = json.dumps({"data": {"type": "io.cozy.files", "id": fid, "attributes": attrs}}).encode()
        return call("PATCH", "/files/" + fid, body, {"Content-Type": "application/vnd.api+json"})

    t0 = time.monotonic()
    new_dirs = []
    for i in range(round(50 * scale)):
        parent = rid(rnd.choice(dirs))
        d = timed("mkdir", lambda: call("POST", f"/files/{parent}?Type=directory&Name="
                                        + urllib.parse.quote(f"Nouveau dossier serveur {i:03d}-{TAG}")))
        new_dirs.append(d["data"]["id"])
    for i in range(round(100 * scale)):
        parent = rnd.choice(new_dirs) if i % 3 == 0 else rid(rnd.choice(dirs))
        data = f"créé sur le serveur {i}\n".encode()
        md5 = base64.b64encode(hashlib.md5(data).digest()).decode()
        timed("create", lambda: call("POST", f"/files/{parent}?Type=file&Name="
                                     + urllib.parse.quote(f"Créé serveur {i:03d}-{TAG}.txt"), data,
                                     {"Content-MD5": md5, "Content-Type": "text/plain"}))
    for i in range(round(75 * scale)):
        fid = rid(files.pop())
        data = f"modifié sur le serveur {i}\n".encode()
        md5 = base64.b64encode(hashlib.md5(data).digest()).decode()
        timed("modify", lambda: call("PUT", "/files/" + fid, data,
                                     {"Content-MD5": md5, "Content-Type": "text/plain"}))
    for i in range(round(100 * scale)):
        p = files.pop()
        stem, dot, ext = p.rsplit("/", 1)[1].rpartition(".")
        name = f"{stem} (renommé serveur {i}-{TAG}).{ext}" if dot else f"{ext} (renommé serveur {i}-{TAG})"
        timed("rename_file", lambda: patch(rid(p), {"name": name}))
    for i in range(round(65 * scale)):
        p = files.pop()
        dest = rid(rnd.choice(dirs))
        timed("move_file", lambda: patch(rid(p), {"dir_id": dest, "name": f"déplacé serveur {i}-{TAG} - " + p.rsplit("/", 1)[1]}))
    deep = sorted(reserved)
    for i in range(round(20 * scale)):
        d = deep.pop()
        timed("rename_dir", lambda: patch(rid(d), {"name": d.rsplit("/", 1)[1] + f" (renommé serveur {i}-{TAG})"}))
    for i in range(round(10 * scale)):
        d = deep.pop()
        dest = rnd.choice(new_dirs)
        timed("move_dir", lambda: patch(rid(d), {"dir_id": dest}))
    done = sum(counts.values())
    while done < n:
        p = files.pop()
        timed("trash", lambda: call("DELETE", "/files/" + rid(p)))
        done += 1
    total = time.monotonic() - t0
    stats = {k: {"n": len(v), "mean_ms": round(1000 * sum(v) / len(v), 1),
                 "p95_ms": round(1000 * sorted(v)[int(0.95 * (len(v) - 1))], 1)} for k, v in lat.items()}
    print(json.dumps({"changes": done, "by_kind": counts, "seconds": round(total, 3), "latency": stats},
                     ensure_ascii=False))


if __name__ == "__main__":
    main()
