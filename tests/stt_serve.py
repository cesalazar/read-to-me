#!/usr/bin/env python3
"""Test-only bootstrap for the /transcribe route.

Replaces the engine-venv transcriber with a deterministic fake via
rtt.make_transcriber, then runs the REAL `rtt.py serve` CLI. Never used in
production.
"""
import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                "..", "scripts"))

import rtt  # noqa: E402


def _make_transcriber():
    calls = {"n": 0}

    def transcribe(wav_bytes, language=None, task="transcribe"):
        calls["n"] += 1
        time.sleep(float(os.environ.get("STT_FAKE_DELAY") or 0))  # slow Whisper: live preview stays visible
        if os.environ.get("STT_FAKE_FAIL") or (os.environ.get("STT_FAKE_FAIL_FIRST") and calls["n"] == 1):  # engine down: 503
            raise RuntimeError("engine boom")
        first = os.environ.get("STT_FAKE_FIRST")  # e.g. a Whisper sound annotation
        if calls["n"] == 1 and first:
            return {"text": first, "language": "en"}
        fixed = os.environ.get("STT_FAKE_TEXT")  # every phrase says exactly this
        if fixed:
            return {"text": fixed, "language": "en"}
        word = "translation" if task == "translate" else "transcript"
        return {"text": f"fake {word} ({len(wav_bytes)} bytes)",
                "language": language or "en"}
    return transcribe


def _make_stream_transcriber():
    seen = {}  # sid -> bytes fed since the last end

    def stream(sid, pcm, rate=16000, language=None):
        if os.environ.get("STT_LIVE_OFF"):  # model not installed
            raise RuntimeError("live dictation not set up")
        if pcm is None:
            seen.pop(sid, None)
            return {"ok": True}
        seen[sid] = seen.get(sid, 0) + len(pcm)
        # double space on purpose: the page normalizes whitespace
        return {"partial": f"live  {seen[sid]} bytes @{rate} {language or 'auto'}"}
    return stream


rtt.make_transcriber = _make_transcriber
rtt.stt_ready = lambda: not os.environ.get("STT_OFF")                 # dictation not installed
rtt.stt_live_ready = lambda: not os.environ.get("STT_LIVE_OFF")       # live model not installed
rtt.make_stream_transcriber = _make_stream_transcriber

if __name__ == "__main__":
    sys.exit(rtt.main(sys.argv[1:]))
