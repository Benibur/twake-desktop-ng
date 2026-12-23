#!/usr/bin/env python3
"""Dataset "sharing" (lot 5): alice shares a folder and a shared drive with bob and claire.

Run by infra/datasets/sharing/load.sh (after the "small" dataset) on the host, stdlib only.
  1. alice creates "/Projet partagé" (3 files, one sub-folder) and shares it (synchronized
     sharing, POST /sharings/) with bob read-write and claire read-only;
  2. alice creates the shared drive "Drive Équipe" (POST /sharings/drives) with bob read-write
     and claire read-only, and puts 2 files and a folder in it; then a second drive
     "Drive Projets" with bob read-write only (moves between two drives of one owner);
  3. the invitations are accepted without a browser: the discovery link of each invitation is
     read from Mailpit (API on the compose network, through `docker exec`), posted to alice's
     discovery endpoint with the recipient's URL; then
       - folder sharing: the recipient logs in (hashed passphrase, CSRF) and posts the
         authorization form (/auth/authorize/sharing) — there is no API for this;
       - shared drive: POST /sharings/drives/:id/accept with the recipient's OAuth token;
  4. waits until bob and claire see the shared folder in "Partages reçus" and the drive in
     GET /sharings/drives.
Env: TOK_DIR (mode-700 dir with alice.json, bob.json, claire.json = `bin/stack token` outputs),
     PASSWORD_bob, PASSWORD_claire (instance passphrases), SUFFIX (domain suffix),
     MAILPIT_CONTAINER (default tdesk-stack-stack-1, which has curl and reaches "mailpit").
Prints a JSON summary (no secret).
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

TOK_DIR = os.environ["TOK_DIR"]
SUFFIX = os.environ.get("SUFFIX") or os.environ.get("TDESK_STACK_DOMAIN") or "cozy.tdesk.dev.sonadresse.com"
MAILPIT = os.environ.get("MAILPIT_CONTAINER", "tdesk-stack-stack-1")
FOLDER = "Projet partagé"
DRIVE = "Drive Équipe"
DRIVE2 = "Drive Projets"  # second drive, bob read-write only: moves between two drives


def log(*a):
    print("[sharing]", *a, file=sys.stderr, flush=True)


def tok(name):
    return json.load(open(os.path.join(TOK_DIR, name + ".json")))


def url(name):
    return f"https://{name}.{SUFFIX}"


def api(name, method, path, body=None, headers=None, raw=False):
    t = tok(name)
    h = {"Authorization": "Bearer " + t["access_token"], "Accept": "application/vnd.api+json"}
    h.update(headers or {})
    data = body if isinstance(body, (bytes, type(None))) else json.dumps(body).encode()
    if body is not None and not isinstance(body, bytes):
        h.setdefault("Content-Type", "application/vnd.api+json")
    req = urllib.request.Request(t["instance"] + path, data=data, method=method, headers=h)
    with urllib.request.urlopen(req, timeout=60) as r:
        out = r.read()
        return out if raw else (json.loads(out) if out else None)


def mkdir(name, parent, dirname):
    q = urllib.parse.urlencode({"Type": "directory", "Name": dirname})
    return api(name, "POST", f"/files/{parent}?{q}")["data"]["id"]


def put_file(name, parent, filename, text):
    data = text.encode()
    md5 = base64.b64encode(hashlib.md5(data).digest()).decode()
    q = urllib.parse.urlencode({"Type": "file", "Name": filename})
    return api(name, "POST", f"/files/{parent}?{q}", data,
               {"Content-MD5": md5, "Content-Type": "text/plain"})["data"]["id"]


def recipients(email):
    return {"data": [{"type": "io.cozy.contacts", "email": email}]}


def mailpit(path):
    out = subprocess.run(["docker", "exec", MAILPIT, "curl", "-fsS", "http://mailpit:8025" + path],
                         capture_output=True, text=True, check=True).stdout
    return json.loads(out)


def discovery_state(recipient, sid, timeout=60):
    """State of the invitation of `recipient` to sharing `sid`, read from Mailpit."""
    email = f"{recipient}@example.invalid"
    pat = re.compile(r"/sharings/" + re.escape(sid) + r"/discovery\?state=([A-Za-z0-9_\-]+)")
    t0 = time.time()
    while time.time() - t0 < timeout:
        res = mailpit("/api/v1/search?" + urllib.parse.urlencode({"query": f"to:{email}", "limit": 50}))
        for m in res.get("messages", []):
            msg = mailpit("/api/v1/message/" + m["ID"])
            body = (msg.get("Text") or "") + (msg.get("HTML") or "")
            body = body.replace("&amp;", "&")
            hit = pat.search(body)
            if hit:
                return hit.group(1)
        time.sleep(1)
    raise RuntimeError(f"no invitation mail for {email} / sharing {sid} in Mailpit")


def discover(sid, state, recipient):
    """POST alice's discovery endpoint with the recipient's URL (what the browser form does)."""
    data = urllib.parse.urlencode({"state": state, "url": url(recipient)}).encode()
    req = urllib.request.Request(url("alice") + f"/sharings/{sid}/discovery", data=data, method="POST",
                                 headers={"Content-Type": "application/x-www-form-urlencoded",
                                          "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())


class Session:
    """Logged-in browser-like session on an instance (cookies + CSRF)."""

    def __init__(self, name, passphrase):
        self.base = url(name)
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        page = self.opener.open(self.base + "/auth/login", timeout=60).read().decode()
        self.csrf = re.search(r'name="csrf_token"\s+value="([^"]+)"', page).group(1)
        salt = re.search(r'data-salt="([^"]+)"', page).group(1)
        iterations = int(re.search(r'data-iterations="([0-9]+)"', page).group(1))
        # Same derivation as the login page (assets/scripts/password-helpers.js).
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
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            if e.code in (302, 303):
                return e.code, b""
            raise RuntimeError(f"POST {path}: HTTP {e.code} {e.read()[:300]!r}")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def wait_for(what, fn, timeout=90):
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            v = fn()
            if v:
                return v
        except urllib.error.HTTPError:
            pass
        time.sleep(1)
    raise RuntimeError("timeout: " + what)


def main():
    summary = {}
    root = "io.cozy.files.root-dir"
    # 1. Folder shared with bob (rw) and claire (ro).
    fid = mkdir("alice", root, FOLDER)
    put_file("alice", fid, "Lisez-moi.txt", "Dossier partagé par Alice avec Bob (écriture) et Claire (lecture).\n")
    put_file("alice", fid, "Planning.txt", "Semaine 1 : cadrage\nSemaine 2 : maquettes\n")
    sub = mkdir("alice", fid, "Comptes rendus")
    put_file("alice", sub, "CR 2026-12-14.txt", "Présents : Alice, Bob, Claire\n")
    s1 = api("alice", "POST", "/sharings/", {"data": {"type": "io.cozy.sharings", "attributes": {
        "description": FOLDER,
        "rules": [{"title": FOLDER, "doctype": "io.cozy.files", "values": [fid],
                   "add": "sync", "update": "sync", "remove": "sync"}]},
        "relationships": {"recipients": recipients("bob@example.invalid"),
                          "read_only_recipients": recipients("claire@example.invalid")}}})
    sid1 = s1["data"]["id"]
    log("folder sharing created", sid1)
    # 2. Shared drive with bob (rw) and claire (ro).
    s2 = api("alice", "POST", "/sharings/drives", {"data": {"type": "io.cozy.sharings",
        "attributes": {"description": DRIVE, "name": DRIVE},
        "relationships": {"recipients": recipients("bob@example.invalid"),
                          "read_only_recipients": recipients("claire@example.invalid")}}})
    sid2 = s2["data"]["id"]
    drive_root = s2["data"]["attributes"]["rules"][0]["values"][0]
    put_file("alice", drive_root, "Charte.txt", "Charte de l'équipe\n")
    put_file("alice", drive_root, "Budget.txt", "Budget 2027 : 42 k€\n")
    ddir = mkdir("alice", drive_root, "Réunions")
    put_file("alice", ddir, "Ordre du jour.txt", "1. Lot 5\n2. Questions\n")
    log("shared drive created", sid2, "root", drive_root)
    summary.update(folder_sharing=sid1, folder_id=fid, drive_sharing=sid2, drive_root=drive_root)
    # 2b. Second shared drive, bob only (read-write): moves between two drives of one owner.
    s3 = api("alice", "POST", "/sharings/drives", {"data": {"type": "io.cozy.sharings",
        "attributes": {"description": DRIVE2, "name": DRIVE2},
        "relationships": {"recipients": recipients("bob@example.invalid")}}})
    sid3 = s3["data"]["id"]
    drive2_root = s3["data"]["attributes"]["rules"][0]["values"][0]
    put_file("alice", drive2_root, "Feuille de route.txt", "T1 : prototype\nT2 : bêta\n")
    log("second shared drive created", sid3, "root", drive2_root)
    summary.update(drive2_sharing=sid3, drive2_root=drive2_root)

    # 3. Invitations: Mailpit -> discovery -> acceptance.
    for r in ("bob", "claire"):
        invites = ((sid1, "folder"), (sid2, "drive")) + (((sid3, "drive"),) if r == "bob" else ())
        for sid, kind in invites:
            state = discovery_state(r, sid)
            d = discover(sid, state, r)
            log(r, kind, "discovery ok ->", d.get("redirect", "")[:80])
            if kind == "drive":
                wait_for(f"{r} accepts the drive", lambda: api(r, "POST", f"/sharings/drives/{sid}/accept") is not None
                         or True, timeout=30)
            else:
                sess = Session(r, os.environ["PASSWORD_" + r])
                st, _ = sess.post("/auth/authorize/sharing", {"csrf_token": sess.csrf, "sharing_id": sid, "state": state})
                log(r, "folder sharing authorized (HTTP", st, ")")

    # 4. Recipients see the folder and the drive.
    for r in ("bob", "claire"):
        def seen_folder():
            q = urllib.parse.quote("/Partages reçus/" + FOLDER)
            return api(r, "GET", "/files/metadata?Path=" + q)["data"]["id"]
        rid = wait_for(f"{r}: shared folder replicated", seen_folder, timeout=120)
        want = {sid2, sid3} if r == "bob" else {sid2}
        drives = wait_for(f"{r}: drives listed", lambda: [d["id"] for d in api(r, "GET", "/sharings/drives")["data"]
                                                          if d["id"] in want] if want <= {d["id"] for d in api(
                                                              r, "GET", "/sharings/drives")["data"]} else None)
        summary[r] = {"shared_folder_id": rid, "drives": drives}
        log(r, "sees", FOLDER, rid, "and drive", drives)
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    main()
