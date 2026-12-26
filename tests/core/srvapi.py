#!/usr/bin/env python3
"""Tiny server-side helper for the write tests (stdlib only), acting as "another client".
Usage: srvapi.py <token.json> mkdir <name>          -> prints the new directory id
       srvapi.py <token.json> meta <path>           -> prints {"id","rev","md5","size"}
       srvapi.py <token.json> content <id>          -> prints the content (utf-8)
       srvapi.py <token.json> put <id> <text>       -> replaces the content (If-Match: current rev)
       srvapi.py <token.json> destroy <id>          -> trash, then delete from the trash
       srvapi.py <token.json> create <dir-id> <name> <text> -> creates a file, prints its id
       srvapi.py <token.json> purge <id>            -> delete an item already in the trash
       srvapi.py <token.json> info <id>             -> prints {"id","rev","name","dir_id","trashed","md5","path"}
       srvapi.py <token.json> exists <path>         -> exit 0 if the path exists (outside the trash), 1 otherwise
       srvapi.py <token.json> ls <path>             -> prints the sorted child names, one per line
       srvapi.py <token.json> trash <id>            -> move to the trash (no purge)
       srvapi.py <token.json> restore <id>          -> restore from the trash
       srvapi.py <token.json> rename <id> <name>    -> rename (If-Match: current rev)
       srvapi.py <token.json> trash_ls              -> names at the top level of the trash
       srvapi.py <token.json> kept <id> <text>      -> where a replaced content of file <id> still is: "history <version id>",
                                                       or "trash <id> <name>" (from the same folder); exit 1 if it is lost
"""
import base64
import hashlib
import json
import sys
import urllib.error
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
elif cmd == "info":
    d = call("GET", "/files/" + sys.argv[3])["data"]
    a = d["attributes"]
    print(json.dumps({"id": d["id"], "rev": d["meta"]["rev"], "name": a.get("name"), "dir_id": a.get("dir_id"),
                      "trashed": bool(a.get("trashed")) or (a.get("path") or "").startswith("/.cozy_trash"),
                      "md5": a.get("md5sum"), "path": a.get("path")}, ensure_ascii=False))
elif cmd == "exists":
    try:
        meta(sys.argv[3])
    except urllib.error.HTTPError as e:
        sys.exit(1 if e.code == 404 else 2)
elif cmd == "ls":
    d = call("GET", "/files/metadata?Path=" + urllib.parse.quote(sys.argv[3]))
    url = "/files/" + d["data"]["id"] + "?page%5Blimit%5D=1000"
    names = []
    while url:
        r = call("GET", url)
        names += [i["attributes"]["name"] for i in r.get("included", [])]
        url = (r.get("links") or {}).get("next")
    print("\n".join(sorted(names)))
elif cmd == "trash":
    call("DELETE", "/files/" + sys.argv[3])
    print("trashed")
elif cmd == "restore":
    d = call("POST", "/files/trash/" + sys.argv[3])
    print(d["data"]["id"])
elif cmd == "rename":
    fid, name = sys.argv[3], sys.argv[4]
    cur = call("GET", "/files/" + fid)["data"]["meta"]["rev"]
    body = json.dumps({"data": {"type": "io.cozy.files", "id": fid, "attributes": {"name": name}}}).encode()
    call("PATCH", "/files/" + fid, body, {"If-Match": cur, "Content-Type": "application/vnd.api+json"})
    print("renamed")
elif cmd == "trash_ls":
    url = "/files/trash?page%5Blimit%5D=1000"
    names = []
    while url:
        r = call("GET", url)
        names += [i["attributes"]["name"] for i in r.get("data", [])]
        url = (r.get("links") or {}).get("next")
    print("\n".join(sorted(names)))
elif cmd == "kept":
    md5 = base64.b64encode(hashlib.md5(sys.argv[4].encode()).digest()).decode()
    f = call("GET", "/files/" + sys.argv[3])
    for v in f.get("included", []):
        if v["type"] == "io.cozy.files.versions" and v["attributes"]["md5sum"] == md5:
            print("history", v["id"])
            sys.exit(0)
    folder = call("GET", "/files/" + f["data"]["attributes"]["dir_id"])["data"]["attributes"]["path"]
    url = "/files/trash?page%5Blimit%5D=1000"
    while url:
        r = call("GET", url)
        for i in r.get("data", []):
            if (i["attributes"].get("md5sum"), i["attributes"].get("restore_path")) == (md5, folder):
                print("trash", i["id"], i["attributes"]["name"])
                sys.exit(0)
        url = (r.get("links") or {}).get("next")
    sys.exit(1)
elif cmd == "purge":
    call("DELETE", "/files/trash/" + sys.argv[3])
    print("purged")
elif cmd == "create":
    text = sys.argv[5].encode()
    md5 = base64.b64encode(hashlib.md5(text).digest()).decode()
    d = call("POST", "/files/" + sys.argv[3] + "?Type=file&Name=" + urllib.parse.quote(sys.argv[4]), text,
             {"Content-MD5": md5, "Content-Type": "text/plain"})
    print(d["data"]["id"])
