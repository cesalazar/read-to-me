#!/usr/bin/env python3
"""Test-only mock server for the voice-switch player spec.

Serves scripts/player.html plus an in-memory implementation of the pinned
voice-switch server contract:

  POST /session/<sid>/reprocess          {voice, start_chunk?} ->
                                         {reprocessing, voice, start_chunk}
  POST /session/<sid>/reprocess/cancel   -> {cancelled: true}
  POST /session/<sid>/activate           {voice} -> {active: voice}
  GET  /session/<sid>/manifest.json      active voice's manifest + pending
  GET  /session/<sid>/voices.json        {current, pending, voices[+lang,saved]}
  GET/POST /settings                     voice_prefs round-trip

Generation progress is driven deterministically by the spec through
POST /_control {done?, error?, complete?}; every mutating request is logged
and exposed via GET /_requests. Never used in production.
"""
import io
import json
import os
import re
import sys
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
PLAYER_HTML = os.path.join(HERE, "..", "scripts", "player.html")
SID = "voice-switch-fixture"

VOICES = [
    {"id": "af_heart", "name": "Heart", "gender": "female",
     "nationality": "American", "lang": "en-US", "saved": True},
    {"id": "af_bella", "name": "Bella", "gender": "female",
     "nationality": "American", "lang": "en-US", "saved": False},
    {"id": "af_nicole", "name": "Nicole", "gender": "female",
     "nationality": "American", "lang": "en-US", "saved": False},
    {"id": "bf_emma", "name": "Emma", "gender": "female",
     "nationality": "British", "lang": "en-GB", "saved": True},
    {"id": "am_adam", "name": "Adam", "gender": "male",
     "nationality": "American", "lang": "en-US", "saved": False},
]
VOICE_DURATIONS = {
    "af_heart": [6.0, 4.0, 4.0, 4.0],
    "af_bella": [5.0, 5.0, 5.0, 5.0],
    "af_nicole": [5.0, 5.0, 5.0, 5.0, 5.0, 5.0],
    "bf_emma": [2.0, 2.0, 2.0, 2.0],
    # faster than af_heart at every boundary past chunk 1
    "am_adam": [3.0, 3.0, 3.0, 3.0],
}

STATE = {
    "current": "af_heart",
    "pending": None,  # {voice, done, total, error, start_chunk}
    "settings": {"voice_prefs": {}},
    "requests": [],
    # chunk file naming: False = chunk_1.wav (legacy mock style),
    # True = chunk_0001.wav — the real server zero-pads, which the
    # player's boundary resolution must survive
    "padded": False,
    # voice -> set of delivered 1-based chunk indexes; a voice absent from
    # this dict is complete (all chunks served). After a reprocess the new
    # voice starts empty: the priority window lands as done advances, the
    # spec delivers earlier (backfill) chunks one at a time — mirroring how
    # rtt.py watch() inserts them positionally into the root manifest.
    "gen": {},
    # POST /_control {failActivate: true}: /activate answers 409 until cleared
    "failActivate": False,
    # POST /_control {catalogLabels: true}: voices.json carries the server
    # catalog's language labels (the real server always does)
    "catalogLabels": False,
}

_WAV_CACHE = {}


def wav_bytes(seconds):
    key = round(seconds, 3)
    if key not in _WAV_CACHE:
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(8000)
            w.writeframes(b"\x00\x00" * int(8000 * seconds))
        _WAV_CACHE[key] = buf.getvalue()
    return _WAV_CACHE[key]


def vtt_text(seconds):
    half = seconds / 2

    def ts(x):
        return "%02d:%02d:%06.3f" % (int(x // 3600), int((x % 3600) // 60), x % 60)

    return ("WEBVTT\n\n"
            + ts(0) + " --> " + ts(half) + "\nUnit one\n\n"
            + ts(half) + " --> " + ts(seconds) + "\nUnit two\n")


def chunk_plan(voice):
    prefix = "" if voice == "af_heart" else "voices/%s/" % voice
    name = "chunk_%04d" if STATE.get("padded") else "chunk_%d"
    return [(prefix + name % (i + 1) + ".wav",
             prefix + name % (i + 1) + ".vtt", d)
            for i, d in enumerate(VOICE_DURATIONS[voice])]


def manifest_for(voice):
    plan = chunk_plan(voice)
    gen = STATE["gen"].get(voice)
    if gen is None:
        served = list(range(1, len(plan) + 1))
    else:
        served = set(gen)
        pending = STATE["pending"]
        if pending and pending["voice"] == voice:
            served.update(range(pending["start_chunk"],
                                pending["start_chunk"] + pending["done"]))
        served = sorted(served)
    # "text" like the real worker's entries: the player estimates cues from
    # it until a chunk's subtitles are fetched (two units, as in vtt_text)
    chunks = [{"file": plan[i - 1][0], "subs": plan[i - 1][1],
               "text": "Unit one. Unit two.",
               "duration": plan[i - 1][2]} for i in served]
    return {"complete": STATE["pending"] is None, "chunks": chunks, "voice": voice,
            "speed": 1.0, "error": None, "pending": STATE["pending"]}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _send(self, body, content_type="application/json", status=200):
        if isinstance(body, str):
            body = body.encode()
        # HTTP Range support: Chromium refuses to seek media (currentTime
        # snaps back to 0) unless the server honors byte ranges
        range_header = self.headers.get("Range")
        if range_header and status == 200:
            m = re.fullmatch(r"bytes=(\d+)-(\d*)", range_header.strip())
            if m:
                start = int(m.group(1))
                end = int(m.group(2)) if m.group(2) else len(body) - 1
                end = min(end, len(body) - 1)
                if start <= end:
                    self.send_response(206)
                    self.send_header("Content-Type", content_type)
                    self.send_header("Content-Length", str(end - start + 1))
                    self.send_header("Content-Range",
                                     "bytes %d-%d/%d" % (start, end, len(body)))
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    self.wfile.write(body[start:end + 1])
                    return
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _json(self, payload, status=200):
        self._send(json.dumps(payload), "application/json", status)

    def _body(self):
        length = int(self.headers.get("Content-Length") or 0)
        if not length:
            return {}
        try:
            return json.loads(self.rfile.read(length))
        except Exception:
            return {}

    def _log(self, body=None):
        STATE["requests"].append({"method": self.command, "path": self.path,
                                  "body": body})

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/_requests":
            return self._json(STATE["requests"])
        if path == "/settings":
            return self._json(STATE["settings"])
        if path == "/session":
            return self._send(SID, "text/plain")
        if path == "/":
            with open(PLAYER_HTML, "rb") as f:
                return self._send(f.read(), "text/html; charset=utf-8")
        m = re.fullmatch(r"/session/([^/]+)(/.*)?", path)
        if not m or m.group(1) != SID:
            return self._json({"error": "not found"}, 404)
        rest = m.group(2) or "/"
        if rest in ("/", "/player.html"):
            with open(PLAYER_HTML, "rb") as f:
                return self._send(f.read(), "text/html; charset=utf-8")
        if rest == "/session":
            return self._send(SID, "text/plain")
        if rest == "/manifest.json":
            return self._json(manifest_for(STATE["current"]))
        if rest == "/voices.json":
            payload = {
                "current": STATE["current"],
                "pending": STATE["pending"]["voice"] if STATE["pending"] else None,
                "voices": VOICES,
                # two saved voices so the preserved-voices Clear rows render
                "storage": {"bytes_total": 3, "voices": [
                    {"voice": "af_heart", "bytes": 1, "complete": True},
                    {"voice": "bf_emma", "bytes": 2, "complete": True}]},
            }
            if STATE["catalogLabels"]:
                payload["languages"] = [
                    {"code": "en-us", "label": "American English"},
                    {"code": "en-gb", "label": "British English"}]
            return self._json(payload)
        if rest == "/text.json":
            return self._json({
                "units": ["Sentence one.", "Sentence two.",
                          "Sentence three.", "Sentence four.",
                          "Sentence five.", "Sentence six.",
                          "Sentence seven.", "Sentence eight."],
                "breaksAfter": [], "headings": [],
            })
        if rest == "/title":
            return self._send("Voice Switch Fixture", "text/plain")
        m = re.fullmatch(r"/subs/(.+\.vtt)", rest)
        if m:
            name = m.group(1)
            voice = name.split("/")[1] if name.startswith("voices/") else "af_heart"
            index = int(re.search(r"chunk_(\d+)\.vtt$", name).group(1)) - 1
            return self._send(vtt_text(VOICE_DURATIONS[voice][index]),
                              "text/vtt")
        m = re.fullmatch(r"/audio/(.+\.wav)", rest)
        if m:
            name = m.group(1)
            if name == "preview.wav":
                return self._send(wav_bytes(1.0), "audio/wav")
            voice = name.split("/")[1] if name.startswith("voices/") else "af_heart"
            index = int(re.search(r"chunk_(\d+)\.wav$", name).group(1)) - 1
            return self._send(wav_bytes(VOICE_DURATIONS[voice][index]),
                              "audio/wav")
        return self._json({"error": "not found"}, 404)

    def do_POST(self):
        path = self.path.split("?")[0]
        body = self._body()
        if path == "/_control":
            if "padded" in body:
                STATE["padded"] = bool(body["padded"])
            if "catalogLabels" in body:
                STATE["catalogLabels"] = bool(body["catalogLabels"])
            if "failActivate" in body:
                STATE["failActivate"] = bool(body["failActivate"])
            pending = STATE["pending"]
            if "done" in body and pending:
                pending["done"] = body["done"]
                # delivered chunks are permanent (the real server keeps the
                # per-voice manifest); without this a later re-switch would
                # see the previous voice reduced to its backfill set once
                # the pending block moved on
                STATE["gen"].setdefault(pending["voice"], set()).update(
                    range(pending["start_chunk"],
                          pending["start_chunk"] + body["done"]))
            if "error" in body and pending:
                pending["error"] = body["error"]
            if "backfill" in body and pending:
                STATE["gen"].setdefault(pending["voice"], set()).add(int(body["backfill"]))
            if body.get("complete"):
                if pending:
                    STATE["gen"][pending["voice"]] = set(
                        range(1, len(VOICE_DURATIONS[pending["voice"]]) + 1))
                STATE["pending"] = None
            return self._json({"ok": True})
        if path == "/voices/clear":
            # UNSCOPED clear = the launch session's: a player showing another
            # session must never reach this (logged so a test can tell)
            self._log(body)
            return self._json({"cleared": []})
        if path == "/settings":
            self._log(body)
            if "voice_prefs" in body:
                # merged like the real server (a stale map must not erase
                # other languages)
                STATE["settings"]["voice_prefs"].update(body["voice_prefs"])
            return self._json(STATE["settings"])
        m = re.fullmatch(r"/session/([^/]+)(/.*)", path)
        if not m or m.group(1) != SID:
            return self._json({"error": "not found"}, 404)
        rest = m.group(2)
        if rest == "/reprocess":
            self._log(body)
            voice = body.get("voice")
            if voice not in VOICE_DURATIONS:
                return self._json({"error": "unknown voice"})
            start = int(body.get("start_chunk") or 1)
            STATE["pending"] = {
                "voice": voice, "done": 0,
                "total": len(VOICE_DURATIONS[voice]) - start + 1,
                "error": None, "start_chunk": start,
            }
            STATE["gen"][voice] = set()
            return self._json({"reprocessing": True, "voice": voice,
                               "start_chunk": start})
        if rest == "/reprocess/cancel":
            self._log(body)
            STATE["pending"] = None
            return self._json({"cancelled": True})
        if rest == "/activate":
            self._log(body)
            voice = body.get("voice")
            if voice not in VOICE_DURATIONS:
                return self._json({"error": "unknown voice"})
            if STATE["failActivate"]:
                return self._json(
                    {"error": "voice has no synthesized audio yet"}, 409)
            STATE["current"] = voice
            return self._json({"active": voice})
        if rest == "/voices/clear":
            self._log(body)
            return self._json({"cleared": []})
        if rest == "/preview":
            return self._json({"file": "preview.wav"})
        self._log(body)
        return self._json({"error": "not found"}, 404)

    def do_PUT(self):
        self.do_POST()


def main():
    port = 0
    args = sys.argv[1:]
    for i, a in enumerate(args):
        if a == "--port":
            port = int(args[i + 1])
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print("ready on %d" % server.server_address[1], flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
