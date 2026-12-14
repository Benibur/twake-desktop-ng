#!/usr/bin/env python3
"""Resource usage of a running process (pid, or exact name: oldest match of pgrep -x): JSON on stdout.
{"pid", "rss_kb", "hwm_kb", "user_s", "sys_s", "threads"}. Stdlib only, Linux /proc.
Usage: proc_stats.py <pid|name>
"""
import json
import os
import subprocess
import sys

arg = sys.argv[1]
pid = int(arg) if arg.isdigit() else int(subprocess.check_output(["pgrep", "-o", "-x", arg]).split()[0])
status = dict(line.split(":", 1) for line in open(f"/proc/{pid}/status") if ":" in line)
kb = lambda k: int(status[k].split()[0])
stat = open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()
tck = os.sysconf("SC_CLK_TCK")
print(json.dumps({"pid": pid, "rss_kb": kb("VmRSS"), "hwm_kb": kb("VmHWM"),
                  "user_s": int(stat[11]) / tck, "sys_s": int(stat[12]) / tck,
                  "threads": int(status["Threads"].strip())}))
