#!/usr/bin/env python3
"""Language smoke samples for the multilingual voice catalog.

Synthesizes one short native sentence per language with the FIRST curated
voice of that language (kokoro v1.0 voices) through the real worker in the
engine venv, writing <lang>_<voice>.wav files under /tmp/rtm-lang-smoke/.
Quality judgment is the user's — this only proves every catalog language
produces non-trivial audio and reports durations.

Usage: python3 scripts/smoke_langs.py
"""

import json
import os
import subprocess
import sys
import wave

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from rtt import kokoro_paths  # noqa: E402
from voices_catalog import VOICE_CATALOG  # noqa: E402

OUT_DIR = "/tmp/rtm-lang-smoke"

SENTENCES = {
    "en-us": "The quick brown fox jumps over the lazy dog.",
    "en-gb": "The quick brown fox jumps over the lazy dog.",
    "es": "El rápido zorro marrón salta sobre el perro perezoso.",
    "fr-fr": "Le renard brun rapide saute par-dessus le chien paresseux.",
    "hi": "तेज़ भूरी लोमड़ी आलसी कुत्ते के ऊपर कूदती है।",
    "it": "La rapida volpe marrone salta sopra il cane pigro.",
    "pt": "A rápida raposa marrom salta sobre o cão preguiçoso.",
    "cmn": "敏捷的棕色狐狸跳过了懒惰的狗。",
}


def first_voice_per_lang():
    seen = {}
    for vid, name, gender, nat, lang in VOICE_CATALOG:
        seen.setdefault(lang, (vid, name))
    return seen


def wav_duration(path):
    with wave.open(path, "rb") as w:
        return w.getnframes() / w.getframerate()


def main():
    p = kokoro_paths()
    worker = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                          "kokoro_worker.py")
    os.makedirs(OUT_DIR, exist_ok=True)
    voices = first_voice_per_lang()
    failures = []
    results = []
    for lang, sentence in SENTENCES.items():
        vid, name = voices[lang]
        out = os.path.join(OUT_DIR, f"{lang}_{vid}.wav")
        job = {
            "chunks": [sentence],
            "voice": vid,
            "lang": lang,
            "speed": 1.0,
            "threads": 2,
            "model": p["model"],
            "voices": p["voices"],
            "out": out,
        }
        print(f"[{lang}] {vid} ({name}): {sentence}", flush=True)
        res = subprocess.run(
            [p["python"], worker],
            input=json.dumps(job).encode(),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        if res.returncode != 0:
            print(f"  FAILED (exit {res.returncode}): "
                  f"{res.stderr.decode(errors='replace').strip()}", flush=True)
            failures.append(lang)
            continue
        size = os.path.getsize(out)
        dur = wav_duration(out)
        stats = json.loads(res.stdout.decode().strip().splitlines()[-1])
        flag = "ok" if size > 10 * 1024 else "TOO SMALL"
        print(f"  -> {out}  {size} bytes, {dur:.2f}s "
              f"(synth {stats['synthS']}s)  {flag}", flush=True)
        if size <= 10 * 1024:
            failures.append(lang)
        results.append((lang, vid, out, size, dur))
    print("\n== summary ==")
    for lang, vid, out, size, dur in results:
        print(f"{lang:6} {vid:12} {size:>9} bytes  {dur:6.2f}s  {out}")
    if failures:
        print(f"FAILURES: {', '.join(failures)}", file=sys.stderr)
        return 1
    print("all languages produced non-trivial audio")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
