#!/usr/bin/env python3
"""Test-only bootstrap for the voice-switch settings slice.

Injects the controlled synthesis adapter (tests/synth-worker-adapter.py)
as the worker script (via make_session_runtime's optional `worker`
dependency) AND replaces the reply-audio synthesizer with a fake that
writes a tiny valid RIFF/WAVE and logs every {text, voice} synthesis as
a JSON line to RTT_TEST_REPLY_SYNTH_LOG (when set). Then runs the REAL
`rtt.py serve` CLI — actual HTTP server, actual /activate and
/voices/clear routes, real reply artifact store. Never used in
production.
"""
import json
import os
import sys
import wave

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                "..", "scripts"))

import rtt  # noqa: E402

ADAPTER = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                       "synth-worker-adapter.py")

_real_make_session_runtime = rtt.make_session_runtime


def _make_session_runtime(session_dir, job, worker=None):
    return _real_make_session_runtime(session_dir, job, worker=ADAPTER)


rtt.make_session_runtime = _make_session_runtime

_REPLY_SYNTH_LOG = os.environ.get("RTT_TEST_REPLY_SYNTH_LOG")


def _fake_reply_synthesizer(threads=2):
    """Deterministic stand-in for Kokoro reply synthesis: a 0.1s silent
    WAV (passes the store's RIFF validation) plus a JSON log line the
    test can poll to observe exactly which (text, voice) pairs were
    generated, and when nothing was generated at all."""

    def synthesize(text, voice, output_path):
        if _REPLY_SYNTH_LOG:
            with open(_REPLY_SYNTH_LOG, "a", encoding="utf-8") as fh:
                fh.write(json.dumps({"text": text, "voice": voice}) + "\n")
        with wave.open(output_path, "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(24000)
            wav.writeframes(b"\x00\x00" * 2400)

    return synthesize


rtt.make_reply_synthesizer = _fake_reply_synthesizer

if __name__ == "__main__":
    # helpers.mjs already passes the full `serve <sessionDir> ...` argument
    # vector; forward it exactly once.
    sys.exit(rtt.main(sys.argv[1:]))
