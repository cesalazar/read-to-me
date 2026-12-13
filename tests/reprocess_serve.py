#!/usr/bin/env python3
"""Test-only bootstrap for the reprocess lifecycle regression.

Injects the controlled synthesis adapter (tests/synth-worker-adapter.py)
as the worker script via make_session_runtime's optional `worker`
dependency, then runs the REAL `rtt.py serve` CLI — actual HTTP server,
actual /reprocess route, real registered-session lookup and filesystem.
Never used in production.
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                "..", "scripts"))

import rtt  # noqa: E402

ADAPTER = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                       "synth-worker-adapter.py")

_real_make_session_runtime = rtt.make_session_runtime


def _make_session_runtime(session_dir, job, worker=None):
    return _real_make_session_runtime(session_dir, job, worker=ADAPTER)


rtt.make_session_runtime = _make_session_runtime

if __name__ == "__main__":
    # helpers.mjs already passes the full `serve <sessionDir> ...` argument
    # vector; forward it exactly once.
    sys.exit(rtt.main(sys.argv[1:]))
