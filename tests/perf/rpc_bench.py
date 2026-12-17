#!/usr/bin/env python3
"""Latency of the sync service's local API (JSON-RPC over the Unix socket) on the biggest folders of the
mounted tree (stdlib only; runs next to twake-sync, e.g. in the tdesk-e2e container of tests/perf/run.sh).

Folders measured: the root, the 3 folders with the most direct children, the folder with the most child
folders (each child folder costs a subtree count: size, files, offline state). For each one:
  tree.list {id, files: true}   (what the Drive window asks, lot 8): first call, then N calls
  tree.list {id}                (folders only: the app's tree / « Choisir les dossiers »)
plus item.info {id} on random files and `status`.
The SQLite database is read (read-only) only to find the folders and the sample of files.
Usage: rpc_bench.py <socket> <twake.db> [trials=20] [dump_dir]
Prints a JSON object; with dump_dir, writes <dump_dir>/biggest-tree-list.json (tree.list of the biggest folder)
for the Drive window harness (tests/perf/drive-listing.ts).
"""
import json
import random
import socket
import sqlite3
import sys
import time

SOCK, DB = sys.argv[1], sys.argv[2]
TRIALS = int(sys.argv[3]) if len(sys.argv) > 3 else 20
DUMP = sys.argv[4] if len(sys.argv) > 4 else None

s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect(SOCK)
f = s.makefile("rwb")
n = 0


def call(method, params=None):
    """One call on the persistent connection: (seconds, result, response bytes)."""
    global n
    n += 1
    t = time.perf_counter()
    f.write((json.dumps({"jsonrpc": "2.0", "id": n, "method": method, "params": params or {}}) + "\n").encode())
    f.flush()
    line = f.readline()
    dt = time.perf_counter() - t
    r = json.loads(line)
    if "error" in r:
        raise RuntimeError(f"{method} {params}: {r['error']}")
    return dt, r["result"], len(line)


def summary(xs):
    xs = sorted(xs)
    pick = lambda q: xs[min(len(xs) - 1, int(q * len(xs)))]
    return {"n": len(xs), "p50_ms": round(pick(0.5) * 1000, 2), "p95_ms": round(pick(0.95) * 1000, 2),
            "max_ms": round(xs[-1] * 1000, 2)}


db = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
VISIBLE = "coalesce(l_trashed, trashed) = 0"
by_children = db.execute(f"SELECT vis_parent, count(*) c FROM nodes WHERE {VISIBLE} AND vis_parent IS NOT NULL "
                         "GROUP BY vis_parent ORDER BY c DESC LIMIT 3").fetchall()
by_dirs = db.execute(f"SELECT vis_parent, count(*) c FROM nodes WHERE {VISIBLE} AND kind = 'directory' "
                     "AND vis_parent IS NOT NULL GROUP BY vis_parent ORDER BY c DESC LIMIT 1").fetchall()
files = [r[0] for r in db.execute(f"SELECT id FROM nodes WHERE {VISIBLE} AND kind = 'file'")]
db.close()

folders = [("root", "io.cozy.files.root-dir")] + [(f"most children #{i + 1}", r[0]) for i, r in enumerate(by_children)] \
    + [("most child folders", r[0]) for r in by_dirs]
out = {"trials": TRIALS, "folders": []}
seen = set()
for label, fid in folders:
    if fid in seen:
        continue
    seen.add(fid)
    first, items, size = call("tree.list", {"id": fid, "files": True})
    warm = [call("tree.list", {"id": fid, "files": True})[0] for _ in range(TRIALS)]
    d_first, dirs, _ = call("tree.list", {"id": fid})
    warm_dirs = [call("tree.list", {"id": fid})[0] for _ in range(TRIALS)]
    path = call("item.info", {"id": fid})[1]["path"] if fid != "io.cozy.files.root-dir" else "/"
    out["folders"].append({
        "label": label, "id": fid, "path": path, "children": len(items),
        "child_folders": sum(1 for i in items if i["type"] == "directory"), "response_bytes": size,
        "tree_list_files": {"first_ms": round(first * 1000, 2), **summary(warm)},
        "tree_list_dirs_only": {"first_ms": round(d_first * 1000, 2), **summary(warm_dirs)},
    })
    if DUMP and label == "most children #1":
        with open(f"{DUMP}/biggest-tree-list.json", "w") as w:
            json.dump({"id": fid, "path": path, "items": items}, w, ensure_ascii=False)

random.seed(1)
sample = random.sample(files, min(200, len(files)))
out["item_info"] = summary([call("item.info", {"id": i})[0] for i in sample])
out["status"] = summary([call("status")[0] for _ in range(TRIALS)])
s.close()
print(json.dumps(out))
