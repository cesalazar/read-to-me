#!/usr/bin/env python3
"""Test-only controlled synthesis adapter (never used in production).

Honors the same stdin job protocol, manifest schema, file layout, and
atomic writer pattern as scripts/kokoro_worker.py, but synthesizes short
silent PCM instantly and lets a test hold back the first chunk:

- RTT_TEST_SYNTH_RELEASE_FILE: if set, poll for this file before writing
  the first chunk (deterministic "release" of a delayed generation).
- RTT_TEST_SYNTH_DELAY_MS: fixed sleep before the first chunk instead.
- RTT_TEST_SYNTH_HOLD_FILE + RTT_TEST_SYNTH_HOLD_VOICES (comma list):
  for the listed voices, block after the FIRST chunk is written and
  reported until the hold file appears (a worker that is alive, has
  chunks, and is still backfilling — a voice activated early).
- RTT_TEST_SYNTH_PID_DIR: write <voice>.pid there at start, so a test can
  tell whether a particular voice's worker is alive.
- RTT_TEST_SYNTH_FAIL: exit non-zero without writing anything (simulates
  a worker that dies mid-reprocess; rtt.py must publish an honest
  terminal manifest error and mirror it into the pending block).

Supports the per-voice layout contract: "out_dir" (fallback "chunkDir"),
"relPrefix" for session-root-relative manifest paths, "start_chunk"
priority ordering (start_chunk..N first, then 1..start_chunk-1 backfill),
skip-existing reuse (wav present + manifest entry with the same chunk
number, text and speed), and one JSON progress line {"chunk", "done",
"total", "voice"} per processed priority-window chunk ("done" counts
contiguous chunks from start_chunk, "total" is the window size).

Only stdlib; runs under the engine venv interpreter like the real worker.
"""
import json
import os
import sys
import time
import wave

SAMPLE_RATE = 24000
CHUNK_FRAMES = SAMPLE_RATE // 4  # 0.25s of silence per chunk


def write_manifest(chunk_dir, manifest):
    tmp = os.path.join(chunk_dir, "manifest.json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(manifest, f)
    os.replace(tmp, os.path.join(chunk_dir, "manifest.json"))


def write_silence(path, frames):
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(b"\x00\x00" * frames)


def main():
    job = json.load(sys.stdin)

    release_file = os.environ.get("RTT_TEST_SYNTH_RELEASE_FILE")
    if release_file:
        deadline = time.monotonic() + 60
        while not os.path.exists(release_file):
            if time.monotonic() > deadline:
                print("test adapter: release file never appeared", file=sys.stderr)
                sys.exit(1)
            time.sleep(0.05)
    delay_ms = int(os.environ.get("RTT_TEST_SYNTH_DELAY_MS") or 0)
    if delay_ms:
        time.sleep(delay_ms / 1000)

    if os.environ.get("RTT_TEST_SYNTH_FAIL"):
        print("test adapter: simulated synthesis failure", file=sys.stderr)
        sys.exit(1)

    chunk_dir = job.get("out_dir") or job.get("chunkDir")
    os.makedirs(chunk_dir, exist_ok=True)
    rel_prefix = job.get("relPrefix") or ""
    voice = job.get("voice", "af_heart")
    pid_dir = os.environ.get("RTT_TEST_SYNTH_PID_DIR")
    if pid_dir:
        with open(os.path.join(pid_dir, voice + ".pid"), "w") as f:
            f.write(str(os.getpid()))
    hold_file = os.environ.get("RTT_TEST_SYNTH_HOLD_FILE")
    hold = bool(hold_file) and voice in os.environ.get(
        "RTT_TEST_SYNTH_HOLD_VOICES", "").split(",")
    speed = float(job.get("speed", 1.0))
    manifest = {"complete": False, "chunks": [],
                "voice": voice, "speed": speed}

    # Skip-existing: reuse chunks whose wav is already on disk with a
    # manifest entry of the same chunk number, text and speed — same rule
    # as the real worker.
    existing = {}
    try:
        with open(os.path.join(chunk_dir, "manifest.json"),
                  encoding="utf-8") as f:
            old = json.load(f)
        if old.get("speed") == speed:
            for entry in old.get("chunks", []):
                if isinstance(entry, dict) and entry.get("file"):
                    existing[os.path.basename(entry["file"])] = entry
    except (OSError, ValueError, TypeError, AttributeError):
        pass

    n_chunks = len(job["chunks"])
    start_chunk = int(job.get("start_chunk") or 1)
    start_chunk = max(1, min(start_chunk, n_chunks)) if n_chunks else 1
    order = list(range(start_chunk, n_chunks + 1)) + list(range(1, start_chunk))
    window = n_chunks - start_chunk + 1

    entries = {}
    written = 0
    done = 0
    for idx in order:
        chunk = job["chunks"][idx - 1]
        spoken = " ".join(chunk) if isinstance(chunk, list) else chunk
        if not spoken.strip():
            continue
        prior = existing.get(f"chunk_{idx:04d}.wav")
        prior_wav = None
        if prior is not None and prior.get("text") == spoken:
            prior_wav = os.path.join(chunk_dir, os.path.basename(prior["file"]))
        if prior_wav and os.path.isfile(prior_wav):
            entry = dict(prior)
            if entry.get("file"):
                entry["file"] = rel_prefix + os.path.basename(entry["file"])
            if entry.get("subs"):
                entry["subs"] = rel_prefix + os.path.basename(entry["subs"])
            entries[idx] = entry
            if idx >= start_chunk:
                done += 1
                print(json.dumps({"chunk": idx, "done": done,
                                  "total": window, "voice": voice}),
                      flush=True)
            continue
        name = f"chunk_{idx:04d}"
        write_silence(os.path.join(chunk_dir, name + ".wav"), CHUNK_FRAMES)
        entries[idx] = {
            "file": rel_prefix + name + ".wav",
            "subs": None,
            "text": spoken,
            "duration": round(CHUNK_FRAMES / SAMPLE_RATE, 3),
        }
        manifest["chunks"] = [entries[i] for i in sorted(entries)]
        write_manifest(chunk_dir, manifest)
        written += 1
        if idx >= start_chunk:
            done += 1
            print(json.dumps({"chunk": idx, "done": done,
                              "total": window, "voice": voice}),
                  flush=True)
        if hold and written == 1:
            while not os.path.exists(hold_file):
                time.sleep(0.05)

    manifest["chunks"] = [entries[i] for i in sorted(entries)]
    write_silence(os.path.join(chunk_dir, "full.wav"),
                  CHUNK_FRAMES * max(len(entries), 1))
    with open(os.path.join(chunk_dir, "full.vtt"), "w", encoding="utf-8") as f:
        f.write("WEBVTT\n\n")
    manifest["full"] = {
        "file": rel_prefix + "full.wav",
        "subs": rel_prefix + "full.vtt",
        "duration": round(CHUNK_FRAMES * max(len(entries), 1) / SAMPLE_RATE, 3),
    }
    manifest["complete"] = True
    write_manifest(chunk_dir, manifest)

    print(json.dumps({
        "loadS": 0.0, "synthS": 0.0,
        "audioSeconds": round(CHUNK_FRAMES * max(len(entries), 1) / SAMPLE_RATE, 2),
        "realtimeFactor": 0.0, "chunks": len(entries),
        "sampleRate": SAMPLE_RATE,
        "threads": int(job.get("threads") or 4),
        "voice": voice,
        "out": os.path.join(chunk_dir, "full.wav"),
    }))


if __name__ == "__main__":
    main()
