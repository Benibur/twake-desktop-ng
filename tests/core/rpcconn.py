#!/usr/bin/env python3
"""One persistent JSON-RPC connection to twake-sync (stdlib only), for the edit-lock tests:
the lock belongs to the connection that took it, so it must stay open between calls.
Usage: rpcconn.py <socket>   then one line per request on stdin: <method> [<json params>];
each response is printed on one line. EOF closes the connection."""
import json
import socket
import sys

s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect(sys.argv[1])
f = s.makefile("rwb")
n = 0
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    method, _, params = line.partition(" ")
    n += 1
    req = {"jsonrpc": "2.0", "id": n, "method": method, "params": json.loads(params or "{}")}
    f.write((json.dumps(req) + "\n").encode())
    f.flush()
    print(f.readline().decode().strip(), flush=True)
s.close()
