#!/usr/bin/env python3
"""Test-only stand-in for scripts/stt_worker.py --serve (same line protocol):
one JSON request per stdin line, one JSON response per stdout line. Reports
its pid and a per-process call counter so tests can prove process reuse."""
import base64
import json
import os
import sys
import time

n = 0
for line in sys.stdin:
    job = json.loads(line)
    n += 1
    if job.get("op") == "feed":  # stt_stream_worker.py protocol
        print(json.dumps({"partial": f"{len(base64.b64decode(job['pcm']))}:{job['rate']}:"
                                     f"{job['language']}:{job['threads']}"}), flush=True)
        continue
    if job.get("op") == "end":
        print(json.dumps({"ok": True, "sid": job["sid"]}), flush=True)
        continue
    if job.get("language") == "boom":
        print(json.dumps({"error": "decode exploded"}), flush=True)
        continue
    if job.get("language") == "hang":
        time.sleep(3600)
    if job.get("language") == "noise":  # a library printing to stdout, then the real reply
        print("loading model...", flush=True)
    print(json.dumps({"text": f"pid={os.getpid()} call={n} task={job.get('task')}",
                      "language": job.get("language") or "en"}), flush=True)
