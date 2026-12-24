#!/usr/bin/env python3
"""Lot 4 scenarios for the Windows Cloud Files adapter (twake-vfs), driven from the server.

Runs PowerShell in the Windows VM over SSH (tests/windows/winps), acts on the sync root like a
user would (files, renames, attrib +P/-P +U, editors' "atomic saves"), and checks every result
against the server API (an independent client: JSON:API listing, like tests/core/walk_server.py).
Network cut: tests/windows/net.sh (iptables in the VM container). Screenshots: tests/windows/shot.sh.

Reservation: the VM must not be held by another stream (`bin/stream vm reserve windows <stream>`).
Prerequisites: `bin/stack reset win`, `bin/stack token win > ~/.config/tdesk/win-token.json`,
`tests/windows/deploy.sh`, provider started (scheduled task TwakeVfs).
Usage: python3 -I tests/windows/run_tests.py [--token FILE] [--shots DIR] [--only a,b] [--keep]
Results: tests/windows/results.json (and stdout). Stdlib only.
"""
import argparse
import base64
import hashlib
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
ROOT = r"C:\Users\tdesk\Twake Drive"
EXE = r"$env:LOCALAPPDATA\TwakeDesktop\bin\twake-vfs.exe"
TRASH = "io.cozy.files.trash-dir"
WINDOWS_INVALID = set('<>:"|?*')

results = []
args = None


# ------------------------------------------------------------------ plumbing

def ps(script, check=True, timeout=180):
    """Runs a PowerShell script in the VM, returns stdout (UTF-8)."""
    full = '$ErrorActionPreference = "Stop"\n' + script
    p = subprocess.run([os.path.join(HERE, "winps")], input=full.encode(), capture_output=True,
                       timeout=timeout)
    out = p.stdout.decode("utf-8", "replace")
    if check and p.returncode != 0:
        raise RuntimeError(f"PowerShell failed ({p.returncode}): {out[-1500:]}\n"
                           f"{p.stderr.decode('utf-8', 'replace')[-1500:]}\nscript: {script[:300]}")
    return out


def psq(s):
    """PowerShell single-quoted literal."""
    return "'" + s.replace("'", "''") + "'"


def win(rel):
    return ROOT + ("\\" + rel.replace("/", "\\") if rel else "")


def vm_now():
    return float(ps("[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() / 1000").strip().replace(",", "."))


def status():
    return json.loads(ps(f'& "{EXE}" status'))


def wait_sync(after, timeout=60, conflicts_ok=False, state="up_to_date"):
    """Waits for a completed engine cycle that started after `after` (VM clock) and left nothing to do."""
    t0 = time.time()
    while time.time() - t0 < timeout:
        st = status()
        ok = st.get("started_at", st["at"]) > after and st["state"] == state
        if state == "up_to_date":
            ok = ok and st["pending_ops"] == 0 and (conflicts_ok or st.get("dirty_items", 0) == 0)
        if ok:
            return time.time() - t0, st
        time.sleep(0.5)
    raise AssertionError(f"not {state} after {timeout}s: {status()}")


def net(state):
    subprocess.run([os.path.join(HERE, "net.sh"), state], check=True, capture_output=True)


def shot(name, open_dir="", select=""):
    if not args.shots:
        return None
    out = os.path.join(args.shots, name)
    try:
        subprocess.run([os.path.join(HERE, "shot.sh"), out, open_dir, select], check=True,
                       capture_output=True, timeout=120)
        return os.path.relpath(out, REPO)
    except Exception as e:  # screenshots never fail a scenario
        return f"screenshot failed: {e}"


class Api:
    """Server side, acting as another client."""

    def __init__(self, token_file):
        tok = json.load(open(token_file))
        self.base, self.token = tok["instance"].rstrip("/"), tok["access_token"]

    def call(self, method, path, body=None, headers=None):
        h = {"Authorization": "Bearer " + self.token, "Accept": "application/vnd.api+json"}
        h.update(headers or {})
        req = urllib.request.Request(self.base + path, data=body, method=method, headers=h)
        with urllib.request.urlopen(req, timeout=30) as r:
            data = r.read()
            return json.loads(data) if data and "json" in r.headers.get("Content-Type", "") else data

    def meta(self, path):
        d = self.call("GET", "/files/metadata?Path=" + urllib.parse.quote(path))["data"]
        a = d["attributes"]
        return {"id": d["id"], "rev": d["meta"]["rev"], "md5": a.get("md5sum"), "size": int(a.get("size") or 0),
                "trashed": bool(a.get("trashed"))}

    def info(self, fid):
        d = self.call("GET", "/files/" + fid)["data"]
        a = d["attributes"]
        return {"id": d["id"], "rev": d["meta"]["rev"], "name": a.get("name"), "dir_id": a.get("dir_id"),
                "md5": a.get("md5sum"), "size": int(a.get("size") or 0),
                "trashed": bool(a.get("trashed")) or (a.get("path") or "").startswith("/.cozy_trash")}

    def exists(self, path):
        try:
            self.meta(path)
            return True
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return False
            raise

    def mkdir(self, dir_id, name):
        return self.call("POST", f"/files/{dir_id}?Type=directory&Name=" + urllib.parse.quote(name))["data"]["id"]

    def create(self, dir_id, name, data):
        md5 = base64.b64encode(hashlib.md5(data).digest()).decode()
        return self.call("POST", f"/files/{dir_id}?Type=file&Name=" + urllib.parse.quote(name), data,
                         {"Content-MD5": md5, "Content-Type": "application/octet-stream"})["data"]["id"]

    def put(self, fid, data):
        rev = self.info(fid)["rev"]
        md5 = base64.b64encode(hashlib.md5(data).digest()).decode()
        return self.call("PUT", f"/files/{fid}", data, {"Content-MD5": md5, "If-Match": rev,
                                                         "Content-Type": "application/octet-stream"})

    def patch(self, fid, **attrs):
        body = json.dumps({"data": {"type": "io.cozy.files", "id": fid, "attributes": attrs}}).encode()
        return self.call("PATCH", f"/files/{fid}", body, {"Content-Type": "application/vnd.api+json"})

    def trash(self, fid):
        return self.call("DELETE", f"/files/{fid}")

    def purge(self, fid):
        try:
            self.call("DELETE", f"/files/trash/{fid}")
        except urllib.error.HTTPError:
            pass

    def walk(self, start_path="/"):
        """{rel path: {type, id, size, md5}} below `start_path` (trash excluded)."""
        start = self.meta(start_path)["id"] if start_path != "/" else "io.cozy.files.root-dir"
        entries, stack = {}, [(start, "")]
        while stack:
            dir_id, dir_path = stack.pop()
            url = "/files/" + urllib.parse.quote(dir_id) + "?page%5Blimit%5D=1000"
            while url:
                d = self.call("GET", url)
                for item in d.get("included", []):
                    a = item["attributes"]
                    if item["id"] == TRASH or a.get("trashed"):
                        continue
                    p = (dir_path + "/" + a["name"]).lstrip("/")
                    entries[p] = {"type": a["type"], "id": item["id"], "size": int(a.get("size") or 0),
                                  "md5": a.get("md5sum")}
                    if a["type"] == "directory":
                        stack.append((item["id"], dir_path + "/" + a["name"]))
                url = (d.get("links") or {}).get("next")
        return entries


def local_tree(rel=""):
    """{rel path: {type, size}} of the sync root (below `rel`), long paths included, no hydration."""
    out = ps(r"""
$base = "\\?\" + %s
$res = New-Object System.Collections.ArrayList
function walk($d, $rel) {
  foreach ($e in [IO.Directory]::EnumerateFileSystemEntries($d)) {
    $n = [IO.Path]::GetFileName($e); $r = if ($rel) { "$rel/$n" } else { $n }
    if ([IO.File]::GetAttributes($e) -band [IO.FileAttributes]::Directory) {
      [void]$res.Add(@{p=$r; t="directory"; s=0}); walk $e $r
    } else { [void]$res.Add(@{p=$r; t="file"; s=(New-Object IO.FileInfo $e).Length}) }
  }
}
walk $base ""
ConvertTo-Json -Compress -Depth 3 @($res)
""" % psq(win(rel)))
    items = json.loads(out) if out.strip() else []
    return {i["p"]: {"type": i["t"], "size": i["s"]} for i in items}


def local_md5(rel):
    """md5 (server format) of a local file: reading it hydrates it if needed (long paths too)."""
    out = ps("$f = [IO.File]::OpenRead('\\\\?\\' + %s)\n"
             "try { [Convert]::ToBase64String([Security.Cryptography.MD5]::Create().ComputeHash($f)) }"
             " finally { $f.Dispose() }" % psq(win(rel)))
    return out.strip()


def state(rel):
    return json.loads(ps(f'& "{EXE}" state {psq(win(rel))} | Select-Object -First 1'))


def windows_ok(path):
    return not any(c in WINDOWS_INVALID for c in path)


def compare(server, local):
    """Differences between a server walk and a local listing (names invalid on Windows excluded)."""
    diffs = []
    expected = {p: e for p, e in server.items() if windows_ok(p)}
    for p, e in expected.items():
        l = local.get(p)
        if l is None:
            diffs.append(f"missing locally: {p}")
        elif l["type"] != e["type"] or (e["type"] == "file" and l["size"] != e["size"]):
            diffs.append(f"differs: {p} server={e['type']}/{e['size']} local={l['type']}/{l['size']}")
    for p in local:
        if p not in expected:
            diffs.append(f"only local: {p}")
    return diffs


def until(cond, timeout=20, step=0.5):
    t0 = time.time()
    while time.time() - t0 < timeout:
        v = cond()
        if v:
            return time.time() - t0
        time.sleep(step)
    raise AssertionError("condition not met in time")


def scenario(name):
    def deco(fn):
        def run():
            if args.only and name not in args.only:
                return
            t0 = time.time()
            rec = {"scenario": name, "ok": False}
            try:
                rec.update(fn() or {})
                rec["ok"] = True
            except Exception as e:  # noqa: BLE001 - report and continue
                rec["error"] = f"{type(e).__name__}: {e}"
            rec["seconds"] = round(time.time() - t0, 2)
            results.append(rec)
            print(json.dumps(rec, ensure_ascii=False), flush=True)
        run.__name__ = name
        return run
    return deco


# ------------------------------------------------------------------ scenarios

api: Api = None
T = ""          # test directory (relative)
T_ID = ""
ids = {}


@scenario("initial_tree")
def s_initial():
    st = status()
    server = api.walk()
    local = local_tree()
    diffs = compare(server, local)
    dump = json.loads(ps(f'& "{EXE}" dump'))
    db_diffs = sorted(set("/" + p for p in server) ^ set(dump["entries"]))
    invalid = [p for p in server if not windows_ok(p)]
    long_paths = [p for p in local if len(win(p)) > 260]
    assert not diffs, diffs
    assert not db_diffs, db_diffs
    return {"server_entries": len(server), "local_entries": len(local), "online_only_invalid_names": invalid,
            "longest_local_path_chars": max(len(win(p)) for p in local), "paths_over_260": len(long_paths),
            "status": st["state"], "screenshot": shot("01-racine.png", ROOT)}


@scenario("hydration_on_open")
def s_hydration():
    server = api.walk()
    out = {}
    for rel in ["Projets/Lancement 2027/Présentation comité.pptx", "Documents/Rapport annuel 2025.pdf",
                "Photos/2026/Vacances-2026-0002.png", "Cas limites/Accentué éàüß — 日本語.txt"]:
        if state(rel)["hydrated"]:
            # Start from "online only" (left hydrated by a previous run): free up space first.
            ps(f"attrib -P +U {psq(win(rel))}")
            until(lambda: not state(rel)["hydrated"])
        before = state(rel)
        t0 = time.time()
        md5 = local_md5(rel)
        dt = time.time() - t0
        after = state(rel)
        assert md5 == server[rel]["md5"], (rel, md5, server[rel]["md5"])
        assert after["hydrated"] and after["in_sync"], after
        out[rel] = {"was_hydrated": before["hydrated"], "md5_ok": True, "read_s_incl_ssh": round(dt, 2)}
    long = [p for p in server if p.endswith("Fichier au bout d'un très long chemin.txt")][0]
    assert local_md5(long) == server[long]["md5"]
    out["long_path_read_ok"] = len(win(long))
    out["screenshot"] = shot("02-hydratation.png", win("Projets/Lancement 2027"), "Présentation comité.pptx")
    return out


@scenario("pin_and_free_up_space")
def s_pin():
    pin_rel, free_rel = "Projets/Lancement 2027/Rétroplanning.xlsx", "Projets/Lancement 2027/Présentation comité.pptx"
    if state(pin_rel)["hydrated"]:  # pinned by a previous run
        ps(f"attrib -P +U {psq(win(pin_rel))}")
        until(lambda: not state(pin_rel)["hydrated"])
    ps(f"attrib +P {psq(win(pin_rel))}")          # what "Always keep on this device" sets
    t_pin = until(lambda: state(pin_rel)["hydrated"])
    st = state(pin_rel)
    assert st["pinned"] and st["in_sync"], st
    assert state(free_rel)["hydrated"]
    ps(f"attrib -P +U {psq(win(free_rel))}")      # what "Free up space" sets
    t_free = until(lambda: not state(free_rel)["hydrated"])
    st2 = state(free_rel)
    assert st2["on_disk"] == 0 and st2["in_sync"], st2
    return {"pinned_hydrated_after_s": round(t_pin, 2), "freed_after_s": round(t_free, 2),
            "pinned_state": st, "freed_state": st2,
            "screenshot": shot("03-epingle-libere.png", win("Projets/Lancement 2027"), "Rétroplanning.xlsx")}


@scenario("local_changes")
def s_local():
    global T, T_ID
    T = f"Test Windows {time.strftime('%Y%m%d-%H%M%S')}"
    out = {}
    # a. creations (nested directories, files)
    t = vm_now()
    ps(f"""
$t = {psq(win(T))}
New-Item -ItemType Directory -Force "$t\\sub1\\sub2" | Out-Null
[IO.File]::WriteAllText("$t\\a.txt", "alpha`n")
[IO.File]::WriteAllText("$t\\sub1\\b.txt", "bravo`n")
[IO.File]::WriteAllText("$t\\sub1\\sub2\\c.txt", "charlie`n")
[IO.File]::WriteAllText("$t\\doc.docx", "version 1")
""")
    out["create_sync_s"] = round(wait_sync(t)[0], 2)
    T_ID = api.meta("/" + T)["id"]
    for f in ["a.txt", "sub1/b.txt", "sub1/sub2/c.txt", "doc.docx"]:
        ids[f] = api.meta(f"/{T}/{f}")
        assert ids[f]["md5"] == local_md5(f"{T}/{f}"), f
    st = state(f"{T}/a.txt")
    assert st["placeholder"] and st["in_sync"], st
    # b. modification in place (append)
    t = vm_now()
    ps(f"Add-Content -LiteralPath {psq(win(T + '/a.txt'))} -Value 'more'")
    out["modify_sync_s"] = round(wait_sync(t)[0], 2)
    m = api.meta(f"/{T}/a.txt")
    assert m["id"] == ids["a.txt"]["id"] and m["rev"] != ids["a.txt"]["rev"], m
    assert m["md5"] == local_md5(f"{T}/a.txt")
    # c. renames and moves (files and directories)
    t = vm_now()
    ps(f"""
$t = {psq(win(T))}
Rename-Item "$t\\a.txt" "a-renamed.txt"
Move-Item "$t\\sub1\\b.txt" "$t\\b.txt"
Rename-Item "$t\\sub1" "sub1-renamed"
New-Item -ItemType Directory "$t\\sub3" | Out-Null
Move-Item "$t\\sub1-renamed" "$t\\sub3\\"
""")
    out["rename_move_sync_s"] = round(wait_sync(t)[0], 2)
    assert api.meta(f"/{T}/a-renamed.txt")["id"] == ids["a.txt"]["id"]
    assert api.meta(f"/{T}/b.txt")["id"] == ids["sub1/b.txt"]["id"]
    assert api.meta(f"/{T}/sub3/sub1-renamed/sub2/c.txt")["id"] == ids["sub1/sub2/c.txt"]["id"]
    # d. atomic save: temp file renamed over the target
    t = vm_now()
    before = api.meta(f"/{T}/a-renamed.txt")
    ps(f"""
$t = {psq(win(T))}
[IO.File]::WriteAllText("$t\\a-renamed.txt.~sav1.tmp", "atomic v3`n")
Move-Item -Force "$t\\a-renamed.txt.~sav1.tmp" "$t\\a-renamed.txt"
""")
    out["atomic_save_sync_s"] = round(wait_sync(t)[0], 2)
    after = api.meta(f"/{T}/a-renamed.txt")
    assert after["id"] == before["id"] and after["rev"] != before["rev"], (before, after)
    assert after["md5"] == base64.b64encode(hashlib.md5(b"atomic v3\n").digest()).decode()
    # e. Word-like save: original renamed away, temp renamed into place, old one deleted
    t = vm_now()
    before = api.meta(f"/{T}/doc.docx")
    ps(f"""
$t = {psq(win(T))}
[IO.File]::WriteAllText("$t\\~WRD0000.tmp", "version 2 (word)")
Rename-Item "$t\\doc.docx" "~WRL0001.tmp"
Rename-Item "$t\\~WRD0000.tmp" "doc.docx"
Remove-Item "$t\\~WRL0001.tmp"
""")
    out["word_save_sync_s"] = round(wait_sync(t)[0], 2)
    after = api.meta(f"/{T}/doc.docx")
    assert after["id"] == before["id"] and after["rev"] != before["rev"], (before, after)
    assert after["md5"] == base64.b64encode(hashlib.md5(b"version 2 (word)").digest()).decode()
    # f. deletions: a file, a non-empty directory (one trash operation for the directory)
    t = vm_now()
    ps(f"""
$t = {psq(win(T))}
Remove-Item "$t\\b.txt"
Remove-Item -Recurse "$t\\sub3"
""")
    out["delete_sync_s"] = round(wait_sync(t, timeout=60)[0], 2)
    assert api.info(ids["sub1/b.txt"]["id"])["trashed"]
    assert not api.exists(f"/{T}/sub3")
    diffs = compare(api.walk("/" + T), local_tree(T))
    assert not diffs, diffs
    out["final_tree_equal"] = True
    return out


@scenario("remote_changes")
def s_remote():
    out = {}
    rid = api.create(T_ID, "remote.txt", b"from the server\n")
    out["create_visible_s"] = round(until(lambda: "remote.txt" in local_tree(T)), 2)
    st = state(f"{T}/remote.txt")
    assert st["placeholder"] and not st["hydrated"], st
    # content change of a hydrated file: placeholder updated, next read fetches the new content
    rel = f"{T}/a-renamed.txt"
    local_md5(rel)
    api.put(ids["a.txt"]["id"], b"changed on the server\n")
    want = base64.b64encode(hashlib.md5(b"changed on the server\n").digest()).decode()
    out["update_visible_s"] = round(until(lambda: local_tree(T).get("a-renamed.txt", {}).get("size") == 22), 2)
    assert local_md5(rel) == want
    # rename + move into a new directory, then trash
    did = api.mkdir(T_ID, "dossier serveur")
    api.patch(rid, name="remote-renamed.txt", dir_id=did)
    out["move_visible_s"] = round(until(lambda: "dossier serveur/remote-renamed.txt" in local_tree(T)), 2)
    api.trash(rid)
    out["trash_visible_s"] = round(until(lambda: "dossier serveur/remote-renamed.txt" not in local_tree(T)), 2)
    ids["remote"] = rid
    diffs = compare(api.walk("/" + T), local_tree(T))
    assert not diffs, diffs
    out["final_tree_equal"] = True
    return out


@scenario("offline_and_replay")
def s_offline():
    out = {}
    unread = "Administratif/Attestation employeur.docx"
    assert not state(unread)["hydrated"]
    net("down")
    try:
        t0 = time.time()
        r = ps(f"""
try {{ [IO.File]::ReadAllBytes({psq(win(unread))}) | Out-Null; "READ_OK" }}
catch {{ "READ_FAILED: " + $_.Exception.InnerException.Message }}
""")
        out["first_read_offline"] = {"result": r.strip(), "seconds": round(time.time() - t0, 2)}
        assert "READ_FAILED" in r, r
        t0 = time.time()
        r = ps(f"try {{ [IO.File]::ReadAllBytes({psq(win(unread))}) | Out-Null; 'READ_OK' }} catch {{ 'READ_FAILED' }}")
        out["second_read_offline_s"] = round(time.time() - t0, 2)
        r2 = ps(f"[IO.File]::ReadAllBytes({psq(win('Projets/Lancement 2027/Rétroplanning.xlsx'))}).Length")
        out["pinned_read_offline_bytes"] = int(r2.strip())
        out["browse_offline_entries"] = len(local_tree())
        t = vm_now()
        ps(f"""
$t = {psq(win(T))}
[IO.File]::WriteAllText("$t\\offline.txt", "written offline`n")
Add-Content "$t\\a-renamed.txt" "offline edit"
Rename-Item "$t\\doc.docx" "doc-offline.docx"
New-Item -ItemType Directory "$t\\dossier hors ligne" | Out-Null
[IO.File]::WriteAllText("$t\\dossier hors ligne\\x.txt", "x`n")
""")
        wait_sync(t, timeout=60, state="offline")
        # 5 ops: create offline.txt, upload a-renamed.txt, rename doc.docx, mkdir, create x.txt.
        # Offline cycles are slow (each one waits for the connect timeout), hence the long wait.
        out["queued_after_s"] = round(until(lambda: status()["pending_ops"] >= 5, timeout=60, step=2), 2)
        st = status()
        out["offline_status"] = {k: st[k] for k in ("state", "pending_ops", "dirty_items")}
        out["screenshot_offline"] = shot("04-hors-ligne-en-attente.png", win(T))
    finally:
        net("up")
    t = vm_now()
    out["replay_s"] = round(wait_sync(t, timeout=90)[0], 2)
    diffs = compare(api.walk("/" + T), local_tree(T))
    assert not diffs, diffs
    assert api.meta(f"/{T}/doc-offline.docx")["id"] == ids["doc.docx"]["id"]
    out["final_tree_equal"] = True
    out["screenshot_after"] = shot("05-retour-en-ligne.png", win(T))
    return out


@scenario("conflict")
def s_conflict():
    rel = f"{T}/conflit.txt"
    t = vm_now()
    ps(f"[IO.File]::WriteAllText({psq(win(rel))}, 'base`n')")
    wait_sync(t)
    fid = api.meta("/" + rel)["id"]
    net("down")
    try:
        t = vm_now()
        ps(f"Add-Content -LiteralPath {psq(win(rel))} -Value 'local edit'")
        wait_sync(t, timeout=60, state="offline")
        api.put(fid, b"server edit\n")
    finally:
        net("up")
    t = vm_now()
    wait_sync(t, timeout=90, conflicts_ok=True)
    time.sleep(2)
    ops = [json.loads(line) for line in ps(f'& "{EXE}" ops --all').splitlines() if line.strip()]
    parked = [o for o in ops if o["state"] == "conflict"]
    local = ps(f"Get-Content -Raw -LiteralPath {psq(win(rel))}")
    server = api.call("GET", f"/files/download/{fid}").decode()
    assert parked, ops
    assert "local edit" in local and server == "server edit\n", (local, server)
    st = status()
    return {"parked_ops": len(parked), "local_kept": True, "server_kept": True,
            "status": {k: st.get(k) for k in ("state", "pending_ops", "dirty_items", "parked_ops")},
            "screenshot": shot("06-conflit.png", win(T), "conflit.txt")}


@scenario("recycle_bin")
def s_recycle():
    """Delete to the Recycle Bin (what Explorer's Delete does) = Twake trash.

    Observed on Windows 11 26300: the shell does not keep a copy of a deleted placeholder in the
    local Recycle Bin (it is gone from the sync root); the Twake trash is the way back
    (RecycleBinUri of the sync root points to it)."""
    rel = f"{T}/corbeille.txt"
    t = vm_now()
    ps(f"[IO.File]::WriteAllText({psq(win(rel))}, 'to the recycle bin`n')")
    wait_sync(t, conflicts_ok=True)
    fid = api.meta("/" + rel)["id"]
    t = vm_now()
    ps("Add-Type -AssemblyName Microsoft.VisualBasic\n"
       f"[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile({psq(win(rel))}, 'OnlyErrorDialogs', 'SendToRecycleBin')")
    out = {"trashed_after_s": round(until(lambda: api.info(fid)["trashed"], timeout=30), 2)}
    wait_sync(t, conflicts_ok=True)
    out["local_gone"] = "corbeille.txt" not in local_tree(T)
    assert out["local_gone"]
    out["recycle_bin_items"] = int(ps("@((New-Object -ComObject Shell.Application).Namespace(10).Items()).Count").strip())
    api.purge(fid)
    return out


@scenario("cleanup")
def s_cleanup():
    if args.keep or not T:
        return {"kept": T}
    t = vm_now()
    ps(f"Remove-Item -Recurse -Force {psq(win(T))}")
    wait_sync(t, timeout=60, conflicts_ok=True)
    assert api.info(T_ID)["trashed"]
    for i in [T_ID, ids.get("sub1/b.txt", {}).get("id"), ids.get("remote")]:
        if i:
            api.purge(i)
    return {"trashed_and_purged": T}


def main():
    global args, api
    ap = argparse.ArgumentParser()
    ap.add_argument("--token", default=os.path.expanduser("~/.config/tdesk/win-token.json"))
    ap.add_argument("--shots", default=os.path.join(REPO, "core/crates/twake-vfs-windows/screenshots"))
    ap.add_argument("--only", type=lambda s: set(s.split(",")), default=None)
    ap.add_argument("--keep", action="store_true", help="keep the test directory")
    args = ap.parse_args()
    # Reservations (docs/organisation.md § 3): refuse when another stream holds the VM (exit 3 + reason).
    rc = subprocess.run([os.path.join(REPO, "bin/stream"), "vm", "check", "windows"]).returncode
    if rc != 0:
        sys.exit(rc)
    # UI scenarios (Explorer, screenshots) need tdesk's session on the console, unlocked.
    if subprocess.run([os.path.join(HERE, "unlock-session.sh")]).returncode != 0:
        print("warning: the Windows session is not active, UI steps may fail", file=sys.stderr)
    if args.shots:
        os.makedirs(args.shots, exist_ok=True)
    api = Api(args.token)
    for s in [s_initial, s_hydration, s_pin, s_local, s_remote, s_offline, s_conflict, s_recycle, s_cleanup]:
        s()
    ok = all(r["ok"] for r in results)
    with open(os.path.join(HERE, "results.json"), "w") as f:
        json.dump({"ok": ok, "at": time.strftime("%Y-%m-%dT%H:%M:%S"), "results": results}, f,
                  ensure_ascii=False, indent=1)
    print("ALL OK" if ok else "FAILURES", flush=True)
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
