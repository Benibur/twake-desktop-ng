"""Fake Twake server for the Finder trial (loopback only): feed, downloads, writes, scripted changes and outages."""
import base64, hashlib, json, re, socket, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

PORT, ROOT, TRASH, TOKEN = int(sys.argv[1]), "io.cozy.files.root-dir", "io.cozy.files.trash-dir", "probe-token"
N_DIRS, N_FILES, N_BIGDIR, BIG = 5000, 85000, 10000, 300 * 1024 * 1024
docs, latest, order, bodies = {}, {}, [], {}
lock, stats, state = threading.RLock(), {"downloads": 0, "feed_pages": 0, "writes": 0}, {"until": 0.0, "srv": None, "n": 0}

def b64md5(b): return base64.b64encode(hashlib.md5(b).digest()).decode()
def body(i): return bodies[i] if i in bodies else (f"contenu de {i}\n" * 30).encode()
def put(i, doc, rev=None):
    n = int(latest[i][1].split("-")[0]) if i in latest else 0
    docs[i] = doc; latest[i] = (len(order), rev or f"{n + 1}-{n + 1:x}"); order.append(i)
def file_doc(name, parent, size, md5):
    return {"type": "file", "name": name, "dir_id": parent, "size": str(size), "md5sum": md5, "mime": "text/plain", "trashed": False,
            "executable": False, "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
def path_of(i): return "" if i == ROOT else docs[i]["path"]
def dir_doc(name, parent): return {"type": "directory", "name": name, "dir_id": parent, "path": f"{path_of(parent)}/{name}", "updated_at": "2026-12-01T10:00:00Z"}
def api(i): return {"data": {"type": "io.cozy.files", "id": i, "meta": {"rev": latest[i][1]}, "attributes": docs[i]}}

for k in range(N_DIRS): put(f"d{k}", dir_doc(f"Dossier {k}", ROOT if k < 20 else f"d{(k - 20) // 10}"))
put("dbig", dir_doc("10000 fichiers", ROOT))
for k in range(N_FILES + N_BIGDIR):
    b = body(f"f{k}"); put(f"f{k}", file_doc(f"Résumé {k}.txt", f"d{k % N_DIRS}" if k < N_FILES else "dbig", len(b), b64md5(b)))
h = hashlib.md5()
for _ in range(BIG // 65536): h.update(b"\0" * 65536)
put("fbig", file_doc("Gros fichier.bin", ROOT, BIG, base64.b64encode(h.digest()).decode()))

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def answer(self, o, code=200):
        b = json.dumps(o).encode()
        self.send_response(code); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(b)))
        self.end_headers(); self.wfile.write(b)
    def content(self): return self.rfile.read(int(self.headers.get("Content-Length") or 0))
    def ready(self):
        if time.time() < state["until"]:
            self.close_connection = True
            try: self.connection.shutdown(socket.SHUT_RDWR)
            except OSError: pass
            return False
        if not self.path.startswith("/_probe/") and self.headers.get("Authorization") != f"Bearer {TOKEN}":
            self.answer({"error": "unauthorized"}, 401); return False
        return True
    def do_GET(self):
        if not self.ready(): return
        u = urlparse(self.path); q = parse_qs(u.query)
        if u.path == "/_probe/stats": return self.answer({**stats, "items": sum(1 for d in docs.values() if d)})
        if u.path == "/_probe/find":
            return self.answer([{"id": i, "parent": d["dir_id"], "trashed": d.get("trashed", False), "rev": latest[i][1],
                                 "text": body(i)[:80].decode("utf-8", "replace") if d["type"] == "file" and i != "fbig" else None}
                                for i, d in list(docs.items()) if d and d["name"] == q["name"][0]])
        if u.path == "/files/_changes":
            since, limit = int(q["since"][0]), int(q["limit"][0])
            with lock:
                stats["feed_pages"] += 1; rows, n = [], since
                while n < len(order) and len(rows) < limit:
                    i = order[n]; n += 1
                    if latest[i][0] != n - 1: continue
                    r = {"id": i, "seq": str(n), "changes": [{"rev": latest[i][1]}]}
                    r.update({"deleted": True, "doc": {"_deleted": True}} if docs[i] is None else {"doc": docs[i]}); rows.append(r)
                pending = sum(1 for m in range(n, len(order)) if latest[order[m]][0] == m)
            return self.answer({"last_seq": str(n), "pending": pending, "results": rows})
        m = re.fullmatch(r"/files/download/([\w.-]+)", u.path)
        if m and docs.get(m[1]):
            with lock: stats["downloads"] += 1
            self.send_response(200); self.send_header("Content-Length", docs[m[1]]["size"]); self.end_headers()
            if m[1] == "fbig":
                for _ in range(BIG // 65536): self.wfile.write(b"\0" * 65536)
            else: self.wfile.write(body(m[1]))
            return
        self.answer({"error": "not found"}, 404)
    def do_POST(self):
        data = self.content()
        if not self.ready(): return
        u = urlparse(self.path); q = parse_qs(u.query, keep_blank_values=True)
        m = re.fullmatch(r"/_probe/mutate/(\d+)/(\d+)/(\d+)", u.path)
        if m:
            first, ren, dele = (int(x) for x in m.groups())
            with lock:
                for k in range(first, first + ren): put(f"f{k}", {**docs[f"f{k}"], "name": f"Renommé {k}.txt"})
                for k in range(first + ren, first + ren + dele): put(f"f{k}", None)
            return self.answer({"renamed": ren, "deleted": dele})
        m = re.fullmatch(r"/_probe/offline/(\d+)", u.path)
        if m:
            self.answer({"offline": int(m[1])}); state["until"] = time.time() + int(m[1])
            return threading.Thread(target=state["srv"].shutdown).start()
        m = re.fullmatch(r"/files/([\w.-]+)", u.path)
        if m and (m[1] == ROOT or docs.get(m[1])):
            name = q["Name"][0]
            with lock:
                if any(d and not d.get("trashed") and d["dir_id"] == m[1] and d["name"] == name for d in docs.values()):
                    return self.answer({"errors": [{"status": "409", "title": "Conflict"}]}, 409)
                state["n"] += 1; stats["writes"] += 1; i = f"n{state['n']}"
                if q["Type"][0] == "directory": put(i, dir_doc(name, m[1]))
                else:
                    if self.headers.get("Content-MD5") not in (None, b64md5(data)): return self.answer({"errors": [{"status": "412"}]}, 412)
                    bodies[i] = data; put(i, file_doc(name, m[1], len(data), b64md5(data)))
                return self.answer(api(i), 201)
        self.answer({"error": "not found"}, 404)
    def change(self, f):
        data = self.content()
        if not self.ready(): return
        i = self.path.split("?")[0].rsplit("/", 1)[1]
        with lock:
            if not docs.get(i): return self.answer({"error": "not found"}, 404)
            if self.headers.get("If-Match") not in (None, latest[i][1]): return self.answer({"errors": [{"status": "412"}]}, 412)
            stats["writes"] += 1; f(i, data); self.answer(api(i))
    def do_PUT(self):
        def f(i, data): bodies[i] = data; put(i, {**docs[i], "size": str(len(data)), "md5sum": b64md5(data)})
        self.change(f)
    def do_PATCH(self):
        def f(i, data): put(i, {**docs[i], **{k: v for k, v in json.loads(data)["data"]["attributes"].items() if v is not None}})
        self.change(f)
    def do_DELETE(self): self.change(lambda i, _: put(i, {**docs[i], "trashed": True, "dir_id": TRASH}))

while True:
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), H); srv.daemon_threads = True; state["srv"] = srv
    print("listening", flush=True); srv.serve_forever(); srv.server_close()
    print("offline", flush=True); time.sleep(max(0, state["until"] - time.time()))
