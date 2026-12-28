"""What tests/macos/finder.py acts with: the application that declared the folder, a Twake server, the network in between.

Stdlib only. The tests never open the folder themselves: macOS would ask the user to let the terminal in. The development
application (macos/Dev/main.swift) does it for them, as any application of the user does.
"""
import base64
import contextlib
import hashlib
import http.client
import json
import os
import socket
import subprocess
import threading
import time
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("TDESK_FINDER_PORT", "18180"))  # in the address of the spaces: the relay below
DOMAIN = os.environ.get("TDESK_FINDER_DOMAIN", "tdesk.localhost")
ROOT, TRASH = "io.cozy.files.root-dir", "io.cozy.files.trash-dir"


def stack(*args, **options):
    """tests/macos/stack.sh"""
    run = subprocess.run([os.path.join(HERE, "stack.sh"), *args], check=True, stdout=subprocess.PIPE, **options)
    return run.stdout.decode()


class Refused(Exception):
    """What the application, the service or the server answered instead of doing it."""


class App:
    """A program of the development application: one JSON object per line on a Unix socket, one connection per thread."""

    def __init__(self, bundle, sock):
        self.sock, self.local = sock, threading.local()
        subprocess.run(["open", "-n", "-g", bundle, "--args", "--serve", sock], check=True)
        for _ in range(200):
            with contextlib.suppress(OSError):
                self._connect()
                return
            time.sleep(0.1)
        raise Refused(f"{bundle} does not answer")

    def _connect(self):
        link = socket.socket(socket.AF_UNIX)
        link.settimeout(130)
        link.connect(self.sock)
        self.local.link, self.local.lines = link, link.makefile("rb")

    def __call__(self, op, **fields):
        if not hasattr(self.local, "link"):
            self._connect()
        self.local.link.sendall(json.dumps({"op": op, **fields}).encode() + b"\n")
        line = self.local.lines.readline()
        if not line:
            raise Refused(f"{op}: the application stopped")
        answer = json.loads(line)
        if "error" in answer:
            raise Refused(f"{op}: {answer['error']}")
        return answer["ok"]

    def quit(self):
        with contextlib.suppress(Refused, OSError):
            self("quit")


class Account:
    """An account of this Mac and its folder in the Finder."""

    def __init__(self, app, space, label):
        self.app, self.space, self.label = app, space, label
        self.id, self.root = f"{space}.{DOMAIN}_{PORT}", None

    def __call__(self, op, **fields):
        return self.app(op, account=self.id, **fields)

    def service(self, method, **params):
        """A call to the local API of the service."""
        return self("service", method=method, params=params)

    def path(self, *parts):
        self.root = self.root or self("root")
        return "/".join([self.root, *parts])

    def declared(self):
        """The folder as macOS knows it, None without one."""
        return next((d for d in self.app("domains") if d["id"] == self.id), None)

    def add(self):
        """As the application does after the sign-in. The supervisor then starts the service and declares the folder."""
        self("account", url=f"http://{self.space}.{DOMAIN}:{PORT}", label=self.label, token=stack("account", self.space))

    def forget(self):
        with contextlib.suppress(Refused):  # not recorded
            self("forget")
        end = time.time() + 30
        while self.declared() and time.time() < end:
            time.sleep(0.1)
        return not self.declared()


class Server:
    """A Twake space seen from another device, that keeps its network when this Mac loses it."""

    def __init__(self, space):
        account = json.loads(stack("account", space))
        self.host, self.token = urllib.parse.urlsplit(account["instance"]).netloc, account["access_token"]

    def call(self, method, path, body=None, raw=False, **headers):
        link = http.client.HTTPConnection("127.0.0.1", PORT + 1, timeout=60)
        given = {"Host": self.host, "Authorization": "Bearer " + self.token, "Accept": "application/vnd.api+json"}
        given.update({k.replace("_", "-"): v for k, v in headers.items()})
        try:
            link.request(method, path, body, given)
            answer = link.getresponse()
            data = answer.read()
        finally:
            link.close()
        if answer.status >= 400:
            raise Refused(f"{method} {path}: {answer.status} {data[:200]!r}")
        return data if raw or not data else json.loads(data)

    def _send(self, method, path, data):
        md5 = base64.b64encode(hashlib.md5(data).digest()).decode()
        return self.call(method, path, data, Content_Type="text/plain", Content_MD5=md5)["data"]["id"]

    def upload(self, parent, name, data):
        return self._send("POST", f"/files/{parent}?Type=file&Name={urllib.parse.quote(name)}", data)

    def write(self, item, data):
        return self._send("PUT", f"/files/{item}", data)

    def mkdir(self, parent, name):
        return self.call("POST", f"/files/{parent}?Type=directory&Name={urllib.parse.quote(name)}", b"")["data"]["id"]

    def patch(self, item, **attributes):
        body = json.dumps({"data": {"type": "io.cozy.files", "id": item, "attributes": attributes}})
        self.call("PATCH", f"/files/{item}", body, Content_Type="application/vnd.api+json")

    def trash(self, item):
        self.call("DELETE", f"/files/{item}")

    def restore(self, item):
        self.call("POST", f"/files/trash/{item}", b"")

    def get(self, item):
        a = self.call("GET", f"/files/{item}")["data"]["attributes"]
        return {**a, "trashed": a.get("trashed") or a["dir_id"] == TRASH}  # a folder has no such attribute

    def content(self, item):
        return self.call("GET", f"/files/download/{item}", raw=True)

    def ls(self, parent):
        """{name: id}"""
        found, page = {}, f"/files/{parent}?page%5Blimit%5D=1000"
        while page:
            answer = self.call("GET", page)
            found.update({i["attributes"]["name"]: i["id"] for i in answer.get("included") or []})
            page = (answer.get("links") or {}).get("next")
        return found


class Relay:
    """The network between this Mac and the server: the address of the spaces bears the port of this relay."""

    def __init__(self):
        self.up, self.links = True, set()
        self.listener = socket.create_server(("127.0.0.1", PORT))
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self):
        while True:
            near, _ = self.listener.accept()
            if not self.up:
                near.close()
                continue
            far = socket.create_connection(("127.0.0.1", PORT + 1))
            self.links |= {near, far}
            for a, b in ((near, far), (far, near)):
                threading.Thread(target=self._pipe, args=(a, b), daemon=True).start()

    def _pipe(self, a, b):
        with contextlib.suppress(OSError):
            while data := a.recv(65536):
                b.sendall(data)
        self._close({a, b})

    def _close(self, links):
        self.links -= links
        for link in links:
            with contextlib.suppress(OSError):
                link.shutdown(socket.SHUT_RDWR)
            link.close()

    def cut(self):
        self.up = False
        self._close(set(self.links))

    def back(self):
        self.up = True
