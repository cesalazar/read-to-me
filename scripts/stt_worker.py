#!/usr/bin/env python3
"""Whisper transcription worker for read-to-me (persistent, line protocol).

Runs inside the skill's engine venv (sherpa-onnx installed there). Started
once with `--serve` and kept alive by rtt.py so the model stays loaded.
Reads one JSON job per stdin line:

    {"wav": "/path/in.wav", "encoder": "...", "decoder": "...",
     "tokens": "...", "language": "" | "es" | ..., "task": "transcribe" |
     "translate", "threads": 4}

and answers one JSON line per job:

    {"text": "...", "language": "en", "decodeS": 1.2}   or   {"error": "..."}

An empty "language" auto-detects the spoken language; task "translate"
outputs English text whatever language was spoken (Whisper's own mode). Input may be any rate (sherpa resamples)
but must be 16-bit PCM; extra channels are dropped. Exits on stdin EOF.
"""
import json
import os
import sys
import time
import wave

MAX_RECOGNIZERS = 2  # per (language, task); ~240MB RAM each after the first


def read_samples(path):
    import numpy as np

    with wave.open(path, "rb") as w:
        if w.getsampwidth() != 2:
            raise ValueError("WAV must be 16-bit PCM")
        rate, channels = w.getframerate(), w.getnchannels()
        pcm = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2")
    return rate, pcm[::channels].astype(np.float32) / 32768.0


def main():
    reply, sys.stdout = sys.stdout, sys.stderr  # library prints must not corrupt the JSON line protocol
    import sherpa_onnx

    if hasattr(os, "nice"):
        try:
            os.nice(10)
        except OSError:
            pass
    recognizers = {}  # (language, task) -> OfflineRecognizer, oldest first

    def recognizer(job):
        key = (job.get("language") or "", job.get("task") or "transcribe")
        if key not in recognizers:
            while len(recognizers) >= MAX_RECOGNIZERS:
                recognizers.pop(next(iter(recognizers)))
            recognizers[key] = sherpa_onnx.OfflineRecognizer.from_whisper(
                encoder=job["encoder"], decoder=job["decoder"], tokens=job["tokens"],
                language=key[0], task=key[1], num_threads=int(job.get("threads") or 4))
        return recognizers[key]

    for line in sys.stdin:
        try:
            job = json.loads(line)
            rate, samples = read_samples(job["wav"])
            rec = recognizer(job)
            stream = rec.create_stream()
            stream.accept_waveform(rate, samples)
            t0 = time.perf_counter()
            rec.decode_stream(stream)
            out = {"text": stream.result.text.strip(), "language": stream.result.lang,
                   "decodeS": round(time.perf_counter() - t0, 2)}
        except Exception as e:  # one bad request must not kill the loaded model
            out = {"error": f"{type(e).__name__}: {e}"}
        print(json.dumps(out), file=reply, flush=True)


if __name__ == "__main__":
    if "--serve" not in sys.argv:
        raise SystemExit("usage: stt_worker.py --serve  (JSON job per stdin line)")
    main()
