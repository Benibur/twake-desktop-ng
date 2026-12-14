#!/usr/bin/env python3
"""Scenario (d): delay between a change made on the server (API) and its visibility on the
client, while the client is mounted and online. Stdlib only, runs in the test container
(same clock as the client).

For each trial: create a small file through the API in <folder>, then poll every 10 ms
(1) the local SQLite database (row with that name, read-only connection) and (2) the FUSE
mount (os.path.exists); then rename it through the API and measure again; then trash it.
Prints JSON: per kind, all samples and min/median/p95/max in seconds.
Usage: latency.py <token.json> <db> <mount> <folder (server path, exists)> <trials>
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


def call(method, path, body=None, headers=None):
    h = {"Authorization": "Bearer " + TOKEN, "Accept": "application/vnd.api+json"}
    h.update(headers or {})
    req = urllib.request.Request(BASE + path, data=body, method=method, headers=h)
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read() or b"{}")


def in_db(name):
    con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True, timeout=5)
    try:
        return con.execute("SELECT 1 FROM nodes WHERE name = ? AND trashed = 0", (name,)).fetchone() is not None
    finally:
        con.close()


def wait(name, t0, timeout=60):
    seen_db = seen_mnt = None
    path = os.path.join(MNT, FOLDER.strip("/"), name)
    while time.monotonic() - t0 < timeout and (seen_db is None or seen_mnt is None):
        if seen_db is None and in_db(name):
            seen_db = time.monotonic() - t0
        if seen_mnt is None and os.path.exists(path):
            seen_mnt = time.monotonic() - t0
        time.sleep(0.01)
    return seen_db, seen_mnt


def summary(xs):
    xs = [x for x in xs if x is not None]
    if not xs:
        return None
    s = sorted(xs)
    return {"n": len(s), "min": round(s[0], 3), "median": round(statistics.median(s), 3),
            "p95": round(s[int(0.95 * (len(s) - 1))], 3), "max": round(s[-1], 3)}


folder_id = call("GET", "/files/metadata?Path=" + urllib.parse.quote(FOLDER))["data"]["id"]
res = {"create_db": [], "create_mount": [], "rename_db": [], "rename_mount": []}
for i in range(TRIALS):
    name = f"latence-{os.getpid()}-{i}.txt"
    data = f"latence {i}\n".encode()
    md5 = base64.b64encode(hashlib.md5(data).digest()).decode()
    t0 = time.monotonic()
    d = call("POST", f"/files/{folder_id}?Type=file&Name=" + urllib.parse.quote(name), data,
             {"Content-MD5": md5, "Content-Type": "text/plain"})
    db, mnt = wait(name, t0)
    res["create_db"].append(db)
    res["create_mount"].append(mnt)
    fid = d["data"]["id"]
    new = name.replace(".txt", "-renommé.txt")
    body = json.dumps({"data": {"type": "io.cozy.files", "id": fid, "attributes": {"name": new}}}).encode()
    t0 = time.monotonic()
    call("PATCH", "/files/" + fid, body, {"Content-Type": "application/vnd.api+json"})
    db, mnt = wait(new, t0)
    res["rename_db"].append(db)
    res["rename_mount"].append(mnt)
    call("DELETE", "/files/" + fid)
    call("DELETE", "/files/trash/" + fid)
    time.sleep(0.3)
print(json.dumps({k: {"summary": summary(v), "samples": [None if x is None else round(x, 3) for x in v]}
                  for k, v in res.items()}))
