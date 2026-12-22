#!/usr/bin/env python3
"""Shared drives of the edge-case suite (tests/core/edge.py, scenarios EDGE-SD-*), on the host.

The instance "edge2" (`bin/stack reset edge`) owns fresh shared drives, shared read-write with
"edge" (the service's account) at each run: some scenarios revoke edge or turn it read-only, so
nothing is reused between runs.

  setup <outdir>    removes edge2's drives left by an earlier run, creates the drives of DRIVES,
                    accepts the invitations as edge (Mailpit -> discovery -> accept) and writes
                    <outdir>/edge-drives.json {key: {sharing_id, root_id, name}};
  cleanup <outdir>  removes every drive of edge2 (members revoked, root folder destroyed).
Inputs: <outdir>/token-edge-owner.json (owner edge2, `bin/stack token edge2 io.cozy.files`) and
<outdir>/token-edge-api.json (edge, the helper's client). Stdlib only, no secret printed.
Env: MAILPIT_CONTAINER (default tdesk-stack-stack-1: has curl and reaches "mailpit").
"""
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

MAILPIT = os.environ.get("MAILPIT_CONTAINER", "tdesk-stack-stack-1")
# key -> (description = drive name shown to members, name of the root folder on edge2's side)
DRIVES = {
    "A": ("Drive A", "Drive A"),
    "B": ("Drive B", "Drive B"),
    "R": ("Drive Retiré", "Drive Retiré"),   # edge is removed from it (EDGE-SD-04)
    "X": ("Drive Retiré 2", "Drive Retiré 2"),  # removed after offline changes (EDGE-SD-11)
    "L": ("Drive Lecture", "Drive Lecture"),  # turned read-only (EDGE-SD-08, EDGE-SD-09)
    "P1": ("Projet", "Projet un"),            # two drives with the same name (EDGE-SD-07)
    "P2": ("Projet", "Projet deux"),
}


def log(*a):
    print("[edge-drives]", *a, file=sys.stderr, flush=True)


class Api:
    def __init__(self, token_file):
        t = json.load(open(token_file))
        self.base, self.token = t["instance"].rstrip("/"), t["access_token"]

    def call(self, method, path, body=None):
        h = {"Authorization": "Bearer " + self.token, "Accept": "application/vnd.api+json"}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            h["Content-Type"] = "application/vnd.api+json"
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=h)
        with urllib.request.urlopen(req, timeout=60) as r:
            out = r.read()
            return json.loads(out) if out and "json" in r.headers.get("Content-Type", "") else None


def mailpit(path):
    out = subprocess.run(["docker", "exec", MAILPIT, "curl", "-fsS", "http://mailpit:8025" + path],
                         capture_output=True, text=True, check=True).stdout
    return json.loads(out)


def discovery_state(email, sid, timeout=90):
    """State of the discovery link of the invitation, or None when the mail links straight to
    the member's instance (the owner already knows it: the sharing is already there)."""
    pat = re.compile(r"/sharings/" + re.escape(sid) + r"/discovery\?state=([A-Za-z0-9_\-]+)"
                     r"|authorize/sharing\?sharing_id=" + re.escape(sid) + r"&state=([A-Za-z0-9_\-]+)")
    t0 = time.time()
    while time.time() - t0 < timeout:
        res = mailpit("/api/v1/search?" + urllib.parse.urlencode({"query": f"to:{email}", "limit": 30}))
        for m in res.get("messages", []):
            msg = mailpit("/api/v1/message/" + m["ID"])
            hit = pat.search(((msg.get("Text") or "") + (msg.get("HTML") or "")).replace("&amp;", "&"))
            if hit:
                return hit.group(1)  # None for a direct link
        time.sleep(1)
    raise RuntimeError(f"no invitation mail for {email} / sharing {sid} in Mailpit")


def discover(owner, sid, state, member_url):
    data = urllib.parse.urlencode({"state": state, "url": member_url}).encode()
    req = urllib.request.Request(owner.base + f"/sharings/{sid}/discovery", data=data, method="POST",
                                 headers={"Content-Type": "application/x-www-form-urlencoded",
                                          "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())


def remove_all(owner):
    """Every drive of the owner: members revoked, root folder destroyed, trash emptied."""
    for d in owner.call("GET", "/sharings/drives")["data"]:
        a = d["attributes"]
        if not a.get("owner"):
            continue
        try:
            owner.call("DELETE", f"/sharings/{d['id']}/recipients")
        except urllib.error.HTTPError as e:
            log("revoke", d["id"], "HTTP", e.code)
        root = (a.get("rules") or [{}])[0].get("values", [None])[0]
        if root:
            for m, p in (("DELETE", f"/files/{root}"), ("DELETE", f"/files/trash/{root}")):
                try:
                    owner.call(m, p)
                except urllib.error.HTTPError:
                    pass
        log("removed", a.get("description"))
    try:
        owner.call("DELETE", "/files/trash")
    except urllib.error.HTTPError:
        pass


def setup(out):
    owner, member = Api(f"{out}/token-edge-owner.json"), Api(f"{out}/token-edge-api.json")
    remove_all(owner)
    made = {}
    # Root folder names unique per run: a drive edge was removed from is no longer listed (not
    # cleaned up), its folder stays on edge2's side.
    stamp = time.strftime("%Y%m%d-%H%M%S")
    for key, (desc, root_name) in DRIVES.items():
        r = owner.call("POST", "/sharings/drives", {"data": {"type": "io.cozy.sharings",
            "attributes": {"description": desc, "name": f"{root_name} {stamp}"},
            "relationships": {"recipients": {"data": [{"type": "io.cozy.contacts",
                                                       "email": "edge@example.invalid"}]}}}})
        sid = r["data"]["id"]
        made[key] = {"sharing_id": sid, "root_id": r["data"]["attributes"]["rules"][0]["values"][0],
                     "name": desc}
    for key, d in made.items():
        state = discovery_state("edge@example.invalid", d["sharing_id"])
        if state:
            discover(owner, d["sharing_id"], state, member.base)
        for _ in range(30):
            try:
                member.call("POST", f"/sharings/drives/{d['sharing_id']}/accept")
                break
            except urllib.error.HTTPError as e:
                log("accept", key, "HTTP", e.code, "(retrying)")
                time.sleep(1)
    want = {d["sharing_id"] for d in made.values()}
    t0 = time.time()
    while time.time() - t0 < 90:
        seen = {d["id"] for d in member.call("GET", "/sharings/drives")["data"]}
        if want <= seen:
            break
        time.sleep(1)
    else:
        raise RuntimeError("edge does not list every drive")
    json.dump(made, open(f"{out}/edge-drives.json", "w"), ensure_ascii=False, indent=1)
    log("drives ready:", ", ".join(f"{k}={v['name']}" for k, v in made.items()))


def main():
    if len(sys.argv) != 3 or sys.argv[1] not in ("setup", "cleanup"):
        sys.exit(__doc__)
    if sys.argv[1] == "setup":
        setup(sys.argv[2])
    else:
        remove_all(Api(f"{sys.argv[2]}/token-edge-owner.json"))


if __name__ == "__main__":
    main()
