#!/usr/bin/env python3
"""Adds two "big folders" to the instance `large` (its generated tree has at most ~50 children per folder), for the
listing measurements of tests/perf (stdlib only, from the host, through the API; idempotent: only what is missing
is created, so a second run costs one listing):
  /Perf gros dossiers/10000 fichiers   10 000 small files (photos, scans: a flat folder)
  /Perf gros dossiers/1000 dossiers    1 000 sub-folders with 3 files each (each sub-folder costs a subtree count
                                       in tree.list: size, files, offline state)
Usage: big_folders.py <token.json> [files=10000] [dirs=1000]
"""
import base64
import concurrent.futures
import hashlib
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

tok = json.load(open(sys.argv[1]))
BASE, TOKEN = tok["instance"].rstrip("/"), tok["access_token"]
N_FILES = int(sys.argv[2]) if len(sys.argv) > 2 else 10000
N_DIRS = int(sys.argv[3]) if len(sys.argv) > 3 else 1000
TOP = "Perf gros dossiers"


def call(method, path, body=None, headers=None):
    h = {"Authorization": "Bearer " + TOKEN, "Accept": "application/vnd.api+json"}
    h.update(headers or {})
    for attempt in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(BASE + path, data=body, method=method, headers=h), timeout=60) as r:
                data = r.read()
                return json.loads(data) if data else None
        except urllib.error.HTTPError as e:
            if e.code == 409:  # already there (a previous partial run)
                return None
            if e.code < 500 or attempt == 4:
                raise
        except OSError:
            if attempt == 4:
                raise
        time.sleep(1 + attempt)


def dir_id(parent, name):
    """Id of folder `name` under `parent` (created when missing)."""
    path = "/" + name if parent == "io.cozy.files.root-dir" else None
    if path is None:
        ppath = call("GET", f"/files/{parent}")["data"]["attributes"]["path"]
        path = f"{ppath}/{name}"
    try:
        return call("GET", "/files/metadata?Path=" + urllib.parse.quote(path))["data"]["id"]
    except urllib.error.HTTPError as e:
        if e.code != 404:
            raise
    return call("POST", f"/files/{parent}?Type=directory&Name={urllib.parse.quote(name)}")["data"]["id"]


def names(did):
    """Names of the children of a folder (paginated)."""
    out, url = set(), f"/files/{did}?page[limit]=1000"
    while url:
        d = call("GET", url)
        out.update(i["attributes"]["name"] for i in d.get("included", []))
        url = (d.get("links") or {}).get("next")
    return out


def create_file(did, name):
    body = f"{name}\n".encode()
    md5 = base64.b64encode(hashlib.md5(body).digest()).decode()
    call("POST", f"/files/{did}?Type=file&Name={urllib.parse.quote(name)}", body,
         {"Content-Type": "text/plain", "Content-MD5": md5})


t0 = time.time()
top = dir_id("io.cozy.files.root-dir", TOP)
flat = dir_id(top, "10000 fichiers")
many = dir_id(top, "1000 dossiers")
have = names(flat)
todo = [f"Scan {i:05d}.txt" for i in range(N_FILES) if f"Scan {i:05d}.txt" not in have]
with concurrent.futures.ThreadPoolExecutor(8) as ex:
    list(ex.map(lambda n: create_file(flat, n), todo))
have_dirs = names(many)
made = 0
for i in range(N_DIRS):
    n = f"Dossier {i:04d}"
    if n in have_dirs:
        continue
    sub = call("POST", f"/files/{many}?Type=directory&Name={urllib.parse.quote(n)}")
    sub_id = sub["data"]["id"] if sub else dir_id(many, n)
    with concurrent.futures.ThreadPoolExecutor(3) as ex:
        list(ex.map(lambda k: create_file(sub_id, f"Note {k}.txt"), range(3)))
    made += 1
print(json.dumps({"flat_id": flat, "many_id": many, "files_created": len(todo), "dirs_created": made,
                  "seconds": round(time.time() - t0, 1)}))
