"""A persistent PowerShell runner in the Windows VM, for tests that make many small changes
(tests/windows/edge_win.py): ~50 ms per script instead of ~1.5 s for tests/windows/winps.

One SSH connection runs a small PowerShell TCP server in the VM (127.0.0.1:18222, user tdesk,
same session as tests/windows/winps) and forwards a loopback port of the server to it
(first free one of 127.0.0.1:8252-8269, in Ben's range; never exposed). Each request is one line (base64 of the script),
each answer one line of JSON {ok, out}. Stdlib only.

    s = WinSession(); s.run('Get-Date'); s.run('throw "x"')  # -> RuntimeError
"""
import base64
import json
import os
import socket
import subprocess
import threading
import time

KEY = os.path.expanduser("~/.config/tdesk/vm_ed25519")
PORTS = range(8252, 8270)


def free_port():
    for port in PORTS:
        with socket.socket() as s:
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                pass
    raise RuntimeError("no free loopback port in 8252-8269")
VM_PORT = 18222

SERVER = r"""
$ProgressPreference = 'SilentlyContinue'
$l = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, %d)
$l.Start()
while ($true) {
  $c = $l.AcceptTcpClient()
  $st = $c.GetStream()
  $r = [IO.StreamReader]::new($st, [Text.Encoding]::UTF8)
  $w = [IO.StreamWriter]::new($st, [Text.UTF8Encoding]::new($false))
  $w.AutoFlush = $true
  while ($true) {
    $line = $r.ReadLine()
    if ($line -eq $null) { break }
    try {
      $ErrorActionPreference = 'Stop'
      $s = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))
      $out = (Invoke-Expression $s | Out-String -Width 4096)
      $o = @{ ok = $true; out = $out }
    } catch {
      $o = @{ ok = $false; out = ($_ | Out-String -Width 4096) }
    }
    $w.WriteLine(($o | ConvertTo-Json -Compress))
  }
  $c.Close()
}
""" % VM_PORT


class WinSession:
    def __init__(self, reverse=()):
        """reverse: (vm_port, server_port) pairs forwarded from the VM's loopback to the server's."""
        self.port = port = free_port()
        enc = base64.b64encode(SERVER.encode("utf-16-le")).decode()
        # Stop a server left by an earlier run (the port would be taken).
        subprocess.run(
            ["ssh", "-q", "-i", KEY, "-p", "8236", "-o", "StrictHostKeyChecking=no", "-o",
             "UserKnownHostsFile=/dev/null", "tdesk@127.0.0.1",
             "powershell -NoProfile -Command \"Get-NetTCPConnection -LocalPort %d -State Listen "
             "-ErrorAction SilentlyContinue | %% { Stop-Process -Id $_.OwningProcess -Force }\"" % VM_PORT],
            capture_output=True, timeout=60)
        self.ssh = subprocess.Popen(
            ["ssh", "-q", "-T", "-i", KEY, "-p", "8236", "-o", "StrictHostKeyChecking=no",
             "-o", "UserKnownHostsFile=/dev/null", "-o", "ServerAliveInterval=15", "-o", "ExitOnForwardFailure=yes",
             "-L", f"127.0.0.1:{port}:127.0.0.1:{VM_PORT}",
             *[a for vm, srv in reverse for a in ("-R", f"127.0.0.1:{vm}:127.0.0.1:{srv}")], "tdesk@127.0.0.1",
             f"powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {enc}"],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.lock = threading.Lock()
        self.sock = None
        for _ in range(100):
            try:
                self.sock = socket.create_connection(("127.0.0.1", port), timeout=5)
                self.f = self.sock.makefile("rwb")
                self._call("1")  # the server answers once it listens
                break
            except (OSError, RuntimeError):
                if self.sock:
                    self.sock.close()
                    self.sock = None
                time.sleep(0.3)
        if not self.sock:
            self.close()
            raise RuntimeError("PowerShell runner in the VM did not start")
        self.sock.settimeout(600)

    def _call(self, script):
        self.f.write(base64.b64encode(script.encode("utf-8")) + b"\n")
        self.f.flush()
        line = self.f.readline()
        if not line:
            raise RuntimeError("PowerShell runner closed the connection")
        try:
            return json.loads(line.decode("utf-8").lstrip("\ufeff"))
        except ValueError:
            raise RuntimeError(f"PowerShell runner: unexpected answer {line[:200]!r}")

    def run(self, script, check=True):
        """Runs a PowerShell script, returns its output (str); raises RuntimeError if it threw."""
        with self.lock:
            o = self._call(script)
        if check and not o.get("ok"):
            raise RuntimeError(f"PowerShell: {(o.get('out') or '').strip()[:1500]}\nscript: {script[:400]}")
        return o.get("out") or ""

    def close(self):
        try:
            if self.sock:
                self.sock.close()
        finally:
            self.ssh.terminate()
            try:
                self.ssh.wait(10)
            except subprocess.TimeoutExpired:
                self.ssh.kill()


def psq(s):
    """PowerShell single-quoted literal."""
    return "'" + s.replace("'", "''") + "'"
