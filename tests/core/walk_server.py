#!/usr/bin/env python3
"""Independent view of a Twake drive for the core integration tests.

Walks the tree with the JSON:API directory listing (GET /files/:id, paginated), which is a
different code path from the changes feed used by twake-sync, and prints JSON:
{"dirs": n, "files": n, "bytes": n, "entries": {"/path": {"type", "id", "size", "md5"}}}.
Trash excluded. Stdlib only.
Usage: walk_server.py <token.json>
"""
import json
import sys
import urllib.parse
import urllib.request

TRASH = "io.cozy.files.trash-dir"


def main():
    tok = json.load(open(sys.argv[1]))
    base, token = tok["instance"].rstrip("/"), tok["access_token"]

    def get(path):
        req = urllib.request.Request(base + path, headers={"Authorization": "Bearer " + token,
                                                           "Accept": "application/vnd.api+json"})
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.load(r)

    entries, stack = {}, [("io.cozy.files.root-dir", "")]
    while stack:
        dir_id, dir_path = stack.pop()
        url = "/files/" + urllib.parse.quote(dir_id) + "?page%5Blimit%5D=1000"
        while url:
            d = get(url)
            for item in d.get("included", []):
                a = item["attributes"]
                if item["id"] == TRASH or a.get("trashed"):
                    continue
                p = dir_path + "/" + a["name"]
                entries[p] = {"type": a["type"], "id": item["id"],
                              "size": int(a.get("size") or 0), "md5": a.get("md5sum")}
                if a["type"] == "directory":
                    stack.append((item["id"], p))
            url = (d.get("links") or {}).get("next")
    files = [e for e in entries.values() if e["type"] == "file"]
    print(json.dumps({"dirs": len(entries) - len(files), "files": len(files),
                      "bytes": sum(e["size"] for e in files), "entries": entries},
                     ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
