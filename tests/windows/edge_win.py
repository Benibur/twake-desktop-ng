#!/usr/bin/env python3
"""The sync edge cases of tests/core/edge.py (scenarios EDGE-*), replayed against the Windows service
(twake-vfs, Cloud Files) in the Windows VM: docs/tests/catalogue.md § 6, point 3.

Runs on the server (not in a container). The scenarios are edge.py's own code: this file loads it and swaps
its primitives for Windows ones, driven over SSH through one persistent PowerShell runner (winsession.py):
  - file operations below the mount (MNT) -> the test sync root %USERPROFILE%\\Twake Edge in the VM
    (os.mkdir/rename/unlink/listdir/stat/walk, open, `rm -r`);
  - the service (SVC) -> a twake-vfs started by the scheduled task "TwakeVfsEdge" in tdesk's session, own
    data folder %LOCALAPPDATA%\\TwakeEdge (seen by the scenarios as /vm-data), `--poll 0 --no-realtime`
    like on Linux; its JSON-RPC, `ops` and `dump` through twake-vfs.exe;
  - xattr "id" -> `item.info` (Windows has no extended attribute: placeholders carry their row number),
    st_ino -> the placeholder identity (that row number, like the inode on Linux);
  - net(False) -> firewall rule blocking the platform in the VM (as `bin/vm offline windows on`);
  - the fault proxy (EDGE-ER-*, SD-05, SD-06) stays on the server, reached by the VM through an SSH reverse
    forward; the proxied service has its own data folder and sync root (… Twake Edge Proxy).
Scenarios that test a Linux mechanism are skipped with their reason (SKIP below); SD-12/13 have a Windows
version (links of « Drives partagés » are .lnk shortcuts, not symbolic links).

Prerequisites: VM "windows" reserved and running, instances winedge + winedge2 (`bin/stack reset winedge`),
twake-vfs.exe built (`tests/windows/svc.sh deploy` builds it; --no-build here reuses it).
Usage: tests/windows/edge_win.py [--no-build]       (env EDGE_ONLY=EDGE-MV,EDGE-SD-05, EDGE_KEEP=1 as edge.py;
                                                    EDGE_VERBOSE=1: service log at debug level)
Output: PASS/FAIL/XFAIL/XPASS/SKIP lines, $OUT/edge-win-results.json (OUT = /tmp/tdesk-test-$USER/winedge-run).
Stops the other test service (svc.sh, same account and sync root id) and leaves the VM without the edge
service, its sync root nor the firewall rule. Stdlib only, no secret printed.
"""
import base64
import builtins
import importlib.util
import io
import json
import os
import socket
import subprocess
import sys
import time
import traceback
import types

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
from winsession import WinSession, psq  # noqa: E402

OUT = f"/tmp/tdesk-test-{os.environ.get('USER', 'ben')}/winedge-run"
MEMBER, OWNER_INSTANCE = "winedge", "winedge2"
MNT, VMDATA = "/mnt/twake-e", "/vm-data"   # what the scenarios see
PROXY_VM_PORT = 18223                      # the fault proxy, seen from the VM (SSH reverse forward)
EXE_HOST = f"{REPO}/core/target/x86_64-pc-windows-gnu/release/twake-vfs.exe"
KEY = os.path.expanduser("~/.config/tdesk/vm_ed25519")

# Scenario id -> why it does not apply to Windows (its mechanism is Linux's; Windows' own is said).
SKIP = {
    "EDGE-DK-01": "content cache on a size-limited tmpfs (Linux): on Windows the content lives in the placeholders, "
                  "on the user's disk (eviction: cache tests of tests/windows)",
    "EDGE-DK-02": "data folder on a size-limited tmpfs (Linux mount): no equivalent in the VM",
    "EDGE-MT-02": "executable bit: NTFS has none",
    "EDGE-MT-03": "symbolic links need a privilege (SeCreateSymbolicLink) on Windows: not made by users",
}
# Windows versions of scenarios (filled below, after edge.py is loaded).
OVERRIDES = {}


# ------------------------------------------------------------------------------------- VM runner
PS_LIB = r"""
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class TdeskFs {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool MoveFileExW(string a, string b, int flags);
}
'@
$global:H = @{}
# twake-vfs.exe writes and reads UTF-8 (paths with accents in its JSON).
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$global:OutputEncoding = [Text.UTF8Encoding]::new($false)
function J($v) { ConvertTo-Json -Compress -Depth 6 -InputObject $v }
function Code($e) {
  $x = $e.Exception
  while ($x.InnerException) { $x = $x.InnerException }
  if ($x -is [IO.FileNotFoundException]) { return 2 }
  if ($x -is [IO.DirectoryNotFoundException]) { return 3 }
  if ($x -is [UnauthorizedAccessException]) { return 5 }
  return ($x.HResult -band 0xFFFF)
}
function Err($e) { J @{ err = (Code $e); msg = $e.Exception.Message } }
function Kind($p) {
  if ([IO.Directory]::Exists($p)) { 'dir' } elseif ([IO.File]::Exists($p)) { 'file' } else { $null }
}
function Epoch($d) { ($d.ToUniversalTime() - [DateTime]'1970-01-01').TotalSeconds }
function L($p) { if ($p -and $p.Length -ge 240 -and -not $p.StartsWith('\\?\')) { '\\?\' + $p } else { $p } }
function F($op, $a, $b) {
  $a = L $a
  if ($op -eq 'rename') { $b = L $b }
  try {
    switch ($op) {
      'mkdir' {
        if (Kind $a) { return J @{ err = 183; msg = 'exists' } }
        if (-not [IO.Directory]::Exists([IO.Path]::GetDirectoryName($a))) { return J @{ err = 3; msg = 'no parent' } }
        [void][IO.Directory]::CreateDirectory($a); return J @{ ok = 1 } }
      'makedirs' { [void][IO.Directory]::CreateDirectory($a); return J @{ ok = 1 } }
      'rename' {
        if (-not (Kind $a)) { return J @{ err = 2; msg = 'no source' } }
        if ([TdeskFs]::MoveFileExW($a, $b, 1)) { return J @{ ok = 1 } }
        $c = [Runtime.InteropServices.Marshal]::GetLastWin32Error(); return J @{ err = $c; msg = "MoveFileEx $c" } }
      'unlink' {
        $k = Kind $a
        if (-not $k) { return J @{ err = 2; msg = 'missing' } }
        if ($k -eq 'dir') { return J @{ err = 5; msg = 'is a directory' } }
        [IO.File]::Delete($a); return J @{ ok = 1 } }
      'rmdir' { [IO.Directory]::Delete($a, $false); return J @{ ok = 1 } }
      'rmtree' {
        if (-not (Kind $a)) { return J @{ err = 2; msg = 'missing' } }
        # Like rm -r. Not [IO.Directory]::Delete($a, $true): .NET Framework skips files that are reparse points
        # (placeholders) and then finds the folder not empty.
        $p = if ($a.StartsWith('\\?\')) { $a } else { '\\?\' + $a }
        $o = cmd /c "rd /s /q `"$p`" 2>&1"
        if (Kind $a) { return J @{ err = 145; msg = "rd: $o" } }
        return J @{ ok = 1 } }
      'listdir' {
        $k = Kind $a
        if (-not $k) { return J @{ err = 3; msg = 'missing' } }
        if ($k -eq 'file') { return J @{ err = 267; msg = 'not a directory' } }
        return J @{ ok = @([IO.Directory]::GetFileSystemEntries($a) | % { [IO.Path]::GetFileName($_) }) } }
      'stat' {
        $k = Kind $a
        if (-not $k) { return J @{ err = 2; msg = 'missing' } }
        if ($k -eq 'dir') { $i = [IO.DirectoryInfo]::new($a); $size = 0 } else { $i = [IO.FileInfo]::new($a); $size = $i.Length }
        return J @{ ok = @{ dir = ($k -eq 'dir'); size = $size; mtime = (Epoch $i.LastWriteTimeUtc);
          atime = (Epoch $i.LastAccessTimeUtc); attrs = [int]$i.Attributes } } }
      'walk' {
        $out = New-Object System.Collections.ArrayList
        $stack = New-Object System.Collections.Stack
        if ([IO.Directory]::Exists($a)) { $stack.Push($a) }
        while ($stack.Count) {
          $d = L $stack.Pop()
          $dirs = @([IO.Directory]::GetDirectories($d) | % { [IO.Path]::GetFileName($_) })
          $files = @([IO.Directory]::GetFiles($d) | % { [IO.Path]::GetFileName($_) })
          [void]$out.Add(@($d, $dirs, $files))
          foreach ($n in $dirs) { $stack.Push([IO.Path]::Combine($d, $n)) }
        }
        return J @{ ok = $out } }
      'read' { return J @{ ok = [Convert]::ToBase64String([IO.File]::ReadAllBytes($a)) } }
      'open' {
        $mode = if ($b -eq 'a') { [IO.FileMode]::Append } else { [IO.FileMode]::Create }
        $id = [guid]::NewGuid().ToString()
        $global:H[$id] = [IO.FileStream]::new($a, $mode, [IO.FileAccess]::Write, [IO.FileShare]::Read)
        return J @{ ok = $id } }
      'chunk' { $x = [Convert]::FromBase64String($b); $global:H[$a].Write($x, 0, $x.Length); return J @{ ok = 1 } }
      'close' { $global:H[$a].Close(); $global:H.Remove($a); return J @{ ok = 1 } }
      'utime' {
        $t = [DateTime]'1970-01-01' + [TimeSpan]::FromSeconds([double]$b)
        if ([IO.Directory]::Exists($a)) { [IO.Directory]::SetLastWriteTimeUtc($a, $t) } else { [IO.File]::SetLastWriteTimeUtc($a, $t) }
        return J @{ ok = 1 } }
      'shortcut' {
        if (-not [IO.File]::Exists($a)) { return J @{ err = 2; msg = 'missing' } }
        $s = (New-Object -ComObject WScript.Shell).CreateShortcut($a)
        return J @{ ok = @{ target = $s.TargetPath; description = $s.Description } } }
      default { return J @{ err = 1; msg = "unknown op $op" } }
    }
  } catch { return Err $_ }
}
"""

WINERR = {2: 2, 3: 2, 5: 13, 32: 16, 80: 17, 183: 17, 145: 39, 267: 20, 123: 22, 206: 36, 395: 13}


class Vm:
    """The VM side: the PowerShell runner plus the service's folders (VM paths)."""

    def __init__(self, proxy_port):
        self.s = WinSession(reverse=[(PROXY_VM_PORT, proxy_port)])
        self.s.run(PS_LIB)
        env = json.loads(self.s.run("J @{ l = $env:LOCALAPPDATA; u = $env:USERPROFILE }"))
        self.local, self.profile = env["l"], env["u"]
        self.bin = self.local + r"\TwakeEdgeBin"
        self.exe = self.bin + r"\twake-vfs.exe"
        self.set_service("TwakeEdge", "Twake Edge")

    def set_service(self, data, root):
        self.data, self.root = f"{self.local}\\{data}", f"{self.profile}\\{root}"

    def win(self, p):
        """Scenario path (MNT / VMDATA based) -> Windows path, or None when it is a server path."""
        p = str(p)
        if p == VMDATA + "/pending" or p.startswith(VMDATA + "/pending/"):
            p = VMDATA + "/work" + p[len(VMDATA + "/pending"):]  # queued contents: work\ on Windows
        for pre, base in ((MNT, self.root), (VMDATA, self.data)):
            if p == pre or p.startswith(pre + "/"):
                return base + p[len(pre):].replace("/", "\\")
        return None

    def posix(self, w):
        if w.startswith("\\\\?\\"):
            w = w[4:]
        for pre, base in ((MNT, self.root), (VMDATA, self.data)):
            if w.lower() == base.lower() or w.lower().startswith(base.lower() + "\\"):
                return pre + w[len(base):].replace("\\", "/")
        return w

    def f(self, op, a, b=None, path=None):
        r = json.loads(self.s.run(f"F {psq(op)} {psq(a)} {psq('' if b is None else str(b))}"))
        if "err" in r:
            code = r["err"]
            raise OSError(WINERR.get(code, 5), f"{op}: {r.get('msg', '').strip()} (Windows error {code})", path or a)
        return r.get("ok")

    def vfs(self, *args, data=None, stdin=None):
        """twake-vfs.exe on the current service's folders; returns stdout (raises on a failure)."""
        d = data or self.data
        pre = f"$p = {psq(stdin or '')}; " if stdin is not None else ""
        cmd = (f"{pre}{'$p | ' if stdin is not None else ''}& {psq(self.exe)} --data-dir {psq(d)} --root {psq(self.root)} "
               f"--token-file {psq(d + chr(92) + 'token.json')} " + " ".join(psq(a) for a in args)
               + "; if ($LASTEXITCODE) { throw \"twake-vfs exit $LASTEXITCODE\" }")
        return self.s.run(cmd)


VM = None


def vm_now():
    return json.loads(VM.s.run("[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()")) / 1000


# ---------------------------------------------------------------------------------- os / open shim
class WinPath(types.SimpleNamespace):
    pass


class StatResult:
    def __init__(self, st, ino):
        self.st_size, self.st_mtime, self.st_atime = st["size"], st["mtime"], st["atime"]
        ro = st["attrs"] & 1
        self.st_mode = (0o040000 | 0o755) if st["dir"] else (0o100000 | (0o444 if ro else 0o644))
        self._ino = ino

    @property
    def st_ino(self):
        return self._ino()


def make_os(real):
    shim = types.ModuleType("os")
    shim.__dict__.update({k: getattr(real, k) for k in dir(real) if not k.startswith("__")})
    rpath = real.path

    def mapped(p):
        return VM.win(p) if isinstance(p, (str, os.PathLike)) else None

    def mkdir(p, mode=0o777):
        w = mapped(p)
        return VM.f("mkdir", w, path=p) if w else real.mkdir(p, mode)

    def makedirs(p, mode=0o777, exist_ok=False):
        w = mapped(p)
        if not w:
            return real.makedirs(p, mode, exist_ok)
        if not exist_ok and isdir(p):
            raise FileExistsError(17, "exists", p)
        VM.f("makedirs", w, path=p)

    def rename(a, b):
        wa, wb = mapped(a), mapped(b)
        return VM.f("rename", wa, wb, path=a) if wa else real.rename(a, b)

    def unlink(p):
        w = mapped(p)
        return VM.f("unlink", w, path=p) if w else real.unlink(p)

    def rmdir(p):
        w = mapped(p)
        return VM.f("rmdir", w, path=p) if w else real.rmdir(p)

    def listdir(p="."):
        w = mapped(p)
        return VM.f("listdir", w, path=p) if w else real.listdir(p)

    def stat(p, *a, **k):
        w = mapped(p)
        if not w:
            return real.stat(p, *a, **k)
        st = VM.f("stat", w, path=p)
        return StatResult(st, lambda: placeholder_ino(w))

    def walk(top, topdown=True, onerror=None, followlinks=False):
        w = mapped(top)
        if not w:
            yield from real.walk(top, topdown, onerror, followlinks)
            return
        for d, dirs, files in VM.f("walk", w, path=top):
            yield VM.posix(d), list(dirs), list(files)

    def utime(p, times=None, **k):
        w = mapped(p)
        if not w:
            return real.utime(p, times, **k)
        VM.f("utime", w, (times or (time.time(), time.time()))[1], path=p)

    def chmod(p, mode, **k):
        if not mapped(p):
            return real.chmod(p, mode, **k)

    def _kind(p):
        try:
            return VM.f("stat", mapped(p))
        except OSError:
            return None

    def exists(p):
        return bool(_kind(p)) if mapped(p) else rpath.exists(p)

    def isdir(p):
        if not mapped(p):
            return rpath.isdir(p)
        k = _kind(p)
        return bool(k and k["dir"])

    def isfile(p):
        if not mapped(p):
            return rpath.isfile(p)
        k = _kind(p)
        return bool(k and not k["dir"])

    def islink(p):
        return False if mapped(p) else rpath.islink(p)

    def getsize(p):
        return stat(p).st_size

    def ismount(p):
        return False if mapped(p) else rpath.ismount(p)

    path = types.ModuleType("os.path")
    path.__dict__.update({k: getattr(rpath, k) for k in dir(rpath) if not k.startswith("__")})
    path.__dict__.update(exists=exists, isdir=isdir, isfile=isfile, islink=islink, getsize=getsize, ismount=ismount,
                         lexists=exists)
    shim.__dict__.update(mkdir=mkdir, makedirs=makedirs, rename=rename, replace=rename, unlink=unlink, remove=unlink,
                         rmdir=rmdir, listdir=listdir, stat=stat, lstat=stat, walk=walk, utime=utime, chmod=chmod,
                         path=path)
    return shim


def placeholder_ino(w):
    """Placeholder identity of a file (its row in the service's database), None if it has none."""
    for line in VM.vfs("state", w).splitlines():
        if line.strip().startswith("{"):
            return json.loads(line).get("ino")
    return None


class VmFile(io.BytesIO):
    """A file of the VM: read whole at open, written whole (by chunks, one handle) at close."""

    def __init__(self, w, mode):
        self.w, self.mode_ = w, mode
        super().__init__(base64.b64decode(VM.f("read", w)) if "r" in mode and "+" not in mode else b"")

    def close(self):
        if not self.closed and ("w" in self.mode_ or "a" in self.mode_):
            data = self.getvalue()
            h = VM.f("open", self.w, "a" if "a" in self.mode_ else "w")
            try:
                for i in range(0, len(data), 1 << 20):
                    VM.f("chunk", h, base64.b64encode(data[i:i + (1 << 20)]).decode())
            finally:
                VM.f("close", h)
        super().close()


def make_open(real_open):
    def _open(file, mode="r", *a, **k):
        w = VM.win(file) if isinstance(file, str) else None
        if not w:
            if isinstance(file, str) and file.startswith(VMDATA):
                raise FileNotFoundError(2, "not in the VM", file)
            return real_open(file, mode, *a, **k)
        f = VmFile(w, mode)
        return f if "b" in mode else io.TextIOWrapper(f, encoding=k.get("encoding") or "utf-8")
    return _open


def make_subprocess(real):
    shim = types.ModuleType("subprocess")
    shim.__dict__.update({k: getattr(real, k) for k in dir(real) if not k.startswith("__")})

    def run(args, *a, **k):
        if isinstance(args, list) and args and args[0] == "rm" and VM.win(args[-1]):
            VM.f("rmtree", VM.win(args[-1]), path=args[-1])
            return real.CompletedProcess(args, 0, b"", b"")
        if isinstance(args, list) and args[:1] == ["tc"]:
            # Throttling (EDGE-CR-01, OF-02): a QoS policy on twake-vfs.exe's traffic in the VM.
            VM.s.run("Remove-NetQosPolicy -Name TdeskEdge -PolicyStore ActiveStore -Confirm:$false -ErrorAction SilentlyContinue")
            if "add" in args and "rate" in args:
                rate = args[args.index("rate") + 1]
                bits = int(float(rate.rstrip("mbit").rstrip("kbit")) * (1_000_000 if "mbit" in rate else 1000))
                VM.s.run(f"New-NetQosPolicy -Name TdeskEdge -AppPathNameMatchCondition twake-vfs.exe "
                         f"-ThrottleRateActionBitsPerSecond {bits} -PolicyStore ActiveStore | Out-Null")
            return real.CompletedProcess(args, 0, "", "")
        if isinstance(args, list) and args[:1] == ["ip"]:
            return real.CompletedProcess(args, 0, "", "")
        return real.run(args, *a, **k)
    shim.run = run
    return shim


# -------------------------------------------------------------------------------------- service
class WinService:
    TASK = "TwakeVfsEdge"

    def __init__(self):
        self.n, self.token, self.started = 0, None, False
        self.data, self.cache = VMDATA, VMDATA  # what the scenarios see (pending folder: /vm-data/pending)

    @property
    def log(self):
        """Host copy of the current log (scenarios read it as a file)."""
        local = f"{OUT}/e-win-{self.n}.log"
        try:
            text = VM.s.run(f"Get-Content -Raw -Encoding UTF8 {psq(VM.data + chr(92) + 'twake-vfs-' + str(self.n) + '.log')}")
        except RuntimeError:
            text = ""
        with builtins.open(local, "w") as f:
            f.write(text)
        return local

    def _put_token(self, token):
        data = builtins.open(token, "rb").read()
        VM.f("makedirs", VM.data)
        h = VM.f("open", VM.data + r"\token.json", "w")
        VM.f("chunk", h, base64.b64encode(data).decode())
        VM.f("close", h)

    def start(self, token=None, extra=(), realtime=False):
        if token and token != self.token or not self.started:
            self._put_token(token or self.token)
        self.token = token or self.token
        self.started = True
        self.n += 1
        args = (f'--headless "{VM.exe}" --data-dir "{VM.data}" --root "{VM.root}" --token-file "{VM.data}\\token.json" '
                f'--log-file "{VM.data}\\twake-vfs-{self.n}.log" ' + ("-v " if os.environ.get("EDGE_VERBOSE") else "") + 'run --poll 0 '
                + ("" if realtime else "--no-realtime ") + " ".join(extra))
        VM.s.run(f"""
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\\System32\\conhost.exe" -Argument {psq(args)} -WorkingDirectory {psq(VM.data)}
$principal = New-ScheduledTaskPrincipal -UserId (whoami) -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit 0 -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName {self.TASK} -Action $action -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask {self.TASK}""")
        t0 = time.time()
        while time.time() - t0 < 60:
            if self.alive():
                try:
                    self.rpc("status")
                    return
                except RuntimeError:
                    pass
            time.sleep(0.5)
        raise RuntimeError("twake-vfs did not come up, see " + self.log)

    def _kill(self):
        VM.s.run(f"""Stop-ScheduledTask -TaskName {self.TASK} -ErrorAction SilentlyContinue
Get-Process twake-vfs -ErrorAction SilentlyContinue | ? {{ $_.Path -eq {psq(VM.exe)} }} | Stop-Process -Force
$n = 0; while ((Get-Process twake-vfs -ErrorAction SilentlyContinue | ? {{ $_.Path -eq {psq(VM.exe)} }}) -and $n -lt 50) {{ Start-Sleep -Milliseconds 100; $n++ }}""")

    # Windows stops a process at once (no SIGTERM): stop and kill -9 are the same here.
    def stop(self):
        self._kill()

    def kill9(self):
        self._kill()

    def alive(self):
        return VM.s.run(f"@(Get-Process twake-vfs -ErrorAction SilentlyContinue | ? {{ $_.Path -eq {psq(VM.exe)} }}).Count").strip() not in ("", "0")

    def rpc(self, method, params=None):
        params = dict(params or {})
        for k in ("local_path", "path_local"):
            if isinstance(params.get(k), str) and VM.win(params[k]):
                params[k] = VM.win(params[k])  # scenarios give mount paths
        out = VM.s.run(
            f"$p = {psq(json.dumps(params or {}))}; $o = ($p | & {psq(VM.exe)} --data-dir {psq(VM.data)} --root {psq(VM.root)} "
            f"--token-file {psq(VM.data + chr(92) + 'token.json')} rpc {psq(method)} - 2>&1 | Out-String); "
            "J @{ code = $LASTEXITCODE; out = $o }")
        r = json.loads(out)
        text = r["out"].strip()
        try:
            v = json.loads(text)
        except ValueError:
            raise RuntimeError(f"rpc {method}: {text[:500]}")
        if isinstance(v, dict) and "error" in v and len(v) <= 3:
            raise RuntimeError(f"rpc {method}: {v['error']}")
        if r["code"]:
            raise RuntimeError(f"rpc {method}: exit {r['code']}: {text[:500]}")
        return v.get("result", v) if isinstance(v, dict) and "jsonrpc" in v else v

    def status(self):
        try:
            return json.loads(VM.s.run(f"Get-Content -Raw {psq(VM.data + chr(92) + 'status.json')}"))
        except (RuntimeError, ValueError):
            return {}

    def settle(self, timeout=30):
        """Up to date with an empty queue, after a scan that saw the changes made before the call. Unlike Linux
        (changes recorded at once), a cycle running when the change is made can end « up to date » without it:
        item.info's `settle` makes the engine scan again and answers once that scan is over."""
        end = time.time() + timeout
        # Two scans: the first may start before the watcher has delivered the notification of a change just made
        # (the scan looks at notified paths; seen once in EDGE-MV-01, first scenario of a run).
        for _ in range(2):
            try:
                self.rpc("item.info", {"local_path": VM.root, "settle": True})
            except RuntimeError:
                pass
        t0 = vm_now()
        while time.time() < end:
            s = self.status()
            if s.get("state") == "up_to_date" and s.get("pending_ops") == 0 and s.get("at", 0) > t0:
                return True
            time.sleep(0.25)
        return False

    def kick(self):
        p = os.path.join(MNT, E.RUN, f".kick-{time.time_ns()}")
        E.wf(p, "")
        E.os.unlink(p)

    def pause(self):
        self.rpc("pause")

    def resume(self):
        self.rpc("resume")

    def scan_now(self):
        """Linux records local changes at once; Windows at its next scan: one, finished before reading."""
        try:
            self.rpc("item.info", {"local_path": VM.root, "settle": True})
        except RuntimeError:
            pass

    def ops(self, all_=True):
        self.scan_now()
        out = VM.vfs("ops", *(["--all"] if all_ else []))
        return [json.loads(x) for x in out.splitlines() if x.strip().startswith("{")]

    def dump(self):
        self.scan_now()
        return json.loads(VM.vfs("dump"))["entries"]

    def activity(self, limit=50):
        return self.rpc("activity", {"limit": limit})


# ----------------------------------------------------------------------------- primitives of edge
def xattr(path, name):
    w = VM.win(path)
    try:
        # settle: answered after the engine's next scan has seen the path (Linux records changes at once).
        info = SVC.rpc("item.info", {"local_path": w, "settle": True})
    except RuntimeError:
        return None
    return info.get(name)


def wf(path, data):
    with E.open(path, "wb") as f:
        f.write(data.encode() if isinstance(data, str) else data)


def rf(path):
    with E.open(path, "rb") as f:
        return f.read().decode(errors="replace")


PLATFORM_IPS = None


def net(up):
    """Cuts / restores the platform in the VM (firewall rule, like `bin/vm offline windows on|off`)."""
    global PLATFORM_IPS
    if PLATFORM_IPS is None:
        r = subprocess.run(["getent", "ahosts", f"{MEMBER}.cozy.tdesk.dev.sonadresse.com"], capture_output=True, text=True)
        PLATFORM_IPS = sorted({line.split()[0] for line in r.stdout.splitlines() if line.strip()})
    VM.s.run("Remove-NetFirewallRule -Name TdeskEdgeOffline -ErrorAction SilentlyContinue")
    if not up:
        VM.s.run("New-NetFirewallRule -Name TdeskEdgeOffline -DisplayName TdeskEdgeOffline -Direction Outbound "
                 f"-Action Block -RemoteAddress {','.join(PLATFORM_IPS)} | Out-Null")


import contextlib  # noqa: E402


@contextlib.contextmanager
def proxied():
    """Like edge.proxied(): a service whose account points at the fault proxy, own data folder and sync root."""
    token = SVC.token
    SVC.stop()
    tok = json.load(builtins.open(token))
    tok["instance"] = f"http://127.0.0.1:{PROXY_VM_PORT}"
    ptok = f"{OUT}/token-edge-proxy.json"
    with builtins.open(os.open(ptok, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        json.dump(tok, f)
    reset_service("TwakeEdgeProxy", "Twake Edge Proxy")
    try:
        SVC.start(token=ptok)
        E.wait_for(lambda: E.os.path.isdir(os.path.join(MNT, E.RUN)), 60)
        SVC.kick(); SVC.settle(60)
        yield E.PROXY
    finally:
        E.PROXY.clear()
        SVC.stop()
        print("  proxied service log:", SVC.log)  # copied before its folder goes
        unregister()
        VM.set_service("TwakeEdge", "Twake Edge")
        SVC.start(token=token)
        SVC.kick(); SVC.settle(60)


def unregister():
    """Unregisters the current service's sync root, deletes its folders (data, root)."""
    try:
        for line in VM.vfs("roots").splitlines():
            if line.strip().startswith("{") and json.loads(line)["path"].rstrip("\\").lower() == VM.root.lower():
                VM.vfs("unregister", "--id", json.loads(line)["id"])
    except RuntimeError as e:
        print("  (unregister:", str(e).splitlines()[0][:200], ")")
    VM.s.run(f"""foreach ($p in @({psq(VM.root)}, {psq(VM.data)})) {{
  if (Test-Path -LiteralPath $p) {{ cmd /c "attrib -R /S /D `"$p\\*`"" | Out-Null; cmd /c "rd /s /q `"\\\\?\\$p`"" | Out-Null }}
}}""")


def reset_service(data, root):
    VM.set_service(data, root)
    unregister()
    VM.f("makedirs", VM.data)
    VM.s.run(f'icacls {psq(VM.data)} /inheritance:r /grant:r "tdesk:(OI)(CI)F" "SYSTEM:(OI)(CI)F" | Out-Null')


# ------------------------------------------------------------------------ Windows scenario versions
def sd12w(t):
    """EDGE-SD-12 on Windows: the link of « Drives partagés » is a shortcut « <name>.lnk » to the folder inside
    the enclosing drive (Explorer follows it; the file system does not)."""
    n, e = E.DRIVES.get("N"), E.DRIVES.get("E")
    if not n or not e:
        t.check(False, "nested drive N missing (tests/core/edge_drives.py setup)")
        return
    os_ = E.os
    SVC.kick(); SVC.settle(60)
    inner = E.dlocal("E", n["folder"])
    link = os.path.join(MNT, E.SD_DIR, n["name"] + ".lnk")
    t.check(E.wait_for(lambda: os_.path.isfile(os.path.join(inner, "budget.txt")), 60),
            f"inside the enclosing drive: {E.SD_DIR}/{e['name']}/{n['folder']}/budget.txt")
    t.check(E.wait_for(lambda: os_.path.isfile(link), 30), f"« {E.SD_DIR}/{n['name']}.lnk » is a shortcut")
    t.check(not os_.path.exists(os.path.join(MNT, E.SD_DIR, n["name"])), "no second copy of the drive")
    sc = VM.f("shortcut", VM.win(link)) if os_.path.isfile(link) else {}
    t.check((sc.get("target") or "").lower() == VM.win(inner).lower(), f"target: the folder inside the enclosing drive ({sc.get('target')!r})")
    t.check(sorted(os_.listdir(inner)) == ["2026", "budget.txt"], f"content ({sorted(os_.listdir(inner))})")
    named = [(os.path.join(d, x), E.xattr(os.path.join(d, x), "id"))
             for d, ds, fs in os_.walk(os.path.join(MNT, E.SD_DIR)) for x in ds + fs if not x.endswith(".lnk")]
    ids = [i for _, i in named]
    dup = [p for p, i in named if ids.count(i) > 1]
    t.check(len(ids) == len(set(ids)), f"every item once in « {E.SD_DIR} » ({len(ids)} items, twice: {dup})")
    fid = E.xattr(os.path.join(inner, "budget.txt"), "id")
    t.check(rf(os.path.join(inner, "budget.txt")) == "budget 2027", "read inside the enclosing drive")
    wf(os.path.join(inner, "budget.txt"), "budget 2027 revu"); SVC.settle()
    t.check(E.OWNER.content(fid) == "budget 2027 revu".encode(), "server: edit made in the nested drive")
    os_.rename(os.path.join(inner, "2026", "bilan.txt"), E.dlocal("E", "bilan.txt")); SVC.settle()
    moved = E.OWNER.info(E.xattr(E.dlocal("E", "bilan.txt"), "id"))
    t.check(moved and moved["dir_id"] == e["root_id"] and moved["name"] == "bilan.txt",
            f"server: bilan.txt moved to the enclosing drive's root ({moved})")
    t.check(not [o for o in SVC.ops() if o.get("state") in ("failed", "refused")], "no refused or failed change")
    E.OWNER.create(n["root_id"], "nouveau.txt", "du propriétaire"); SVC.kick(); SVC.settle()
    t.check(E.wait_for(lambda: os_.path.exists(os.path.join(inner, "nouveau.txt")), 30), "owner's new file: seen")
    t.check(E.API.meta(f"/{E.SD_DIR}") is None, f"server: no « {E.SD_DIR} » folder")
    t.check(n["name"] + ".lnk" not in [c["attributes"]["name"] for c in E.OWNER.children(e["root_id"])],
            "server: no shortcut in the enclosing drive")
    # The shortcut is the service's: deleted, it comes back at the next cycle, nothing reaches the server.
    os_.unlink(link); SVC.kick(); SVC.settle()
    t.check(E.wait_for(lambda: os_.path.isfile(link), 30), "deleted shortcut put back")
    p = os.path.join(inner, "budget.txt")
    SVC.rpc("pin", {"local_path": VM.win(p)}); SVC.settle()
    ino = os_.stat(p).st_ino
    E.OWNER.call("DELETE", f"/sharings/{e['sharing_id']}/recipients/{E.owner_member_index('E')}")
    SVC.kick()
    t.check(E.wait_for(lambda: not os_.path.exists(E.dlocal("E")), 90), "enclosing drive gone from the folder")
    SVC.kick(); SVC.settle(60)
    real = os.path.join(MNT, E.SD_DIR, n["name"])
    t.check(E.wait_for(lambda: os_.path.isdir(real), 30) and not os_.path.exists(link),
            f"« {E.SD_DIR}/{n['name']} » is now the drive itself, shortcut removed")
    q = os.path.join(real, "budget.txt")
    t.check(os_.path.exists(q) and os_.stat(q).st_ino == ino, "same placeholder identity (rows handed over)")
    if os_.path.exists(q):
        info = SVC.rpc("item.info", {"local_path": VM.win(q)})
        t.check(info.get("pinned") and info.get("available"),
                f"still pinned and available offline ({info.get('pinned')}, {info.get('available')})")
    E.same_drive_tree(t, n["root_id"], real, "nested drive on its own: local == server")
    wf(q, "budget 2027 après"); SVC.settle()
    t.check(E.OWNER.content(fid) == "budget 2027 après".encode(), "server: edit sent through the nested drive itself")


def sd13w(t):
    """EDGE-SD-13 on Windows: shortcut « <name>.lnk » to the drive's folder inside the shared folder."""
    d = E.DRIVES.get("FD")
    if not d:
        t.check(False, "drive inside a shared folder missing (tests/core/edge_drives.py setup)")
        return
    os_ = E.os
    fs = d["folder_sharing"]
    SVC.kick(); SVC.settle(60)
    folder = os.path.join(MNT, fs["name"], d["folder"])
    link = os.path.join(MNT, E.SD_DIR, d["name"] + ".lnk")
    t.check(E.wait_for(lambda: os_.path.isfile(os.path.join(folder, "note.txt")), 90),
            f"in the shared folder: {fs['name']}/{d['folder']}/note.txt")
    SVC.kick(); SVC.settle(60)
    t.check(E.wait_for(lambda: os_.path.isfile(link), 30), f"« {E.SD_DIR}/{d['name']}.lnk » is a shortcut")
    sc = VM.f("shortcut", VM.win(link)) if os_.path.isfile(link) else {}
    t.check((sc.get("target") or "").lower() == VM.win(folder).lower(), f"target: the folder ({sc.get('target')!r})")
    t.check(E.xattr(folder, "id") == fs.get("replica_id"), "the shortcut leads to the replica of the shared folder")
    links = SVC.rpc("drives.links")
    t.check(any(x["sharing_id"] == d["sharing_id"] and x["enclosure"] == f"folder:{fs['sharing_id']}" for x in links),
            f"RPC drives.links ({links})")
    wf(os.path.join(folder, "note.txt"), "note modifiée"); SVC.settle()
    fid = d["root_id"]
    t.check(E.wait_for(lambda: "note modifiée".encode() in b"".join(
        E.OWNER.content(c["id"]) for c in E.OWNER.children(fid) if c["attributes"]["name"] == "note.txt"), 90),
        "owner: the edit reached the drive's file (through the folder sharing)")


def write_refused(path):
    """Windows version of edge.write_refused: Cloud Files cannot refuse a creation; a new file in a read-only place
    is moved by the service into « Récupérés/<drive> » (README « Limites connues »): « refused » = gone from there."""
    try:
        wf(path, "x")
    except PermissionError:
        return True
    SVC.kick()
    return bool(E.wait_for(lambda: not E.os.path.exists(path), 15))


def nm04w(t):
    """EDGE-NM-04 on Windows: the same kinds of names, among those Windows allows (no ? " or tab, no space or dot
    at the end: names of the server that Windows refuses are core-names' business, ADR 020)."""
    names = [" espace devant.txt", "espace dedans .txt", "100% #1 & =+;.txt", "📁 dossier ✓", "a'b c.txt",
             "point.final", "[crochets] {accolades}.txt"]
    for n in names:
        if "dossier" in n:
            E.os.mkdir(t.p(n))
        else:
            wf(t.p(n), n)
    SVC.settle()
    srv = E.API.ls(t.rpath)
    t.check(srv == sorted(names), f"server: same names, byte for byte ({srv})")
    t.same_tree()


def cr04w(t):
    """EDGE-CR-04 on Windows: no cache/tmp (the download goes straight into the placeholder) and the QoS policy
    only slows what the VM sends: the download trickles through the fault proxy, a reader in another process of
    the VM reads the file, the service is killed meanwhile. The reader gets an error or the whole content; after
    the restart the next read is whole."""
    data = os.urandom(6 * 1024 * 1024)
    with proxied() as P:
        fid = E.API.create(t.id, "gros.bin", data)
        SVC.kick(); SVC.settle()
        p = VM.win(t.p("gros.bin"))
        t.check(E.xattr(t.p("gros.bin"), "state") == "online", "not downloaded yet")
        P.slow("GET", "/files/download/" + fid, 512 * 1024)
        out = VM.data + "\\cr04-reader.txt"
        script = VM.data + "\\cr04-reader.ps1"
        VM.s.run(f"""Remove-Item -Force -ErrorAction SilentlyContinue {psq(out)}
Set-Content -Encoding UTF8 {psq(script)} @'
try {{ $b = [IO.File]::ReadAllBytes({psq(p)}); $m = [Convert]::ToBase64String([Security.Cryptography.MD5]::Create().ComputeHash($b)); Set-Content {psq(out)} ("ok " + $m) }}
catch {{ Set-Content {psq(out)} ("err " + $_.Exception.Message) }}
'@
Start-Process powershell -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',{psq(script)} | Out-Null""")
        t.check(E.wait_for(lambda: P.injected, 15), "download under way (slowed by the proxy)")
        time.sleep(3)
        SVC.kill9()
        res = ""
        if E.wait_for(lambda: VM.s.run(f"Test-Path {psq(out)}").strip() == "True", 60):
            res = VM.s.run(f"Get-Content -Raw {psq(out)}").strip()
        t.check(res.startswith("err") or res == "ok " + E.md5b64(data),
                f"the interrupted reader never got a partial content ({res[:80]!r})")
        P.clear()
        SVC.start(); SVC.kick(); SVC.settle()
        with E.open(t.p("gros.bin"), "rb") as f:
            got = f.read()
        t.check(got == data, f"next read: whole content (md5, {len(got)} bytes)")
        t.check(E.API.info(fid)["md5"] == E.md5b64(data), "server untouched")


OVERRIDES.update({"EDGE-SD-12": sd12w, "EDGE-SD-13": sd13w, "EDGE-NM-04": nm04w, "EDGE-CR-04": cr04w})


# ------------------------------------------------------------------------------------------ setup
def sh(*args, out=None, env=None):
    r = subprocess.run(list(args), capture_output=True, text=True, cwd=REPO, env=env)
    if r.returncode:
        raise RuntimeError(f"{' '.join(args[:3])}…: {r.stderr.strip()[-500:]}")
    if out:
        with builtins.open(os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
            f.write(r.stdout)
    return r.stdout


def prepare():
    """Accounts and drives, like tests/core/run.sh for ONLY=edge (instances winedge / winedge2)."""
    os.makedirs(OUT, mode=0o700, exist_ok=True)
    os.chmod(OUT, 0o700)
    sh("bin/stack", "account", MEMBER, out=f"{OUT}/token-edge.json")
    sh("bin/stack", "account", MEMBER, out=f"{OUT}/token-edge2.json")
    sh("bin/stack", "account", MEMBER, "io.cozy.files", "io.cozy.settings:GET", "io.cozy.apps:GET",
       "io.cozy.sharings:GET", out=f"{OUT}/token-edge-full.json")
    sh("bin/stack", "token", MEMBER, "io.cozy.files", out=f"{OUT}/token-edge-api.json")
    try:
        sh("bin/stack", "token", OWNER_INSTANCE, "io.cozy.files", out=f"{OUT}/token-edge-owner.json")
        r = subprocess.run(["python3", "-I", "tests/core/edge_drives.py", "setup", OUT], cwd=REPO,
                           env=dict(os.environ, EDGE_MEMBER=MEMBER), stderr=subprocess.PIPE, text=True)
        if r.returncode:
            raise RuntimeError(r.stderr[-800:])
    except RuntimeError as e:
        print(f"SKIP  EDGE-SD-* drives: {e}")
        if os.path.exists(f"{OUT}/edge-drives.json"):
            os.unlink(f"{OUT}/edge-drives.json")


def load_edge():
    spec = importlib.util.spec_from_file_location("edge", f"{REPO}/tests/core/edge.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


E = None
SVC = None


def setup(build=True):
    """Everything up to the started service; returns the run folder's server id."""
    global E, SVC, VM
    if build:
        subprocess.run(["docker", "run", "--rm", "-v", f"{REPO}:/repo", "-v", "tdesk-cargo:/usr/local/cargo/registry",
                        "-w", "/repo/core", "tdesk-rust-windows:1", "cargo", "build", "--release", "--target",
                        "x86_64-pc-windows-gnu", "-p", "twake-vfs-windows"], check=True)
    prepare()
    # The other test service has the same account, so the same sync root id: out of the way.
    subprocess.run([f"{HERE}/svc.sh", "wipe"], check=False, capture_output=True)
    E = load_edge()
    E.OUT = OUT
    E.TOK, E.TOK2, E.TOK_API = f"{OUT}/token-edge.json", f"{OUT}/token-edge2.json", f"{OUT}/token-edge-api.json"
    E.TOK_FULL = f"{OUT}/token-edge-full.json"
    E.DATA = E.CACHE = VMDATA
    E.MNT = MNT
    E.API = E.Api(E.TOK_API)
    E.DRIVES, E.OWNER = None, None
    if os.path.exists(f"{OUT}/edge-drives.json"):
        E.DRIVES = json.load(builtins.open(f"{OUT}/edge-drives.json"))
        E.OWNER = E.Api(f"{OUT}/token-edge-owner.json")
    E.PROXY = E.FaultProxy(E.API.base)
    VM = Vm(E.PROXY.srv.server_port)
    E.os = make_os(os)
    E.open = make_open(builtins.open)
    E.subprocess = make_subprocess(subprocess)
    E.xattr, E.wf, E.rf, E.net, E.proxied, E.write_refused = xattr, wf, rf, net, proxied, write_refused
    E.DEFAULT_ROUTE = ""
    SVC = E.SVC = WinService()
    SVC.token = E.TOK
    VM.f("makedirs", VM.bin)
    subprocess.run(["scp", "-q", "-i", KEY, "-P", "8236", "-o", "StrictHostKeyChecking=no", "-o",
                    "UserKnownHostsFile=/dev/null", EXE_HOST, "tdesk@127.0.0.1:AppData/Local/TwakeEdgeBin/"], check=True)
    reset_service("TwakeEdge", "Twake Edge")
    E.RUN = f"edge-win-{time.strftime('%Y%m%d-%H%M%S')}"
    run_id = E.API.mkdir(E.ROOT_ID, E.RUN)
    SVC.start()
    if not E.wait_for(lambda: E.os.path.isdir(os.path.join(MNT, E.RUN)), 120):
        raise RuntimeError("run folder not seen in the VM, see " + SVC.log)
    return run_id


def teardown(run_id):
    try:
        net(True)
        VM.s.run("Remove-NetQosPolicy -Name TdeskEdge -PolicyStore ActiveStore -Confirm:$false -ErrorAction SilentlyContinue")
        SVC.stop()
        unregister()
        VM.s.run(f"Unregister-ScheduledTask -TaskName {WinService.TASK} -Confirm:$false -ErrorAction SilentlyContinue")
    finally:
        VM.s.close()
    if os.environ.get("EDGE_KEEP") != "1":
        try:
            E.API.destroy(run_id)
            E.API.empty_trash()
        except Exception as e:  # noqa: BLE001
            print("cleanup:", e)
    if E.DRIVES is not None:
        subprocess.run(["python3", "-I", "tests/core/edge_drives.py", "cleanup", OUT], cwd=REPO,
                       env=dict(os.environ, EDGE_MEMBER=MEMBER), capture_output=True)


def save_log(sid, since):
    """The service's log lines since the scenario started, in $OUT/edge-win-<id>.log (diagnosis of a failure)."""
    try:
        start = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(since - 2))
        lines = []
        for k in range(1, SVC.n + 1):  # every start of the service during the scenario
            try:
                text = VM.s.run(f"Get-Content -Raw -Encoding UTF8 {psq(VM.data + chr(92) + f'twake-vfs-{k}.log')}")
            except RuntimeError:
                continue
            lines += [x for x in text.splitlines() if x[:19] >= start]
        with builtins.open(f"{OUT}/edge-win-{sid}.log", "w") as f:
            f.write("\n".join(lines) + "\n")
        print(f"  service log: {OUT}/edge-win-{sid}.log ({len(lines)} lines)")
    except Exception as e:  # noqa: BLE001
        print("  service log not saved:", e)


def main():
    run_id = setup(build="--no-build" not in sys.argv)
    only = [x for x in os.environ.get("EDGE_ONLY", "").split(",") if x]
    chosen = [s for s in E.SCENARIOS if not only or any(s["id"].startswith(o) for o in only)]
    chosen.sort(key=lambda s: s["id"] == "EDGE-AU-01")
    results = []
    try:
        for s in chosen:
            t = E.Ctx(s["id"])
            print(f"\n=== {s['id']} [{s['risk']}] {s['title']} ===", flush=True)
            if s["id"] in SKIP:
                print(f"SKIP  {s['id']} {s['title']}  [{SKIP[s['id']]}]", flush=True)
                results.append({"id": s["id"], "risk": s["risk"], "title": s["title"], "verdict": "SKIP",
                                "reason": SKIP[s["id"]]})
                continue
            t0 = time.time()
            try:
                if not SVC.alive():
                    SVC.start()
                try:
                    SVC.resume()
                except Exception:  # noqa: BLE001
                    pass
                E.os.mkdir(t.local)
                SVC.settle()
                t.id = E.wait_for(lambda: xattr(t.local, "id"), 20)
                fn = OVERRIDES.get(s["id"])
                if fn and E.DRIVES is None:
                    t.check(False, "shared drives missing (setup failed, see above)")
                else:
                    (fn or s["fn"])(t)
            except Exception as e:  # noqa: BLE001 - a scenario error is a failure, the run goes on
                traceback.print_exc()
                t.checks.append((False, f"exception: {type(e).__name__}: {e}"))
                try:
                    net(True)
                except Exception:  # noqa: BLE001
                    pass
            ok = all(c for c, _ in t.checks) and t.checks
            verdict = ("XPASS" if ok else "XFAIL") if s["xfail"] else ("PASS" if ok else "FAIL")
            dt = time.time() - t0
            if not ok or os.environ.get("EDGE_VERBOSE"):
                save_log(s["id"], t0)
            print(f"{verdict:5} {s['id']} {s['title']} ({dt:.1f} s)" + (f"  [{s['xfail']}]" if s["xfail"] else ""), flush=True)
            results.append({"id": s["id"], "risk": s["risk"], "title": s["title"], "verdict": verdict,
                            "seconds": round(dt, 1), "xfail": s["xfail"], "failed_checks": [w for c, w in t.checks if not c]})
    finally:
        teardown(run_id)
    with builtins.open(f"{OUT}/edge-win-results.json", "w") as f:
        json.dump({"run": E.RUN, "results": results}, f, ensure_ascii=False, indent=1)
    n = {v: sum(r["verdict"] == v for r in results) for v in ("PASS", "FAIL", "XFAIL", "XPASS", "SKIP")}
    print(f"\n=== edge (Windows): {n['PASS']} passed, {n['FAIL']} failed, {n['XFAIL']} known failures, "
          f"{n['XPASS']} unexpected passes, {n['SKIP']} not applicable ===")
    return n["FAIL"]


if __name__ == "__main__":
    sys.exit(main())
