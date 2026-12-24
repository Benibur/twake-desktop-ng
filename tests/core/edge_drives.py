#!/usr/bin/env python3
"""Shared drives of the edge-case suite (tests/core/edge.py, scenarios EDGE-SD-*), on the host.

The instance "edge2" (`bin/stack reset edge`) owns fresh shared drives, shared read-write with
"edge" (the service's account) at each run: some scenarios revoke edge or turn it read-only, so
nothing is reused between runs.

  setup <outdir>    removes edge2's drives and folder sharings left by an earlier run, creates the
                    drives of DRIVES, then (P50) the nested drive N (a folder of drive E) and the
                    drive FD (a sub-folder of a folder shared with edge by a synchronized sharing,
                    accepted through edge's authorization form: passphrase from bin/stack's env
                    file), accepts the invitations as edge (Mailpit -> discovery -> accept) and
                    writes <outdir>/edge-drives.json {key: {sharing_id, root_id, name, ...}};
  cleanup <outdir>  removes every drive and folder sharing of edge2 (members revoked, root folder
                    destroyed).
Inputs: <outdir>/token-edge-owner.json (owner edge2, `bin/stack token edge2 io.cozy.files`) and
<outdir>/token-edge-api.json (edge, the helper's client). Stdlib only, no secret printed.
Env: MAILPIT_CONTAINER (default tdesk-stack-stack-1: has curl and reaches "mailpit");
     EDGE_INSTANCE (default edge: the member, the owner is <EDGE_INSTANCE>2, e.g. robust / robust2).
"""
import base64
import hashlib
import http.cookiejar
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
# The member instance (the service's account): "edge" for tests/core/edge.py, "winedge" for the
# Windows service (tests/windows/edge_win.py, owner winedge2).
# robustness stream: EDGE_INSTANCE=robust (owner robust2).
MEMBER = os.environ.get("EDGE_MEMBER") or os.environ.get("EDGE_INSTANCE", "edge")
MEMBER_EMAIL = f"{MEMBER}@example.invalid"
# key -> (description = drive name shown to members, name of the root folder on edge2's side)
DRIVES = {
    "A": ("Drive A", "Drive A"),
    "B": ("Drive B", "Drive B"),
    "R": ("Drive Retiré", "Drive Retiré"),   # edge is removed from it (EDGE-SD-04)
    "X": ("Drive Retiré 2", "Drive Retiré 2"),  # removed after offline changes (EDGE-SD-11)
    "L": ("Drive Lecture", "Drive Lecture"),  # turned read-only (EDGE-SD-08, EDGE-SD-09)
    "P1": ("Projet", "Projet un"),            # two drives with the same name (EDGE-SD-07)
    "P2": ("Projet", "Projet deux"),
    "E": ("Drive Englobant", "Drive Englobant"),  # encloses the nested drive N; edge leaves it (EDGE-SD-12)
}
# Nested drives (P50, EDGE-SD-12/13), made after DRIVES. key -> (description, folder name, files)
#   N : folder of drive E made a drive of its own;
#   FD: sub-folder of a folder edge2 shares with edge (synchronized sharing "FS"), made a drive.
NESTED_FILES = {"budget.txt": "budget 2027", "2026/bilan.txt": "bilan 2026"}
FOLDER_SHARING = ("Dossier partagé", {"lisez-moi.txt": "dossier partagé par edge2"})
# FR: a folder shared with edge, from which edge is removed with pending changes (EDGE-SD-14).
FOLDER_REVOKED = ("Dossier retiré", {"a.txt": "version du propriétaire", "b.txt": "b"})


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

    def mkdir(self, parent_id, name):
        q = urllib.parse.urlencode({"Type": "directory", "Name": name})
        return self.call("POST", f"/files/{parent_id}?{q}", None)["data"]["id"]

    def create(self, parent_id, name, text):
        data = text.encode()
        md5 = base64.b64encode(hashlib.md5(data).digest()).decode()
        q = urllib.parse.urlencode({"Type": "file", "Name": name})
        req = urllib.request.Request(self.base + f"/files/{parent_id}?{q}", data=data, method="POST",
                                     headers={"Authorization": "Bearer " + self.token,
                                              "Accept": "application/vnd.api+json",
                                              "Content-MD5": md5, "Content-Type": "text/plain"})
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read())["data"]["id"]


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
    """Every drive and folder sharing of the owner: members revoked, root folder destroyed, trash
    emptied."""
    try:
        for s in owner.call("GET", "/sharings/doctype/io.cozy.files")["data"]:
            a = s["attributes"]
            if a.get("owner") and not a.get("drive") and a.get("active"):
                try:
                    owner.call("DELETE", f"/sharings/{s['id']}/recipients")
                except urllib.error.HTTPError as e:
                    log("revoke folder sharing", s["id"], "HTTP", e.code)
                root = (a.get("rules") or [{}])[0].get("values", [None])[0]
                for m, p in (("DELETE", f"/files/{root}"), ("DELETE", f"/files/trash/{root}")):
                    try:
                        owner.call(m, p)
                    except urllib.error.HTTPError:
                        pass
                log("removed folder sharing", a.get("description"))
    except urllib.error.HTTPError as e:
        log("folder sharings not listed: HTTP", e.code)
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


def put_tree(api, parent, files):
    """Files {"a/b.txt": text} under folder `parent` (sub-folders made as needed)."""
    dirs = {"": parent}
    for path, text in files.items():
        *parts, name = path.split("/")
        cur = ""
        for p in parts:
            nxt = f"{cur}/{p}"
            if nxt not in dirs:
                dirs[nxt] = api.mkdir(dirs[cur], p)
            cur = nxt
        api.create(dirs[cur], name, text)


def make_drive(owner, desc, folder_id):
    """An existing folder of the owner made a shared drive with edge (read-write)."""
    r = owner.call("POST", "/sharings/drives", {"data": {"type": "io.cozy.sharings",
        "attributes": {"description": desc, "folder_id": folder_id},
        "relationships": {"recipients": {"data": [{"type": "io.cozy.contacts",
                                                   "email": MEMBER_EMAIL}]}}}})
    return {"sharing_id": r["data"]["id"], "root_id": folder_id, "name": desc}


def edge_password():
    """Passphrase of the instance edge (bin/stack's env file, in $HOME; never printed)."""
    with open(os.path.expanduser("~/.config/tdesk/stack.env")) as f:
        for line in f:
            if line.startswith(f"PASSWORD_{MEMBER}="):
                return line.split("=", 1)[1].strip()
    raise RuntimeError(f"PASSWORD_{MEMBER} missing (bin/stack reset {MEMBER})")


class Session:
    """Logged-in browser-like session on an instance (cookies + CSRF), as in
    infra/datasets/sharing/setup.py: a folder sharing is accepted through the authorization form."""

    def __init__(self, base, passphrase):
        self.base = base
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        page = self.opener.open(self.base + "/auth/login", timeout=60).read().decode()
        self.csrf = re.search(r'name="csrf_token"\s+value="([^"]+)"', page).group(1)
        salt = re.search(r'data-salt="([^"]+)"', page).group(1)
        iterations = int(re.search(r'data-iterations="([0-9]+)"', page).group(1))
        key = hashlib.pbkdf2_hmac("sha256", passphrase.encode(), salt.encode(), iterations, 32)
        hashed = base64.b64encode(hashlib.pbkdf2_hmac("sha256", key, passphrase.encode(), 1, 32)).decode()
        self.post("/auth/login", {"passphrase": hashed, "csrf_token": self.csrf,
                                  "long-run-session": "1", "redirect": ""})

    def post(self, path, fields):
        data = urllib.parse.urlencode(fields).encode()
        req = urllib.request.Request(self.base + path, data=data, method="POST",
                                     headers={"Content-Type": "application/x-www-form-urlencoded",
                                              "Accept": "application/json"})
        try:
            with self.opener.open(req, timeout=60) as r:
                return r.status
        except urllib.error.HTTPError as e:
            if e.code in (302, 303):
                return e.code
            raise RuntimeError(f"POST {path}: HTTP {e.code}")


def accept_folder_sharing(owner, member, fs, inside="/Sous-drive"):
    """Invitation mail -> discovery (if any) -> authorization form as edge; waits for the replica."""
    sid = fs["sharing_id"]
    pat = re.compile(r"/sharings/" + re.escape(sid) + r"/discovery\?state=([A-Za-z0-9_\-]+)"
                     r"|authorize/sharing\?sharing_id=" + re.escape(sid) + r"&state=([A-Za-z0-9_\-]+)")
    state, discovery = None, False
    t0 = time.time()
    while state is None and time.time() - t0 < 90:
        res = mailpit("/api/v1/search?" + urllib.parse.urlencode({"query": "to:" + MEMBER_EMAIL, "limit": 30}))
        for m in res.get("messages", []):
            msg = mailpit("/api/v1/message/" + m["ID"])
            hit = pat.search(((msg.get("Text") or "") + (msg.get("HTML") or "")).replace("&amp;", "&"))
            if hit:
                state, discovery = hit.group(1) or hit.group(2), hit.group(1) is not None
                break
        else:
            time.sleep(1)
    if state is None:
        raise RuntimeError("no invitation mail for the folder sharing")
    if discovery:
        discover(owner, sid, state, member.base)
    sess = Session(member.base, edge_password())
    st = sess.post("/auth/authorize/sharing", {"csrf_token": sess.csrf, "sharing_id": sid, "state": state})
    log("folder sharing authorized as edge (HTTP", st, ")")
    q = urllib.parse.quote("/Partages reçus/" + fs["name"] + inside)
    t0 = time.time()
    while time.time() - t0 < 120:
        try:
            fs["replica_id"] = member.call("GET", "/files/metadata?Path=" + q)["data"]["id"]
            return
        except urllib.error.HTTPError:
            time.sleep(1)
    raise RuntimeError("the shared folder did not reach edge")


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
                                                       "email": MEMBER_EMAIL}]}}}})
        sid = r["data"]["id"]
        made[key] = {"sharing_id": sid, "root_id": r["data"]["attributes"]["rules"][0]["values"][0],
                     "name": desc}
    # N: a folder of drive E, with files, made a drive of its own (P50).
    nroot = owner.mkdir(made["E"]["root_id"], f"Compta {stamp}")
    put_tree(owner, nroot, NESTED_FILES)
    made["N"] = dict(make_drive(owner, "Drive Compta", nroot), parent="E", folder=f"Compta {stamp}")
    folder_sharing = None
    try:
        # FS: a folder shared with edge (synchronized sharing), FD: its sub-folder made a drive.
        fname, ffiles = FOLDER_SHARING
        froot = owner.mkdir("io.cozy.files.root-dir", f"{fname} {stamp}")
        put_tree(owner, froot, ffiles)
        sub = owner.mkdir(froot, "Sous-drive")
        put_tree(owner, sub, {"note.txt": "note du sous-drive"})
        r = owner.call("POST", "/sharings/", {"data": {"type": "io.cozy.sharings", "attributes": {
            "description": f"{fname} {stamp}",
            "rules": [{"title": f"{fname} {stamp}", "doctype": "io.cozy.files", "values": [froot],
                       "add": "sync", "update": "sync", "remove": "sync"}]},
            "relationships": {"recipients": {"data": [{"type": "io.cozy.contacts",
                                                       "email": MEMBER_EMAIL}]}}}})
        folder_sharing = {"sharing_id": r["data"]["id"], "root_id": froot, "name": f"{fname} {stamp}"}
        made["FD"] = dict(make_drive(owner, "Drive Interne", sub), folder="Sous-drive",
                          folder_sharing=folder_sharing)
    except (urllib.error.HTTPError, RuntimeError) as e:
        log("drive inside a shared folder not made (EDGE-SD-13 skipped):", e)
        made.pop("FD", None)
    if folder_sharing:
        accept_folder_sharing(owner, member, folder_sharing)
    for key, d in made.items():
        state = discovery_state(MEMBER_EMAIL, d["sharing_id"])
        if state:
            discover(owner, d["sharing_id"], state, member.base)
        for _ in range(30):
            try:
                member.call("POST", f"/sharings/drives/{d['sharing_id']}/accept")
                break
            except urllib.error.HTTPError as e:
                log("accept", key, "HTTP", e.code, "(retrying)")
                time.sleep(1)
    try:
        fname, ffiles = FOLDER_REVOKED
        froot = owner.mkdir("io.cozy.files.root-dir", f"{fname} {stamp}")
        put_tree(owner, froot, ffiles)
        r = owner.call("POST", "/sharings/", {"data": {"type": "io.cozy.sharings", "attributes": {
            "description": f"{fname} {stamp}",
            "rules": [{"title": f"{fname} {stamp}", "doctype": "io.cozy.files", "values": [froot],
                       "add": "sync", "update": "sync", "remove": "sync"}]},
            "relationships": {"recipients": {"data": [{"type": "io.cozy.contacts",
                                                       "email": MEMBER_EMAIL}]}}}})
        fr = {"sharing_id": r["data"]["id"], "root_id": froot, "name": f"{fname} {stamp}"}
        accept_folder_sharing(owner, member, fr, inside="/a.txt")
        fr["replica_root"] = member.call("GET", "/files/metadata?Path=" + urllib.parse.quote(
            "/Partages reçus/" + fr["name"]))["data"]["id"]
    except (urllib.error.HTTPError, RuntimeError) as e:
        log("folder sharing to revoke not made (EDGE-SD-14 skipped):", e)
        fr = None
    want = {d["sharing_id"] for d in made.values()}
    t0 = time.time()
    while time.time() - t0 < 90:
        seen = {d["id"] for d in member.call("GET", "/sharings/drives")["data"]}
        if want <= seen:
            break
        time.sleep(1)
    else:
        raise RuntimeError("edge does not list every drive")
    if fr:
        made["FR"] = fr  # a folder sharing, not a drive: after the drives' checks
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
