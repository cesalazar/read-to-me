#!/usr/bin/env python3
"""Live-partial transcription worker for read-to-me (persistent, line protocol).

Runs inside the skill's engine venv. Started once with `--serve` and kept
alive by rtt.py. Streaming model: NVIDIA Nemotron 3.5 ASR (int8) through
sherpa-onnx OnlineRecognizer. Its text is only a provisional preview; the
Whisper worker produces the final transcript. One JSON request per stdin line:

    {"op": "feed", "sid": "abc", "pcm": "<base64 int16le mono>", "rate": 48000,
     "language": "" | "es" | ..., "encoder": "...", "decoder": "...",
     "joiner": "...", "tokens": "...", "threads": 2}
    {"op": "end", "sid": "abc"}

and one JSON line back: {"partial": "..."} / {"ok": true} / {"error": "..."}.
"feed" appends audio to the session's stream and returns the text so far; "end"
drops the stream so the next phrase starts clean. Exits on stdin EOF.
"""
import base64
import json
import os
import sys

MAX_STREAMS = 2
LEAD_SILENCE_S = 0.5  # the model drops the first word of an abrupt start


def main():
    reply, sys.stdout = sys.stdout, sys.stderr  # library prints must not corrupt the JSON line protocol
    import numpy as np
    import sherpa_onnx

    if hasattr(os, "nice"):
        try:
            os.nice(10)
        except OSError:
            pass
    recognizer = None
    streams = {}  # sid -> OnlineStream, oldest first

    for line in sys.stdin:
        try:
            job = json.loads(line)
            sid = job["sid"]
            if job["op"] == "end":
                streams.pop(sid, None)
                out = {"ok": True}
            else:
                if recognizer is None:
                    recognizer = sherpa_onnx.OnlineRecognizer.from_transducer(
                        tokens=job["tokens"], encoder=job["encoder"], decoder=job["decoder"],
                        joiner=job["joiner"], num_threads=int(job.get("threads") or 2),
                        decoding_method="greedy_search")
                stream = streams.get(sid)
                if stream is None:
                    while len(streams) >= MAX_STREAMS:
                        streams.pop(next(iter(streams)))
                    stream = streams[sid] = recognizer.create_stream()
                    stream.set_option("language", job.get("language") or "auto")
                    stream.accept_waveform(16000, np.zeros(int(16000 * LEAD_SILENCE_S), np.float32))
                pcm = np.frombuffer(base64.b64decode(job["pcm"]), dtype="<i2")
                stream.accept_waveform(int(job["rate"]), pcm.astype(np.float32) / 32768.0)
                while recognizer.is_ready(stream):
                    recognizer.decode_stream(stream)
                out = {"partial": recognizer.get_result(stream).strip()}
        except Exception as e:  # one bad request must not kill the loaded model
            out = {"error": f"{type(e).__name__}: {e}"}
        print(json.dumps(out), file=reply, flush=True)


if __name__ == "__main__":
    if "--serve" not in sys.argv:
        raise SystemExit("usage: stt_stream_worker.py --serve  (JSON job per stdin line)")
    main()
