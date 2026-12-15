#!/usr/bin/env python3
"""Kernel cache invalidation: delay between a change made on the server (API) and its
visibility **through the kernel's cache** of the FUSE mount, for an application that already
looked at the file (its entry and attributes are cached by the kernel). Stdlib only, runs in
the test container (same clock as the client).

For each trial, in <folder> (server path, exists):
  - update: a file is stat'ed every 5 ms through the mount; its content is replaced on the
    server (new size): time until os.stat() shows the new size;
  - rename: the old name is checked every 5 ms (os.path.exists, cached dentry); the file is
    renamed on the server: time until the old name stops resolving (and the new one resolves);
  - trash: same, the file is moved to the trash on the server: time until it is gone.
Also the time until the local database has the change (reference).
Usage: inval.py <token.json> <db> <mount> <folder> <trials> [timeout_s]
Prints JSON: per kind, samples and min/median/p95/max (seconds), plus the database times.
"""
import base64
import hashlib
import json
import os
import sqlite3
import statistics
import sys
import time
import urllib.parse
import urllib.request

tok = json.load(open(sys.argv[1]))
BASE, TOKEN = tok["instance"].rstrip("/"), tok["access_token"]
DB, MNT, FOLDER, TRIALS = sys.argv[2], sys.argv[3], sys.argv[4], int(sys.argv[5])
TIMEOUT = float(sys.argv[6]) if len(sys.argv) > 6 else 15.0


def call(method, path, body=None, headers=None):
    h = {"Authorization": "Bearer " + TOKEN, "Accept": "application/vnd.api+json"}
    h.update(headers or {})
    req = urllib.request.Request(BASE + path, data=body, method=method, headers=h)
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read() or b"{}")


def md5(b):
    return base64.b64encode(hashlib.md5(b).digest()).decode()


def db_row(id_):
    con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True, timeout=5)
    try:
        return con.execute("SELECT name, size, trashed FROM nodes WHERE id = ?", (id_,)).fetchone()
    finally:
        con.close()


def wait(pred, t0):
    while time.time() - t0 < TIMEOUT:
        if pred():
            return time.time() - t0
        time.sleep(0.005)
    return None


def wait2(mount, db, t0):
    """Polls both conditions together: (mount time, database time)."""
    tm = td = None
    while time.time() - t0 < TIMEOUT and (tm is None or td is None):
        now = time.time() - t0
        if tm is None and mount():
            tm = now
        if td is None and db():
            td = now
        time.sleep(0.005)
    return tm, td


def summary(xs):
    ok = sorted(x for x in xs if x is not None)
    if not ok:
        return {"n": len(xs), "timeouts": len(xs)}
    return {"n": len(xs), "timeouts": len(xs) - len(ok), "min": round(ok[0], 3),
            "median": round(statistics.median(ok), 3),
            "p95": round(ok[min(len(ok) - 1, int(len(ok) * 0.95))], 3), "max": round(ok[-1], 3)}


folder_id = call("GET", "/files/metadata?Path=" + urllib.parse.quote(FOLDER))["data"]["id"]
local_dir = os.path.join(MNT, FOLDER.lstrip("/"))
res = {k: [] for k in ("update", "update_db", "rename", "rename_db", "trash", "trash_db")}
for i in range(TRIALS):
    name = f"inval-{os.getpid()}-{i}.txt"
    body = b"v1"
    d = call("POST", f"/files/{folder_id}?Type=file&Name={urllib.parse.quote(name)}", body,
             {"Content-MD5": md5(body), "Content-Type": "text/plain"})["data"]
    fid, rev = d["id"], d["meta"]["rev"]
    path = os.path.join(local_dir, name)
    if wait(lambda: os.path.exists(path), time.time()) is None:
        raise SystemExit(f"{name} never appeared in the mount")
    os.stat(path)  # entry + attributes now cached by the kernel
    # update: new content, new size
    body = b"version 2 " * (i + 2)
    t0 = time.time()
    d = call("PUT", f"/files/{fid}", body, {"Content-MD5": md5(body), "If-Match": rev,
                                             "Content-Type": "text/plain"})["data"]
    rev = d["meta"]["rev"]
    m, b = wait2(lambda: os.stat(path).st_size == len(body),
                 lambda: (db_row(fid) or (0, 0, 0))[1] == len(body), t0)
    res["update"].append(m)
    res["update_db"].append(b)
    # rename: the old (cached) name must stop resolving
    new = name.replace(".txt", "-renamed.txt")
    os.path.exists(path)
    t0 = time.time()
    call("PATCH", f"/files/{fid}", json.dumps({"data": {"type": "io.cozy.files", "id": fid,
         "attributes": {"name": new}}}).encode(), {"Content-Type": "application/vnd.api+json"})
    m, b = wait2(lambda: not os.path.exists(path) and os.path.exists(os.path.join(local_dir, new)),
                 lambda: (db_row(fid) or ("",))[0] == new, t0)
    res["rename"].append(m)
    res["rename_db"].append(b)
    # trash
    path = os.path.join(local_dir, new)
    os.stat(path)
    t0 = time.time()
    call("DELETE", f"/files/{fid}")
    m, b = wait2(lambda: not os.path.exists(path), lambda: (db_row(fid) or (0, 0, 1))[2] == 1, t0)
    res["trash"].append(m)
    res["trash_db"].append(b)
    call("DELETE", f"/files/trash/{fid}")
print(json.dumps({k: {"summary": summary(v), "samples": [None if x is None else round(x, 3) for x in v]}
                  for k, v in res.items()}))
