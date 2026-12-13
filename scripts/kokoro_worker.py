#!/usr/bin/env python3
"""Kokoro synthesis worker for read-to-me.

Runs inside the skill's engine venv (kokoro-onnx installed there), so the
host Python needs nothing beyond the standard library. Reads a JSON job
from stdin:

    {"chunks": ["...", "..."], "voice": "af_heart", "speed": 1.0,
     "model": "/path/model.onnx", "voices": "/path/voices.bin",
     "out": "/path/out.wav", "threads": 4,
     "out_dir": "/path/session/voices/af_heart", "docPath": "/path/doc.md",
     "lang": "en-us", "relPrefix": "voices/af_heart/", "start_chunk": 1}

Modes:
- without "out_dir": synthesizes all chunks in-process, writes one WAV to
  "out", prints one JSON stats line (used by `rtt.py speak`).
- with "out_dir": STREAMING mode. Each chunk is written to
  out_dir/chunk_NNNN.wav as soon as it is synthesized, with real aligned
  subtitles in chunk_NNNN.vtt (via the rtt aligner; numpy is available in
  the venv). out_dir/manifest.json is atomically updated after each chunk
  so a player can queue parts while synthesis continues. At the end it
  writes full.wav (all chunks joined), full.vtt (subtitles aligned to
  the full file), and marks the manifest complete.

Streaming job extras:
- "lang": espeak language code passed straight to kokoro.create
  (default "en-us").
- "relPrefix": session-root-relative prefix (e.g. "voices/af_heart/")
  prepended to every file/subs path recorded in the manifest, so chunk
  URLs work from the session root.
- "start_chunk": 1-based priority window start. Chunks are synthesized
  start_chunk..N FIRST, then 1..start_chunk-1 as backfill, so a player
  can swap voices and start playback at the requested chunk while the
  rest catches up. A chunk whose WAV already exists in out_dir with a
  manifest entry for the SAME chunk number, text and speed is skipped,
  not re-synthesized — this makes rapid A→B→A voice switches cheap and
  resumes interrupted runs. One JSON progress line {"chunk", "done",
  "total", "voice"} is printed per processed priority-window chunk;
  "done" counts the contiguous chunks of the window [start_chunk,
  start_chunk+done-1] and "total" is the window size (N-start_chunk+1).

Civility: the onnxruntime session is built with bounded thread counts
(never all cores) and the worker runs at low scheduling priority, so
synthesis does not make the machine unresponsive.
"""

import json
import os
import sys
import time
import wave


def write_manifest(chunk_dir, manifest):
    tmp = os.path.join(chunk_dir, "manifest.json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False)
    os.replace(tmp, os.path.join(chunk_dir, "manifest.json"))


def write_wav(path, samples_f32, sr):
    import numpy as np

    pcm = np.clip(samples_f32, -1.0, 1.0)
    pcm16 = (pcm * 32767.0).astype("<i2")
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm16.tobytes())


def write_vtt(path, subs):
    def fmt(t):
        t = max(0.0, t)
        h = int(t // 3600)
        m = int(t % 3600 // 60)
        s = t % 60
        return f"{h:02d}:{m:02d}:{s:06.3f}"

    with open(path, "w", encoding="utf-8") as f:
        f.write("WEBVTT\n\n")
        for i, (st, en, text) in enumerate(subs, 1):
            f.write(f"{i}\n{fmt(st)} --> {fmt(en)}\n{text}\n\n")


def readalongs_alignment(doc_path, full_wav, scratch_dir):
    """Exact full-file alignment via readalongs (soundswallower, CPU).

    Aligns a digit-spelled copy of the document units; pairs the resulting
    sentence times (readalongs preserves line order) back onto the ORIGINAL
    unit texts for captions. Returns [] on any failure (caller falls back)."""
    try:
        import tempfile

        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        from rtt import doc_blocks, parse_srt_cues, spell_numbers

        units = doc_blocks(doc_path)["units"]
        with tempfile.TemporaryDirectory(dir=scratch_dir) as td:
            txt = os.path.join(td, "units.txt")
            with open(txt, "w", encoding="utf-8") as f:
                f.write("\n".join(spell_numbers(u) for u in units))
            from readalongs.api import align as ra_align

            base = os.path.join(td, "ra")
            status, exc, _ = ra_align(
                txt, full_wav, base, language=["eng"],
                output_formats=["srt"], save_temps=False, force=True,
            )
            if status != 0:
                print(f"readalongs error: {exc}", file=sys.stderr)
                return []
            srt_path = os.path.join(td, "ra", "ra_sentences.srt")
            cues = parse_srt_cues(srt_path)
            if len(cues) != len(units):
                print(f"readalongs sentence count {len(cues)} != units "
                      f"{len(units)}", file=sys.stderr)
                return []
            # pair readalongs times with our original unit texts, in order
            return [(c[0], c[1], u) for c, u in zip(cues, units)]
    except Exception as e:
        print(f"readalongs unavailable: {e}", file=sys.stderr)
        return []


def align_chunk_or_doc(text_path, wav_path):
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from rtt import align

    return align(text_path, wav_path)


def read_wav(path):
    import numpy as np

    with wave.open(path, "rb") as w:
        sr = w.getframerate()
        frames = w.getnframes()
        data = w.readframes(frames)
    samples = np.frombuffer(data, dtype="<i2").astype(np.float32) / 32767.0
    return samples, sr


def main():
    job = json.load(sys.stdin)
    import numpy as np
    import onnxruntime as rt
    from kokoro_onnx import Kokoro

    threads = int(job.get("threads") or 4)
    voice = job.get("voice", "af_heart")
    lang = job.get("lang") or "en-us"
    manifest = {"complete": False, "chunks": [],
                "voice": voice,
                "speed": float(job.get("speed", 1.0))}
    if hasattr(os, "nice"):
        try:
            os.nice(10)
        except OSError:
            pass

    t0 = time.perf_counter()
    opts = rt.SessionOptions()
    opts.intra_op_num_threads = threads
    opts.inter_op_num_threads = 1
    session = rt.InferenceSession(job["model"], opts, providers=["CPUExecutionProvider"])
    kokoro = Kokoro.from_session(session, job["voices"])
    load_s = time.perf_counter() - t0

    chunk_dir = job.get("out_dir") or job.get("chunkDir")
    rel_prefix = job.get("relPrefix") or ""
    if chunk_dir:
        os.makedirs(chunk_dir, exist_ok=True)

    # Priority window: start_chunk..N first, then 1..start_chunk-1 backfill.
    n_chunks = len(job["chunks"])
    start_chunk = int(job.get("start_chunk") or 1)
    start_chunk = max(1, min(start_chunk, n_chunks)) if n_chunks else 1
    order = list(range(start_chunk, n_chunks + 1)) + list(range(1, start_chunk))
    window = n_chunks - start_chunk + 1  # "total" of the progress lines

    # Existing manifest (same out_dir = same voice): a chunk whose wav
    # already exists with a matching entry is reused, not re-synthesized —
    # rapid A→B→A switches and interrupted resumes. Keyed by the chunk's
    # own file name (its number), then checked against text and speed: the
    # same text recurs in a document ('Examples'), so text alone is no
    # identity, and audio synthesized at another speed must not be mixed in.
    existing = {}
    if chunk_dir:
        try:
            with open(os.path.join(chunk_dir, "manifest.json"),
                      encoding="utf-8") as f:
                old = json.load(f)
            if old.get("speed") == manifest["speed"]:
                for entry in old.get("chunks", []):
                    if isinstance(entry, dict) and entry.get("file"):
                        existing[os.path.basename(entry["file"])] = entry
        except (OSError, ValueError, TypeError, AttributeError):
            pass

    def reusable(idx, spoken):
        """(entry, wav path) of a prior chunk that can be reused, or None."""
        prior = existing.get(f"chunk_{idx:04d}.wav")
        if prior is None or prior.get("text") != spoken:
            return None
        base = os.path.basename(prior.get("file") or "")
        wav = os.path.join(chunk_dir, base) if base else None
        if not (wav and os.path.isfile(wav)):
            return None
        entry = dict(prior)
        if entry.get("file"):
            entry["file"] = rel_prefix + os.path.basename(entry["file"])
        if entry.get("subs"):
            entry["subs"] = rel_prefix + os.path.basename(entry["subs"])
        return entry, wav

    parts = {}            # chunk index -> samples (positional rebuild)
    entries = {}          # chunk index -> manifest entry
    # Publish every reusable chunk up front: otherwise the first newly
    # synthesized chunk rewrites the manifest with only the entries seen so
    # far and the backfill range vanishes from what a player is served.
    if chunk_dir:
        for idx in order:
            c = job["chunks"][idx - 1]
            spoken = " ".join(c) if isinstance(c, list) else c
            hit = spoken.strip() and reusable(idx, spoken)
            if hit:
                entries[idx] = hit[0]
        if entries:
            manifest["chunks"] = [entries[i] for i in sorted(entries)]
            write_manifest(chunk_dir, manifest)
    synth_s = 0.0
    audio_s = 0.0
    sr = 24000
    done = 0              # contiguous processed chunks of the priority window
    for idx in order:
        chunk = job["chunks"][idx - 1]
        # chunks may be unit lists: space-join to synthesize, newline-join to
        # align (line boundaries preserve unit counts even without periods)
        if isinstance(chunk, list):
            spoken = " ".join(chunk)
            align_lines = "\n".join(chunk)
        else:
            spoken = chunk
            align_lines = chunk
        if not spoken.strip():
            continue
        hit = reusable(idx, spoken) if chunk_dir else None
        if hit:
            entry, prior_wav = hit
            audio, sr = read_wav(prior_wav)
            parts[idx] = audio
            entries[idx] = entry
            audio_s += len(audio) / sr
            if idx >= start_chunk:
                done += 1
                print(json.dumps({"chunk": idx, "done": done,
                                  "total": window, "voice": voice}),
                      flush=True)
            continue
        c0 = time.perf_counter()
        audio, sr = kokoro.create(
            spoken,
            voice=voice,
            speed=float(job.get("speed", 1.0)),
            lang=lang,
        )
        synth_s += time.perf_counter() - c0
        audio_s += len(audio) / sr
        parts[idx] = audio
        if chunk_dir:
            name = f"chunk_{idx:04d}"
            wav_path = os.path.join(chunk_dir, name + ".wav")
            write_wav(wav_path, audio, sr)
            # real per-chunk subtitles (chunk-relative times)
            subs = []
            try:
                txt_path = os.path.join(chunk_dir, name + ".txt")
                with open(txt_path, "w", encoding="utf-8") as f:
                    f.write(align_lines)
                subs = align_chunk_or_doc(txt_path, wav_path)
                os.remove(txt_path)
            except Exception as e:  # subtitles are optional; audio is not
                print(f"warning: chunk {idx} alignment failed: {e}", file=sys.stderr)
            vtt_name = name + ".vtt"
            write_vtt(os.path.join(chunk_dir, vtt_name), subs)
            entries[idx] = {
                "file": rel_prefix + name + ".wav",
                "subs": rel_prefix + vtt_name,
                "text": spoken,
                "duration": round(len(audio) / sr, 3),
            }
            manifest["chunks"] = [entries[i] for i in sorted(entries)]
            write_manifest(chunk_dir, manifest)
            if idx >= start_chunk:
                done += 1
                print(json.dumps({"chunk": idx, "done": done,
                                  "total": window, "voice": voice}),
                      flush=True)

    ordered_parts = [parts[i] for i in sorted(parts)]
    if chunk_dir:
        # full audio + aligned subtitles for the completed file
        full_path = os.path.join(chunk_dir, "full.wav")
        merged = (np.concatenate(ordered_parts) if ordered_parts
                  else np.zeros(0, dtype=np.float32))
        write_wav(full_path, merged, sr)
        vtt_path = os.path.join(chunk_dir, "full.vtt")
        subs = []
        doc_path = job.get("docPath")
        if doc_path and os.path.isfile(doc_path):
            subs = readalongs_alignment(doc_path, full_path, chunk_dir)
            if not subs:
                print("warning: readalongs alignment failed; "
                      "falling back to pause-snap aligner", file=sys.stderr)
                try:
                    subs = align_chunk_or_doc(doc_path, full_path)
                except Exception as e:
                    print(f"warning: full alignment failed: {e}", file=sys.stderr)
        write_vtt(vtt_path, subs)
        manifest["chunks"] = [entries[i] for i in sorted(entries)]
        manifest["full"] = {
            "file": rel_prefix + "full.wav",
            "subs": rel_prefix + "full.vtt",
            "duration": round(audio_s, 3),
        }
        manifest["complete"] = True
        write_manifest(chunk_dir, manifest)
        out_summary = full_path
    else:
        write_wav(job["out"], np.concatenate(ordered_parts) if ordered_parts
                  else np.zeros(0), sr)
        out_summary = job["out"]

    print(
        json.dumps(
            {
                "loadS": round(load_s, 2),
                "synthS": round(synth_s, 1),
                "audioSeconds": round(audio_s, 2),
                "realtimeFactor": round(audio_s / synth_s, 3) if synth_s else 0.0,
                "chunks": len(ordered_parts),
                "sampleRate": sr,
                "threads": threads,
                "voice": voice,
                "out": out_summary,
            }
        )
    )


if __name__ == "__main__":
    main()
