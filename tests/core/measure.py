#!/usr/bin/env python3
"""Runs a command, then prints its cost on a last line "MEASURE {json}" (stdlib only).
Usage: measure.py <cmd> [args...]
-> MEASURE {"wall_s", "user_s", "sys_s", "max_rss_kb", "rc"}
"""
import json
import resource
import subprocess
import sys
import time

t0 = time.monotonic()
rc = subprocess.call(sys.argv[1:])
wall = time.monotonic() - t0
ru = resource.getrusage(resource.RUSAGE_CHILDREN)
print("MEASURE " + json.dumps({"wall_s": round(wall, 3), "user_s": round(ru.ru_utime, 3),
                               "sys_s": round(ru.ru_stime, 3), "max_rss_kb": ru.ru_maxrss, "rc": rc}))
sys.exit(rc)
