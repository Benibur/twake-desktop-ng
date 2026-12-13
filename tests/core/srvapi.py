#!/usr/bin/env python3
"""Tiny server-side helper for the write tests (stdlib only), acting as "another client".
Usage: srvapi.py <token.json> mkdir <name>          -> prints the new directory id
       srvapi.py <token.json> meta <path>           -> prints {"id","rev","md5","size"}
       srvapi.py <token.json> content <id>          -> prints the content (utf-8)
       srvapi.py <token.json> put <id> <text>       -> replaces the content (If-Match: current rev)
       srvapi.py <token.json> destroy <id>          -> trash, then delete from the trash
"""
import base64
import hashlib
import json
import sys
import urllib.parse
import urllib.request

tok = json.load(open(sys.argv[1]))
BASE, TOKEN = tok["instance"].rstrip("/"), tok["access_token"]


def call(method, path, body=None, headers=None):
    h = {"Authorization": "Bearer " + TOKEN, "Accept": "application/vnd.api+json"}
    h.update(headers or {})
    req = urllib.request.Request(BASE + path, data=body, method=method, headers=h)
    with urllib.request.urlopen(req, timeout=30) as r:
        data = r.read()
        return json.loads(data) if data and r.headers.get("Content-Type", "").find("json") >= 0 else data


def meta(path):
    d = call("GET", "/files/metadata?Path=" + urllib.parse.quote(path))["data"]
    a = d["attributes"]
    return {"id": d["id"], "rev": d["meta"]["rev"], "md5": a.get("md5sum"), "size": int(a.get("size") or 0)}


cmd = sys.argv[2]
if cmd == "mkdir":
    d = call("POST", "/files/io.cozy.files.root-dir?Type=directory&Name=" + urllib.parse.quote(sys.argv[3]))
    print(d["data"]["id"])
elif cmd == "meta":
    print(json.dumps(meta(sys.argv[3])))
elif cmd == "content":
    sys.stdout.write(call("GET", "/files/download/" + sys.argv[3]).decode())
elif cmd == "put":
    fid, text = sys.argv[3], sys.argv[4].encode()
    cur = call("GET", "/files/" + fid)["data"]["meta"]["rev"]
    md5 = base64.b64encode(hashlib.md5(text).digest()).decode()
    d = call("PUT", "/files/" + fid, text, {"Content-MD5": md5, "If-Match": cur, "Content-Type": "text/plain"})
    print(d["data"]["meta"]["rev"])
elif cmd == "destroy":
    call("DELETE", "/files/" + sys.argv[3])
    call("DELETE", "/files/trash/" + sys.argv[3])
    print("destroyed")
