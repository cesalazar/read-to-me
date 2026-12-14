#!/usr/bin/env python3
"""read-to-me tooling.

Portable helper for the "read to me" skill:
- speak:  speak a text/markdown file to a WAV (engine layer: kokoro, macOS say,
  Windows System.Speech; auto-detection with announced fallbacks)
- status: what is installed, missing tools, and where files live
- setup:  one-time install of the Kokoro voice, dictation and live preview
- trim:  cap long pauses in a spoken-audio WAV (ffmpeg silenceremove)
- srt:   align a source text file to a synthesized WAV and write subtitles
- play:  launch a player (mpv, then vlc) with subtitles and scrub controls
- config: read/write the skill's JSON config

Python 3.9+, standard library only. numpy is used for faster alignment when
available; without it, alignment falls back to a slower pure-Python scan.
Works on Linux, macOS and Windows: no POSIX-only assumptions.
"""

import argparse
import array
import contextlib
import glob
import time
import json
import os
import re
import shutil
import subprocess
import sys
import wave
import project_store

DEFAULTS = {
    "speed": 1.0,        # engine speaking rate (passed to the TTS engine)
    "voice": None,       # engine-specific voice id, null = engine default
    "pause_cap_s": 0.35, # trim pauses longer than this many seconds; 0/null disables trim
    "subtitles": True,   # generate and load an .srt alongside the audio
    "output_dir": None,  # durable output folder; null = scratch/temp (ask the user)
    "player": None,      # preferred player executable; null = autodetect (mpv, vlc)
    "threads": 4,        # kokoro inference threads; more = faster, hungrier CPU
    "engine": "auto",    # TTS engine: auto | kokoro | macos-say | win-tts
    # player preferences (synced from the UI; agents edit via `config set`)
    "font": "sans",      # sans | serif
    "theme": "system",   # system | light | dark
    "width": "s",        # s | m | l
    "highlight": True,   # karaoke highlight on/off
    "rate": 1.0,         # playback rate on the EXISTING audio (0.5-2.5, no re-synthesis)
    "autostart": False,  # start playing automatically once ~5s is processed
    "bookmark_menu": True,  # hover bookmark control above the active sentence
    "scrub_match_playback_speed": True,  # relative ±10s scrubs scale with playback rate
    "reply_audio_auto_read": False,  # auto-read latest unread reply when opening a thread
    "reply_audio_save": True,   # retain reply audio after successful playback
    # voice switching: DELETE the outgoing voice's audio when a switch
    # LANDS (default off = preserve everything; an explicit destructive
    # opt-in — deletion never happens at request time, on cancel, or by
    # toggling alone)
    "delete_voice_audio_on_switch": False,
    # voice switching: also regenerate missing reply audio in the new voice
    "reprocess_replies": False,
    "voice_prefs": {},   # per-language voice memory {espeak lang code: voice id}
    "dictation_send_phrase": "okay, send",  # spoken phrase ending a dictated phrase submits the comment; "" disables
}


# ---------------------------------------------------------------- config ----

def user_dir(kind):
    """The OS's per-user `config` or `data` folder for read-to-me."""
    if sys.platform == "win32":
        env, default = {"config": ("APPDATA", "~/AppData/Roaming"),
                        "data": ("LOCALAPPDATA", "~/AppData/Local")}[kind]
    elif sys.platform == "darwin":
        env, default = None, "~/Library/Application Support"
    else:
        env, default = {"config": ("XDG_CONFIG_HOME", "~/.config"),
                        "data": ("XDG_DATA_HOME", "~/.local/share")}[kind]
    base = (os.environ.get(env) if env else None) or os.path.expanduser(default)
    return os.path.join(base, "read-to-me")


def config_path():
    return os.environ.get("RTT_CONFIG") or os.path.join(user_dir("config"), "config.json")


def write_config(path, data, **dump_args):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, **dump_args)
        f.write("\n")


def load_config():
    cfg = dict(DEFAULTS)
    path = config_path()
    if os.path.isfile(path):
        try:
            with open(path, encoding="utf-8") as f:
                user = json.load(f)
            if isinstance(user, dict):
                cfg.update({k: v for k, v in user.items() if k in DEFAULTS})
                # one-time migration of the inverted retention toggle:
                # "keep previous voice audio" (default on) became "delete
                # previous voice audio on switch" (default off)
                if "preserve_voice_audio" in user:
                    if ("delete_voice_audio_on_switch" not in user and
                            isinstance(user.get("preserve_voice_audio"), bool)):
                        cfg["delete_voice_audio_on_switch"] = \
                            not user["preserve_voice_audio"]
                    migrated = {k: v for k, v in user.items()
                                if k != "preserve_voice_audio"}
                    migrated["delete_voice_audio_on_switch"] = \
                        cfg["delete_voice_audio_on_switch"]
                    try:
                        with open(path, "w", encoding="utf-8") as f:
                            json.dump(migrated, f, indent=2, sort_keys=True)
                            f.write("\n")
                    except OSError as e:
                        print(f"warning: could not migrate {path}: {e}",
                              file=sys.stderr)
        except (OSError, ValueError) as e:
            print(f"warning: could not read {path}: {e}", file=sys.stderr)
    return cfg


ENUM_KEYS = {
    "engine": ("auto", "kokoro", "macos-say", "win-tts"),
    "font": ("sans", "serif"),
    "theme": ("system", "light", "dark"),
    "width": ("s", "m", "l"),
}
BOOL_KEYS = ("subtitles", "highlight", "autostart", "bookmark_menu",
             "scrub_match_playback_speed", "reply_audio_auto_read",
             "reply_audio_save", "delete_voice_audio_on_switch",
             "reprocess_replies")
RANGE_KEYS = {"rate": (0.5, 2.5), "speed": (0.25, 3.0)}
MAX_STREAM_CHUNK_BYTES = 1024 * 1024  # one live chunk is ~0.2 s
# 25 s phrase (the page's cap) of 16-bit mono at the highest rate /transcribe/stream
# accepts (384 kHz) is ~19 MB; the page sends WAV at the AudioContext rate.
MAX_TRANSCRIBE_BYTES = 24 * 1024 * 1024
UI_KEYS = ("font", "theme", "width", "highlight", "rate",
           "autostart", "bookmark_menu", "scrub_match_playback_speed",
           "voice", "speed", "reply_audio_auto_read", "reply_audio_save",
           "delete_voice_audio_on_switch", "reprocess_replies",
           "voice_prefs",
           "dictation_send_phrase")


def save_config_key(key, value):
    """Validate and persist one config key. Raises ValueError on bad input."""
    if key in ENUM_KEYS and value not in ENUM_KEYS[key]:
        raise ValueError(f"{key} must be one of {', '.join(ENUM_KEYS[key])}")
    if key in BOOL_KEYS and not isinstance(value, bool):
        raise ValueError(f"{key} must be true or false")
    if key == "dictation_send_phrase" and (not isinstance(value, str) or len(value) > 60):
        raise ValueError(f"{key} must be text of at most 60 characters")
    if key in RANGE_KEYS:
        lo, hi = RANGE_KEYS[key]
        if not isinstance(value, (int, float)) or not (lo <= value <= hi):
            raise ValueError(f"{key} must be a number between {lo} and {hi}")
    if key == "voice_prefs":
        if not isinstance(value, dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in value.items()
        ):
            raise ValueError("voice_prefs must be an object of "
                             "{language code: voice id}")
        unknown = [v for v in value.values() if v not in VOICE_IDS]
        if unknown:
            raise ValueError(f"unknown voice(s): {', '.join(unknown)}")
    path = config_path()
    existing = {}
    if os.path.isfile(path):
        try:
            with open(path, encoding="utf-8") as f:
                existing = json.load(f)
        except (OSError, ValueError):
            existing = {}
    existing[key] = value
    write_config(path, existing, sort_keys=True)


def load_voice_prefs(cfg=None):
    """Per-language voice memory {espeak lang code: voice id} from config."""
    cfg = cfg if cfg is not None else load_config()
    prefs = cfg.get("voice_prefs")
    if not isinstance(prefs, dict):
        return {}
    return {str(k): str(v) for k, v in prefs.items()}


def save_voice_pref(lang_code, voice_id):
    """Remember one voice choice for one language (validated, merged)."""
    if not isinstance(lang_code, str) or not lang_code:
        raise ValueError("language code must be a non-empty string")
    if voice_id not in VOICE_IDS:
        raise ValueError(f"unknown voice '{voice_id}'")
    prefs = load_voice_prefs()
    prefs[lang_code] = voice_id
    save_config_key("voice_prefs", prefs)


def cmd_config(args):
    path = config_path()
    if args.action == "path":
        print(path)
        return 0
    cfg = load_config()
    if args.action == "get":
        if args.key is None:
            for k in sorted(cfg):
                print(f"{k} = {json.dumps(cfg[k])}")
        else:
            if args.key not in DEFAULTS:
                print(f"error: unknown key '{args.key}'", file=sys.stderr)
                return 2
            print(json.dumps(cfg[args.key]))
        return 0
    if args.action == "set":
        if args.key is None or args.value is None:
            print("usage: rtt.py config set <key> <value>", file=sys.stderr)
            return 2
        if args.key not in DEFAULTS:
            print(
                f"error: unknown key '{args.key}' (valid: {', '.join(sorted(DEFAULTS))})",
                file=sys.stderr,
            )
            return 2
        raw = args.value
        if args.key == "dictation_send_phrase":
            parsed = "" if raw.lower() in ("null", "none") else raw   # text only; "none" turns it off
            if len(parsed) > 60:
                print("error: dictation_send_phrase must be at most 60 characters", file=sys.stderr)
                return 2
        elif raw.lower() in ("null", "none"):
            parsed = None
        elif raw.lower() in ("true", "false"):
            parsed = raw.lower() == "true"
        else:
            try:
                parsed = int(raw) if re.fullmatch(r"-?\d+", raw) else float(raw)
            except ValueError:
                parsed = raw
        if args.key == "pause_cap_s" and parsed is not None and not (
            isinstance(parsed, (int, float)) and 0 < parsed <= 3
        ):
            print("error: pause_cap_s must be null or 0 < value <= 3", file=sys.stderr)
            return 2
        cfg[args.key] = parsed
        existing = {}
        if os.path.isfile(path):
            try:
                with open(path, encoding="utf-8") as f:
                    existing = json.load(f)
            except (OSError, ValueError):
                existing = {}
        existing[args.key] = parsed
        write_config(path, existing)
        print(f"{args.key} = {json.dumps(parsed)}  (saved to {path})")
        return 0
    print("usage: rtt.py config [path | get [key] | set key value]", file=sys.stderr)
    return 2

# --------------------------------------------------------------- engine ----

KOKORO_PINNED = {
    # kokoro-onnx 0.4.7 pairs ONLY with the model-files-v1.0 release assets;
    # the v1.1 release ships same-named, input-incompatible models.
    "packages": [
        "kokoro-onnx==0.4.7",
        "readalongs==1.2.2",   # forced alignment (soundswallower), no torch
        "num2words",           # digit spelling for the alignment copy
    ],
    "model_url": "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.int8.onnx",
    "model_bytes": 92361271,
    "model_sha256": "6e742170d309016e5891a994e1ce1559c702a2ccd0075e67ef7157974f6406cb",
    "voices_url": "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin",
    "voices_bytes": 28214398,
    "voices_sha256": "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d",
    "default_voice": "af_heart",
}

# Replaced by the curated multilingual catalog; see voices_catalog.py.
# Kept as a module-level alias for any out-of-tree importers.
from voices_catalog import VOICE_CATALOG, LANGUAGES, VOICE_IDS, voice_lang  # noqa: E402

KOKORO_VOICES = VOICE_CATALOG


STT_PINNED = {
    # Multilingual Whisper small (int8) through sherpa-onnx: ~99 languages,
    # auto-detected. Files are fetched individually (not the 636MB release
    # tarball) and verified by size and SHA-256, like the Kokoro assets.
    "packages": ["sherpa-onnx==2.0.1"],
    "base_url": "https://huggingface.co/csukuangfj/sherpa-onnx-whisper-small/resolve/main/",
    "files": {
        "small-encoder.int8.onnx": (112442483, "4cbe7b22fa9026b843b60a68640c747de05bafb1a11b57edc0e66c232d9f33a9"),
        "small-decoder.int8.onnx": (262226114, "acad50b5c782696e91b55914cc5ab4f756f1532f76e22aa6fc615f39fb69a8ee"),
        "small-tokens.txt": (816730, "b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126"),
    },
}


STT_LIVE_PINNED = {
    # Optional (rtt.py setup --live): NVIDIA Nemotron 3.5 ASR streaming,
    # 560 ms chunks, int8. Powers the provisional text that appears while you
    # speak; Whisper still produces the final transcript. ~680MB, ~1GB RAM.
    "base_url": "https://huggingface.co/csukuangfj2/sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-560ms-int8-2026-06-11/resolve/main/",
    "files": {
        "encoder.int8.onnx": (657601403, "012e9321373af99021415e0b0eb3ec827b4be3153be6f30d9b448fe65e896e68"),
        "decoder.int8.onnx": (14978075, "19f9c98fc6d0a2c33a65a43b36fdb2e914c26c0aa9764be3aebc502a1e982fb0"),
        "joiner.int8.onnx": (9504438, "4101c7c679a0bc30483794b27a059e34e79232aa2068d78d51231a22c8b0d7ce"),
        "tokens.txt": (131440, "729cc103155bafa785f9cd45746cd41cabe97eab7182fc04d594129587958f8a"),
    },
}


def data_dir():
    """Engine venv + models. Installed software, not cache: a cache cleaner
    must not wipe a ~1.5GB install."""
    return os.environ.get("RTT_DATA") or user_dir("data")


def kokoro_paths():
    root = data_dir()
    venv_bin = "Scripts" if sys.platform == "win32" else "bin"
    return {
        "venv": os.path.join(root, "engine-venv"),
        "python": os.path.join(root, "engine-venv", venv_bin,
                               "python.exe" if sys.platform == "win32" else "python"),
        "model": os.path.join(root, "models", "kokoro-v1.0.int8.onnx"),
        "voices": os.path.join(root, "models", "voices-v1.0.bin"),
    }


def kokoro_ready():
    p = kokoro_paths()
    return all(os.path.isfile(p[k]) for k in ("python", "model", "voices"))


def stt_paths():
    models = os.path.join(data_dir(), "models", "whisper-small")
    return {"dir": models,
            "encoder": os.path.join(models, "small-encoder.int8.onnx"),
            "decoder": os.path.join(models, "small-decoder.int8.onnx"),
            "tokens": os.path.join(models, "small-tokens.txt")}


def sherpa_installed():
    venv = kokoro_paths()["venv"]
    return any(glob.glob(os.path.join(venv, lib, "site-packages", "sherpa_onnx")) or
               glob.glob(os.path.join(venv, lib, "python*", "site-packages", "sherpa_onnx"))
               for lib in ("Lib", "lib", "lib64"))


def stt_ready():
    p = stt_paths()
    return kokoro_ready() and sherpa_installed() and all(os.path.isfile(p[k]) for k in ("encoder", "decoder", "tokens"))


def stt_live_paths():
    models = os.path.join(data_dir(), "models", "nemotron-3.5-asr-560ms")
    return {"dir": models, **{k: os.path.join(models, f) for k, f in (
        ("encoder", "encoder.int8.onnx"), ("decoder", "decoder.int8.onnx"),
        ("joiner", "joiner.int8.onnx"), ("tokens", "tokens.txt"))}}


def stt_live_ready():
    p = stt_live_paths()
    return kokoro_ready() and sherpa_installed() and all(os.path.isfile(p[k]) for k in ("encoder", "decoder", "joiner", "tokens"))


def engine_status():
    rows = []
    rows.append(("Voice (Kokoro)",
                 "ready" if kokoro_ready() else "not set up (rtt.py setup)"))
    rows.append(("Dictation (Whisper small)",
                 "ready" if stt_ready() else "not set up (rtt.py setup)"))
    rows.append(("Live preview (Nemotron)",
                 "ready" if stt_live_ready() else "not set up (rtt.py setup --live)"))
    if sys.platform == "darwin":
        rows.append(("macos say (system voice fallback)", shutil.which("say") or "not found"))
    if sys.platform == "win32":
        rows.append(("windows System.Speech (system voice fallback)", "powershell required"))
    player = next(filter(None, map(shutil.which, PLAYER_CANDIDATES)), None)
    rows.append(("ffmpeg (file export: trim)", shutil.which("ffmpeg") or "not found"))
    rows.append(("player (file export: play)", player or "not found (mpv or vlc)"))
    rows.append(("prefs", config_path()))
    rows.append(("engine files", data_dir()))
    return rows


def cmd_status(args):
    for name, state in engine_status():
        print(f"{name:30} {state}")
    return 0


def download(url, dest, expected_bytes, sha256):
    """Fetch url to dest unless already there. Fresh bytes must match the
    pinned size and SHA-256; a finished file is only size-checked on re-runs."""
    import hashlib
    import urllib.request

    os.makedirs(os.path.dirname(dest), exist_ok=True)
    if os.path.isfile(dest) and os.path.getsize(dest) == expected_bytes:
        print(f"  cached: {os.path.basename(dest)}")
        return
    print(f"  downloading {os.path.basename(dest)} ({expected_bytes // 1048576} MB)...")
    tmp = dest + ".part"
    try:
        urllib.request.urlretrieve(url, tmp)
    except OSError as e:
        with contextlib.suppress(OSError):
            os.remove(tmp)
        raise SystemExit(f"error: could not download {url} ({e}). Check the network "
                         "and run setup again: finished files are kept.")
    digest = hashlib.sha256()
    with open(tmp, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            digest.update(block)
    if os.path.getsize(tmp) != expected_bytes or digest.hexdigest() != sha256:
        os.remove(tmp)
        raise SystemExit(f"error: {url} does not match its pinned size and SHA-256, "
                         "so it was deleted. Run setup again; if it keeps failing, "
                         "the file changed upstream.")
    os.replace(tmp, dest)


def setup_blocker(dictation, live):
    """Why setup cannot start, or None. Checked before anything is created."""
    if sys.version_info < (3, 9):
        return "Python 3.9 or newer is required"
    # on disk, venv included, with a margin for pip's temporary files
    need = ((0 if kokoro_ready() else 550) + (450 if dictation and not stt_ready() else 0)
            + (700 if live and not stt_live_ready() else 0))
    base = os.path.abspath(data_dir())
    while not os.path.isdir(base):
        base = os.path.dirname(base)
    free = shutil.disk_usage(base).free // 1048576
    if free < need:
        return (f"not enough disk space: setup needs about {need} MB in "
                f"{data_dir()}, {free} MB free")
    return None


def cmd_setup(args):
    if args.live and args.no_dictation:
        print("error: --live needs dictation (drop --no-dictation)", file=sys.stderr)
        return 2
    dictation = not args.no_dictation
    blocker = setup_blocker(dictation, args.live)
    if blocker:
        print(f"error: {blocker}. Nothing was installed.", file=sys.stderr)
        return 1
    p = kokoro_paths()
    print(f"engine files: {data_dir()}")
    if not os.path.isfile(p["python"]):
        print("creating venv...")
        res = subprocess.run([sys.executable, "-m", "venv", p["venv"]])
        if res.returncode != 0:
            # a half-made venv has a python but no pip: never leave one behind
            shutil.rmtree(p["venv"], ignore_errors=True)
            print("error: venv creation failed (on Debian/Ubuntu: sudo apt install "
                  "python3-venv)", file=sys.stderr)
            return res.returncode
    def pip_install(packages):
        print("installing " + ", ".join(packages) + "...")
        return subprocess.run([p["python"], "-m", "pip", "install", "--quiet", *packages]).returncode

    rc = pip_install(KOKORO_PINNED["packages"])
    if rc != 0:
        return rc
    if dictation and pip_install(STT_PINNED["packages"]) != 0:
        # optional feature: never leave the required voice engine uninstalled
        print("warning: speech-to-text could not be installed (sherpa-onnx has no build for "
              "this platform?). Continuing with the voice engine only; pass --no-dictation "
              "to skip it silently.", file=sys.stderr)
        dictation = False
    download(KOKORO_PINNED["model_url"], p["model"], KOKORO_PINNED["model_bytes"],
             KOKORO_PINNED["model_sha256"])
    download(KOKORO_PINNED["voices_url"], p["voices"], KOKORO_PINNED["voices_bytes"],
             KOKORO_PINNED["voices_sha256"])
    if dictation:
        stt = stt_paths()
        for name, (size, sha) in STT_PINNED["files"].items():
            download(STT_PINNED["base_url"] + name, os.path.join(stt["dir"], name), size, sha)
    if args.live and dictation:
        live = stt_live_paths()
        for name, (size, sha) in STT_LIVE_PINNED["files"].items():
            download(STT_LIVE_PINNED["base_url"] + name, os.path.join(live["dir"], name), size, sha)
    print("setup complete\n")
    return cmd_status(args)



# ----------------------------------------------------------------- trim ----

def cmd_trim(args):
    if not shutil.which("ffmpeg"):
        print(
            "error: ffmpeg not found; install ffmpeg or skip trimming "
            "(set pause_cap_s to null)",
            file=sys.stderr,
        )
        return 3
    cap = args.cap if args.cap is not None else 0.35
    if not 0 < cap <= 3:
        print("error: --cap must be 0 < value <= 3", file=sys.stderr)
        return 2
    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-i", args.in_wav,
        "-af", f"silenceremove=stop_periods=-1:stop_duration={cap}:stop_threshold={args.threshold}",
        args.out_wav,
    ]
    if args.dry_run:
        print(" ".join(cmd))
        return 0
    res = subprocess.run(cmd)
    if res.returncode != 0:
        return res.returncode
    print(f"trimmed pauses > {cap}s -> {args.out_wav}")
    return 0


# -------------------------------------------------------------- wav util ----

def load_wav(path):
    """Return (samples, sample_rate, channels). 16-bit PCM only."""
    with wave.open(path, "rb") as w:
        channels = w.getnchannels()
        width = w.getsampwidth()
        if width != 2:
            raise SystemExit(f"error: {path} is not 16-bit PCM (width={width * 8} bit)")
        sr = w.getframerate()
        raw = w.readframes(w.getnframes())
    samples = array.array("h")
    samples.frombytes(raw)
    return samples, sr, channels


def find_gaps(samples, sr, channels, amp=800, min_dur=0.25):
    """Return [(start_s, end_s, dur_s), ...] of quiet runs >= min_dur.

    Quiet means every channel below amp (int16 scale) for the whole run.
    Uses numpy when available; otherwise a pure-Python scan.
    """
    total = len(samples) // channels
    try:
        import numpy as np
        a = np.frombuffer(samples, dtype=np.int16).reshape(total, channels)
        quiet = np.all(np.abs(a.astype(np.int32)) < amp, axis=1)
        edges = np.diff(np.concatenate(([0], quiet.view(np.int8), [0])))
        starts = np.flatnonzero(edges == 1)
        ends = np.flatnonzero(edges == -1)
        return [
            (s / sr, e / sr, (e - s) / sr)
            for s, e in zip(starts, ends)
            if (e - s) / sr >= min_dur
        ]
    except ImportError:
        pass
    gaps = []
    run_start = None
    for i in range(total):
        quiet = True
        for c in range(channels):
            if abs(samples[i * channels + c]) >= amp:
                quiet = False
                break
        if quiet:
            if run_start is None:
                run_start = i
        elif run_start is not None:
            dur = (i - run_start) / sr
            if dur >= min_dur:
                gaps.append((run_start / sr, i / sr, dur))
            run_start = None
    if run_start is not None:
        dur = (total - run_start) / sr
        if dur >= min_dur:
            gaps.append((run_start / sr, total / sr, dur))
    return gaps


# ------------------------------------------------------------------ srt ----

TABLE_DROP_CELLS = {"", "—", "--", "---", "✓", "✗", "yes", "no"}


def clean_line(text):
    text = re.sub(r"\[([^\]]*)\]\(([^)]*)\)", r"\1", text)  # links -> text
    text = re.sub(r"`([^`]*)`", r"\1", text)                # inline code
    text = re.sub(r"\*\*([^*]*)\*\*", r"\1", text)          # bold
    text = re.sub(r"\*([^*]*)\*", r"\1", text)              # italic
    text = re.sub(r"^\s*#{1,6}\s*", "", text)               # headings
    text = re.sub(r"^\s*[-*+]\s+", "", text)                # bullets
    text = re.sub(r"^\s*>\s?", "", text)                    # quotes
    # arrows and symbols spoken as words, not symbol names
    text = text.replace("→", " to ").replace("←", " back ")
    text = text.replace("↔", " to ").replace("±", " plus or minus ")
    if "|" in text:  # table row: keep meaningful cells only
        cells = [c.strip() for c in text.split("|")]
        cells = [c for c in cells if c not in TABLE_DROP_CELLS]
        text = ". ".join(c for c in cells if c)
    else:
        text = text.replace("|", " ")
    return text.strip()


def split_units(text):
    """Split a document into caption-sized spoken units."""
    units = []
    in_code = False
    for line in text.splitlines():
        if line.strip().startswith("```"):
            in_code = not in_code
            continue
        if in_code:
            if line.strip():
                units.append(line.strip())
            continue
        if not line.strip():
            continue
        cleaned = clean_line(line)
        if not cleaned:
            continue
        for sent in re.split(r"(?<=[.!?])\s+", cleaned):
            sent = sent.strip()
            if sent:
                units.append(sent)
    return units
def doc_blocks(text_path):
    """Like split_units, but also returns paragraph-break and heading indexes.
    Breaks follow blank lines and heading lines; headings get their own unit."""
    with open(text_path, encoding="utf-8", errors="replace") as f:
        raw = f.read()
    units, breaks_after, headings = [], set(), set()
    in_code = False
    for line in raw.splitlines():
        if line.strip().startswith("```"):
            in_code = not in_code
            continue
        if in_code:
            if line.strip():
                units.append(line.strip())
            continue
        if not line.strip():
            if units:
                breaks_after.add(len(units) - 1)
            continue
        is_heading = bool(re.match(r"^\s*#{1,6}\s", line))
        cleaned = clean_line(line)
        if not cleaned:
            continue
        line_units = [s.strip() for s in re.split(r"(?<=[.!?])\s+", cleaned) if s.strip()]
        for u in line_units:
            if is_heading:
                headings.add(len(units))
            units.append(u)
        if is_heading and line_units:
            breaks_after.add(len(units) - 1)
    return {"units": units, "breaksAfter": sorted(breaks_after), "headings": sorted(headings)}


DIGIT_WORDS = {"0": "zero", "1": "one", "2": "two", "3": "three", "4": "four",
               "5": "five", "6": "six", "7": "seven", "8": "eight", "9": "nine"}


def spell_numbers(text):
    """Spell digit tokens into words for alignment copies (readalongs' English
    g2p rejects bare digits). Display text stays untouched."""
    from num2words import num2words

    def tok(m):
        s = m.group(0)
        try:
            if "." in s:
                whole, frac = s.split(".", 1)
                w = num2words(int(whole)) if whole else ""
                f = " ".join(DIGIT_WORDS[c] for c in frac if c.isdigit())
                return (w + " point " + f).strip()
            return num2words(int(s.replace(",", "")))
        except (ValueError, OverflowError):
            return " ".join(DIGIT_WORDS.get(c, c) for c in s)

    return re.sub(r"\d+(?:[.,]\d+)*", tok, text)


SRT_TS = re.compile(r"(\d+):(\d+):([\d.,]+) --> (\d+):(\d+):([\d.,]+)")


def parse_srt_cues(path):
    """Parse an SRT/VTT file into [(start, end, text)] with float seconds."""
    out = []
    for block in open(path, encoding="utf-8", errors="replace").read().split("\n\n"):
        lines = [l for l in block.splitlines() if l.strip()]
        if len(lines) < 2:
            continue
        m = SRT_TS.search(lines[1])
        if not m:
            continue
        g = m.groups()

        def tt(a, b, c):
            return int(a) * 3600 + int(b) * 60 + float(c.replace(",", "."))

        out.append((tt(g[0], g[1], g[2]), tt(g[3], g[4], g[5]), " ".join(lines[2:])))
    return out


def fmt_ts(t):
    t = max(0.0, t)
    h = int(t // 3600)
    m = int(t % 3600 // 60)
    s = t % 60
    return f"{h:02d}:{m:02d}:{s:06.3f}".replace(".", ",")


def align(text_path, wav_path, min_gap=0.25, anchor_min=0.30, snap_tol=1.5):
    """Align text units onto the wav timeline. Returns [(start, end, text)]."""
    units = doc_blocks(text_path)["units"]
    if not units:
        raise SystemExit(f"error: no speakable text found in {text_path}")
    samples, sr, channels = load_wav(wav_path)
    duration = len(samples) / channels / sr
    gaps = find_gaps(samples, sr, channels, min_dur=min_gap)

    speech_runs = []
    prev_end = 0.0
    for g in gaps:
        speech_runs.append((prev_end, g[0]))
        prev_end = g[1]
    speech_runs.append((prev_end, duration))
    speech_runs = [(a, b) for a, b in speech_runs if b > a]
    total_speech = sum(b - a for a, b in speech_runs)
    if total_speech <= 0:
        raise SystemExit(f"error: {wav_path} appears to be silent")

    def speech_to_wall(e):
        base = 0.0
        for a, b in speech_runs:
            run = b - a
            if e <= base + run:
                return a + (e - base)
            base += run
        return speech_runs[-1][1]

    anchors = [g[0] for g in gaps if g[2] >= anchor_min]
    chars = [len(u) for u in units]
    cum = 0.0
    total_chars = float(sum(chars))
    ends = []
    last = 0.0
    for ln in chars:
        cum += ln
        e = speech_to_wall(cum / total_chars * total_speech)
        if anchors:
            best = min(anchors, key=lambda a: abs(a - e))
            if abs(best - e) <= snap_tol and best > last:
                e = best
        ends.append(max(e, last))
        last = e

    # Cue windows track SPEECH, not the pauses around it: a unit starts
    # when its words begin (the resume point after the preceding pause)
    # and ends when they stop. This keeps highlight/captions in sync.
    gap_end_by_start = {}
    for g in gaps:
        for key in (round(g[0], 3),):
            gap_end_by_start[key] = g[1]

    def speech_resume(boundary):
        # if a pause begins at this boundary, return where speech resumes
        for g_start, g_end in gap_end_by_start.items():
            if abs(g_start - boundary) <= 0.05:
                return g_end
        return boundary

    subs = []
    start = gaps[0][1] if gaps and gaps[0][0] < 0.5 else 0.0  # skip leading silence
    for i, (u, e) in enumerate(zip(units, ends)):
        if i > 0:
            start = speech_resume(ends[i - 1])
        subs.append((start, max(e, start + 0.5), u))
    return subs


def merge_short(subs, min_show=1.0, max_join=90):
    merged = []
    for st, en, text in subs:
        if (
            merged
            and en - st < min_show
            and len(text) < 60
            and len(merged[-1][2]) < max_join
        ):
            merged[-1] = (merged[-1][0], en, merged[-1][2] + " " + text)
        else:
            merged.append((st, en, text))
    return merged


def cmd_srt(args):
    subs = align(args.text, args.wav, min_gap=args.min_gap, anchor_min=args.anchor_min,
                 snap_tol=args.snap_tol)
    subs = merge_short(subs)
    out = args.out or os.path.splitext(args.wav)[0] + ".srt"
    with open(out, "w", encoding="utf-8") as f:
        for i, (st, en, text) in enumerate(subs, 1):
            f.write(f"{i}\n{fmt_ts(st)} --> {fmt_ts(en)}\n{text}\n\n")
    print(f"wrote {len(subs)} subtitles -> {out}")
    return 0

# ---------------------------------------------------------------- speak ----

MAX_CHUNK_CHARS = 250  # larger chunks amortize per-chunk overhead (measured)


def build_chunks(text_path):
    """Clean a document and group its sentence units into synthesis chunks.

    Structure-aware: headings get their own chunk and paragraph boundaries
    force a chunk break, so the engine renders a natural pause at titles and
    paragraphs. Returns (units, chunk_lists) where each chunk is the LIST of
    units it contains — workers join with spaces to synthesize and with
    newlines to align, keeping cue counts exactly equal to unit counts (a
    space-joined line would re-split on periods and lose line-wrapped units,
    desyncing every later subtitle)."""
    blocks = doc_blocks(text_path)
    units = blocks["units"]
    if not units:
        raise SystemExit(f"error: no speakable text found in {text_path}")
    breaks_after = set(blocks["breaksAfter"])
    headings = set(blocks["headings"])
    chunk_lists = []
    cur = []
    for i, u in enumerate(units):
        boundary = (
            i in headings                 # this unit is a heading: own chunk
            or (i - 1) in headings        # right after a heading
            or (i - 1) in breaks_after    # new paragraph
        )
        if cur and (boundary or len(" ".join(cur + [u]).strip()) > MAX_CHUNK_CHARS):
            chunk_lists.append(cur)
            cur = [u]
        else:
            cur = cur + [u]
    if cur:
        chunk_lists.append(cur)
    return units, chunk_lists


def speak_kokoro(chunks, voice, speed, out_wav, threads=4):
    p = kokoro_paths()
    worker = os.path.join(os.path.dirname(os.path.abspath(__file__)), "kokoro_worker.py")
    job = {
        "chunks": chunks,
        "voice": voice or KOKORO_PINNED["default_voice"],
        "lang": voice_lang(voice or KOKORO_PINNED["default_voice"]),
        "speed": speed,
        "threads": threads,
        "model": p["model"],
        "voices": p["voices"],
        "out": out_wav,
    }
    res = subprocess.run(
        [p["python"], worker],
        input=json.dumps(job).encode(),
        stdout=subprocess.PIPE,
    )
    if res.returncode != 0:
        raise SystemExit(f"error: kokoro worker failed (exit {res.returncode})")
    return json.loads(res.stdout.decode().strip().splitlines()[-1])


def speak_macos_say(units, voice, speed, out_wav):
    import tempfile

    with tempfile.NamedTemporaryFile(
        "w", suffix=".txt", delete=False, encoding="utf-8"
    ) as f:
        f.write("\n".join(units))
        tmp = f.name
    cmd = [
        "say", "-f", tmp, "-o", out_wav,
        "--data-format=LEI16@24000",
        "-r", str(int(175 * speed)),
    ]
    if voice:
        cmd += ["--voice", voice]
    try:
        res = subprocess.run(cmd)
    finally:
        os.remove(tmp)
    if res.returncode != 0:
        raise SystemExit(f"error: macOS say failed (exit {res.returncode})")
    return {}


def speak_win_tts(units, voice, speed, out_wav):
    import tempfile

    with tempfile.NamedTemporaryFile(
        "w", suffix=".txt", delete=False, encoding="utf-8"
    ) as f:
        f.write("\n".join(units))
        tmp = f.name
    ps = (
        "Add-Type -AssemblyName System.Speech;"
        "$s = New-Object System.Speech.SpeechSynthesizer;"
        "$s.SetOutputToWaveFile('" + out_wav.replace("'", "''") + "');"
        "$s.Rate = " + str(max(-10, min(10, int((speed - 1) * 5)))) + ";"
        "$s.Speak([IO.File]::ReadAllText('" + tmp.replace("'", "''") + "'));"
        "$s.Dispose()"
    )
    try:
        res = subprocess.run(
            ["powershell", "-NoProfile", "-Command", ps]
        )
    finally:
        os.remove(tmp)
    if res.returncode != 0:
        raise SystemExit(f"error: Windows TTS failed (exit {res.returncode})")
    return {}

def make_preview_cb(session_dir):
    """On-demand voice previews: synthesizes one short sentence per voice,
    cached per voice under the session's voices/<id>/ dir. Never committed
    to the repo — generated artifacts stay on the user's machine."""

    def preview(voice):
        if not kokoro_ready():
            return {"error": "engine not set up — run 'rtt.py setup'"}
        name = next((n for i, n, *_rest in VOICE_CATALOG if i == voice), voice)
        voice_dir = os.path.join(session_dir, "voices", voice)
        os.makedirs(voice_dir, exist_ok=True)
        out = os.path.join(voice_dir, "preview.wav")
        if os.path.isfile(out):
            return {"file": f"voices/{voice}/preview.wav", "cached": True}
        text = (f"Hey, I'm {name} and I'd be pleased to read for you. "
                f"Shall we get started?")
        p = kokoro_paths()
        worker = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                              "kokoro_worker.py")
        job = {
            "chunks": [text],
            "voice": voice,
            "lang": voice_lang(voice),
            "speed": 1.0,
            "threads": 2,
            "model": p["model"],
            "voices": p["voices"],
            "out": out,
        }
        try:
            res = subprocess.run(
                [p["python"], worker],
                input=json.dumps(job).encode(),
                stdout=subprocess.PIPE,
                timeout=120,
            )
        except subprocess.TimeoutExpired:
            return {"error": "preview synthesis timed out"}
        if res.returncode != 0 or not os.path.isfile(out):
            return {"error": "preview synthesis failed"}
        return {"file": f"voices/{voice}/preview.wav"}

    return preview

def pick_engine(requested, cfg):
    """Returns (engine_name, runner, is_fallback)."""
    choice = requested or cfg.get("engine") or "auto"
    if choice not in ENUM_KEYS["engine"]:
        raise SystemExit(f"error: unknown engine '{choice}'")
    if choice == "auto":
        if kokoro_ready():
            return "kokoro", speak_kokoro, False
        if sys.platform == "darwin" and shutil.which("say"):
            return "macos-say", speak_macos_say, True
        if sys.platform == "win32":
            return "win-tts", speak_win_tts, True
        raise SystemExit(
            "error: no engine available. Run 'rtt.py setup' for the "
            "fast local Kokoro engine (one-time, ~500MB)."
        )
    if choice == "kokoro" and not kokoro_ready():
        raise SystemExit("error: kokoro not set up. Run 'rtt.py setup' first.")
    runners = {
        "kokoro": speak_kokoro,
        "macos-say": speak_macos_say,
        "win-tts": speak_win_tts,
    }
    return choice, runners[choice], False


def cmd_speak(args):
    cfg = load_config()
    speed = args.speed if args.speed is not None else float(cfg.get("speed") or 1.0)
    voice = args.voice if args.voice is not None else cfg.get("voice")
    threads = args.threads if args.threads is not None else int(cfg.get("threads") or 4)
    name, runner, is_fallback = pick_engine(args.engine, cfg)
    units, chunk_lists = build_chunks(args.text)
    chunks = [" ".join(c) for c in chunk_lists]
    print(
        f"engine: {name} ({len(chunks)} chunks, {sum(len(c) for c in chunks)} chars, "
        f"speed {speed}, threads {threads if name == 'kokoro' else 'n/a'})"
    )
    if is_fallback:
        print(
            "notice: fell back to a system engine — the voice differs from Kokoro. "
            "Run 'rtt.py setup' once for the fast, consistent voice."
        )
    if name == "kokoro":
        stats = speak_kokoro(chunks, voice, speed, args.out, threads=threads)
    else:
        stats = runner(units, voice, speed, args.out)
    if stats:
        print(
            f"spoke {stats['audioSeconds']}s of audio in {stats['synthS']}s "
            f"({stats['realtimeFactor']}x realtime, {stats['chunks']} chunks, "
            f"model load {stats['loadS']}s, {stats.get('threads', '?')} threads) "
            f"-> {args.out}"
        )
    else:
        print(f"saved {args.out}")
    return 0


# --------------------------------------------------------------- listen ----

def free_port():
    import socket

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# ------------------------------------------------------- reply audio ----

def clean_reply_text(text):
    """Speech-friendly cleaning of a markdown reply using the existing prose
    pipeline conventions: fenced code blocks are skipped entirely, link labels
    and inline markup are spoken as plain words. Returns the joined spoken
    units, or "" when nothing is speakable."""
    units = []
    in_code = False
    for line in text.splitlines():
        if line.strip().startswith("```"):
            in_code = not in_code
            continue
        if in_code or not line.strip():
            continue
        cleaned = clean_line(line)
        for sent in re.split(r"(?<=[.!?])\s+", cleaned):
            sent = sent.strip()
            if sent:
                units.append(sent)
    return " ".join(units)


def make_reply_synthesizer(threads=2):
    """Real Kokoro synthesis callback for the reply-audio artifact store.
    Base speed 1 (the UI applies the user's playbackRate on top); no engine
    fallback — an unavailable engine surfaces as a job error."""

    def synthesize(text, voice, output_path):
        if not kokoro_ready():
            raise RuntimeError("Kokoro engine not set up (run 'rtt.py setup')")
        spoken = clean_reply_text(text)
        if not spoken:
            raise RuntimeError("reply has no speakable text")
        try:
            speak_kokoro([spoken], voice, 1.0, output_path, threads=threads)
        except SystemExit as e:
            raise RuntimeError(f"reply synthesis failed: {e}") from e
        if not os.path.isfile(output_path):
            raise RuntimeError("reply synthesis produced no audio")

    return synthesize


def persistent_worker(worker, python=None, idle_s=120, timeout_s=120, first_s=600):
    """call(job) -> dict: one JSON line to a long-lived engine-venv worker
    (started on demand, restarted if it dies, stopped after idle_s without
    work) and its one-line answer. Calls are serialized. Raises RuntimeError
    when the worker is unavailable, exits, hangs (killed after timeout_s; first_s
    for a fresh process, which loads its model), prints non-JSON or answers
    {"error": ...}."""
    import threading

    lock = threading.Lock()
    state = {"proc": None, "timer": None, "gen": 0}

    def stop_locked():
        proc, state["proc"] = state["proc"], None
        if proc is not None:
            proc.kill()
            proc.wait()

    def idle_stop(gen):
        with lock:
            if state["gen"] == gen:  # a timer that fired while a call held the lock is stale
                stop_locked()

    def call(job):
        with lock:
            state["gen"] += 1
            if state["timer"]:
                state["timer"].cancel()
            try:
                proc = state["proc"]
                limit = timeout_s
                if proc is None or proc.poll() is not None:
                    limit = first_s
                    # stderr is discarded: sherpa logs heavily and an unread
                    # pipe would eventually block it. Errors travel as JSON.
                    proc = state["proc"] = subprocess.Popen(
                        [python or kokoro_paths()["python"], worker, "--serve"],
                        stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                        stderr=subprocess.DEVNULL)
                proc.stdin.write((json.dumps(job) + "\n").encode())
                proc.stdin.flush()
                # ponytail: a killer timer (portable, no select on Windows pipes); a
                # worker slower than the limit is killed, its model reloads next call
                fired = []
                hung = threading.Timer(limit, lambda: (fired.append(1), proc.kill()))
                hung.start()
                try:
                    line = proc.stdout.readline()
                finally:
                    hung.cancel()
            except OSError as e:
                stop_locked()
                raise RuntimeError(f"transcription worker unavailable: {e}") from e
            finally:
                state["timer"] = threading.Timer(idle_s, idle_stop, (state["gen"],))
                state["timer"].daemon = True
                state["timer"].start()
            if not line:
                stop_locked()
                raise RuntimeError("transcription worker timed out" if fired
                                   else "transcription worker exited")
            try:
                out = json.loads(line)
            except ValueError as e:
                stop_locked()  # its real reply may still be in the pipe: start clean
                raise RuntimeError("transcription worker sent unreadable output") from e
            if "error" in out:
                raise RuntimeError(out["error"])
            return out

    return call


def make_transcriber(threads=4, idle_s=120, python=None, worker=None, ready=None, timeouts=(120, 600)):
    """Speech-to-text callback: transcribe(wav_bytes, language=None,
    task="transcribe") -> {"text", "language"}. task "translate" returns
    English text whatever language was spoken. One persistent stt_worker.py
    keeps the model loaded between calls. language None auto-detects. Raises
    RuntimeError when the engine is missing or the worker fails (the route
    maps that to 503). python/worker/ready/timeouts are test seams."""
    import tempfile

    call = persistent_worker(
        worker or os.path.join(os.path.dirname(os.path.abspath(__file__)), "stt_worker.py"),
        python, idle_s, *timeouts)

    def transcribe(wav_bytes, language=None, task="transcribe"):
        if not (ready or stt_ready)():
            raise RuntimeError("speech-to-text not set up (run 'rtt.py setup')")
        s = stt_paths()
        with tempfile.TemporaryDirectory(prefix="rtt-stt-") as td:
            wav = os.path.join(td, "in.wav")
            with open(wav, "wb") as f:
                f.write(wav_bytes)
            out = call({"wav": wav, "encoder": s["encoder"], "decoder": s["decoder"],
                        "tokens": s["tokens"], "language": language or "", "task": task,
                        "threads": threads})
        return {"text": out["text"], "language": out["language"]}

    return transcribe


def make_stream_transcriber(threads=2, idle_s=60, python=None, worker=None, ready=None, timeouts=(120, 600)):
    """Live-partial callback: stream(sid, pcm, rate, language=None) -> {"partial"}
    appends int16le mono audio to session sid's stream and returns the text so
    far; stream(sid, None) ends the session's phrase. Separate process from
    make_transcriber so Whisper finals never queue behind it. Raises
    RuntimeError like make_transcriber. python/worker/ready are test seams."""
    import base64

    call = persistent_worker(
        worker or os.path.join(os.path.dirname(os.path.abspath(__file__)), "stt_stream_worker.py"),
        python, idle_s, *timeouts)

    def stream(sid, pcm, rate=16000, language=None):
        if not (ready or stt_live_ready)():
            raise RuntimeError("live dictation not set up (run 'rtt.py setup --live')")
        if pcm is None:
            return call({"op": "end", "sid": sid})
        s = stt_live_paths()
        return call({"op": "feed", "sid": sid, "pcm": base64.b64encode(pcm).decode(), "rate": rate,
                     "language": language or "", "encoder": s["encoder"], "decoder": s["decoder"],
                     "joiner": s["joiner"], "tokens": s["tokens"], "threads": threads})

    return stream


# -------------------------------------------------------- LAN sharing ----

_VIRTUAL_IFACE_PREFIXES = ("tun", "wg", "docker", "veth", "virbr", "br-",
                           "vmnet", "tailscale")


def _iface_is_virtual(name):
    return name == "lo" or name.startswith(_VIRTUAL_IFACE_PREFIXES)


def _iface_ipv4(name):
    import fcntl
    import socket
    import struct

    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        packed = struct.pack("256s", name[:15].encode("ascii", "ignore"))
        addr = fcntl.ioctl(sock.fileno(), 0x8915, packed)[20:24]  # SIOCGIFADDR
        return socket.inet_ntoa(addr)
    except OSError:
        return None
    finally:
        sock.close()


def _default_route_ifaces():
    """Interface names carrying a default route, in route-table order."""
    ifaces = []
    try:
        with open("/proc/net/route", encoding="ascii") as fh:
            for line in fh.readlines()[1:]:
                fields = line.split()
                if len(fields) > 1 and fields[1] == "00000000":
                    ifaces.append(fields[0])
    except OSError:
        pass
    return ifaces


def lan_addresses():
    """Physical LAN IPv4 addresses on this machine, default-route interface
    first. VPN/tunnel/bridge interfaces are excluded; no all-interface bind.
    Falls back to the resolved hostname address off Linux."""
    import socket

    ordered = []
    if sys.platform.startswith("linux"):
        defaults = _default_route_ifaces()
        found = []
        try:
            names = [name for _, name in socket.if_nameindex()]
        except OSError:
            names = []
        for name in names:
            if _iface_is_virtual(name):
                continue
            addr = _iface_ipv4(name)
            if addr and not addr.startswith("127."):
                found.append((name, addr))
        def rank(item):
            name, _ = item
            return defaults.index(name) if name in defaults else len(defaults)
        ordered = [addr for _, addr in sorted(found, key=rank)]
    if not ordered:
        try:
            addr = socket.gethostbyname(socket.gethostname())
            if addr and not addr.startswith("127."):
                ordered.append(addr)
        except OSError:
            pass
    return ordered


def session_root_file(directory, rel):
    """Resolve a session-root-relative file path safely.

    Accepts nested relative paths ("voices/af_heart/chunk_0001.wav");
    rejects absolute paths, backslashes, NULs, and any "."/".." component,
    and confirms the result stays inside the session directory. Returns an
    absolute path or None when the request is not servable."""
    if not isinstance(rel, str) or not rel:
        return None
    if rel.startswith("/") or "\\" in rel or "\0" in rel:
        return None
    parts = rel.split("/")
    if any(p in ("", ".", "..") for p in parts):
        return None
    root = os.path.realpath(directory)
    path = os.path.realpath(os.path.join(root, *parts))
    try:
        if os.path.commonpath([root, path]) != root:
            return None
    except ValueError:
        return None
    return path


def read_session_json(session_dir):
    try:
        with open(os.path.join(session_dir, "session.json"), encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError, TypeError):
        return {}


def update_session_json(session_dir, **updates):
    """Merge keys into session.json atomically (tmp + os.replace)."""
    path = os.path.join(session_dir, "session.json")
    data = read_session_json(session_dir)
    data.update(updates)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, path)
    return data


def active_voice_of(session_dir):
    """The session's currently active (rendered) voice, with fallbacks.
    Order: session.json active_voice (set once a session is per-voice),
    then the root manifest's voice — it describes the media actually on
    disk, which a legacy re-voiced session's stale session.json voice does
    not — then session.json voice, then the engine default."""
    metadata = read_session_json(session_dir)
    voice = metadata.get("active_voice")
    if isinstance(voice, str) and voice:
        return voice
    try:
        with open(os.path.join(session_dir, "manifest.json"), encoding="utf-8") as f:
            voice = json.load(f).get("voice")
        if isinstance(voice, str) and voice:
            return voice
    except (OSError, ValueError, TypeError, AttributeError):
        pass
    voice = metadata.get("voice")
    if isinstance(voice, str) and voice:
        return voice
    return KOKORO_PINNED["default_voice"]


def voice_storage_usage(session_dir):
    """Per-voice byte totals under voices/<id>/ (chunk wavs + full.wav +
    preview + manifest), plus each voice's completeness. Drives the
    settings usage row and the preserved-voices section; cheap enough to
    recompute on every voices.json read."""
    voices_dir = os.path.join(session_dir, "voices")
    voices = []
    total = 0
    if os.path.isdir(voices_dir):
        for name in sorted(os.listdir(voices_dir)):
            vdir = os.path.join(voices_dir, name)
            if not os.path.isdir(vdir):
                continue
            size = 0
            for root, _dirs, files in os.walk(vdir):
                for fname in files:
                    try:
                        size += os.path.getsize(os.path.join(root, fname))
                    except OSError:
                        continue
            complete = False
            try:
                with open(os.path.join(vdir, "manifest.json"),
                          encoding="utf-8") as f:
                    complete = json.load(f).get("complete") is True
            except (OSError, ValueError, TypeError):
                complete = False
            voices.append({"voice": name, "bytes": size,
                           "complete": complete})
            total += size
    return {"bytes_total": total, "voices": voices}


def make_server(session_dir, doc_path, port, blocks, hooks=None, project_root=None, title=None):
    import http.server
    import urllib.parse
    project_root = os.path.realpath(project_root) if project_root else None
    expected_authority = f"127.0.0.1:{port}"

    def listener_authority(handler):
        return getattr(handler.server, "expected_authority", expected_authority)

    def local_mutation_request(handler):
        authority = listener_authority(handler)
        allowed = {authority}
        if getattr(handler.server, "allow_localhost_alias", True):
            allowed.add(f"localhost:{port}")
        host = handler.headers.get("Host", "")
        if host.lower() not in allowed:
            return False
        origin = handler.headers.get("Origin")
        if origin:
            try:
                parsed = urllib.parse.urlparse(origin)
                if (parsed.scheme != "http" or parsed.path or parsed.params or
                        parsed.query or parsed.fragment or
                        parsed.netloc.lower() not in allowed):
                    return False
            except ValueError:
                return False
        return True
    session_id = os.path.basename(os.path.realpath(session_dir))
    if project_root:
        try:
            state = project_store.read_state(project_root)
            for registered in state["sessions"]:
                registered_id = registered.get("id")
                if (isinstance(registered_id, str) and
                        project_store.session_directory(project_root, registered_id) ==
                        os.path.realpath(session_dir)):
                    session_id = registered_id
                    break
        except (OSError, ValueError, TypeError):
            pass
    class RequestError(ValueError):
        pass
    def send_error(handler, status, message):
        data = json.dumps({"error": message}).encode()
        handler.send_response(status)
        handler.send_header("Content-Type", "application/json")
        handler.send_header("Content-Length", str(len(data)))
        handler.end_headers()
        handler.wfile.write(data)

    def read_json_body(handler, limit=65536):
        if (handler.headers.get("Content-Type") or "").split(";")[0].lower() != "application/json":
            raise RequestError("Content-Type must be application/json")
        try:
            size = int(handler.headers.get("Content-Length") or 0)
        except ValueError as e:
            raise RequestError("invalid request size") from e
        if size < 0 or size > limit:
            raise RequestError("invalid request size")
        try:
            return json.loads(handler.rfile.read(size))
        except (ValueError, UnicodeDecodeError) as e:
            raise RequestError("invalid JSON") from e

    def validate_comment_text(value):
        if not isinstance(value, str) or not value.strip():
            raise RequestError("comment text must not be blank")
        try:
            encoded = value.encode("utf-8")
        except UnicodeEncodeError as e:
            raise RequestError("comment text must be valid UTF-8") from e
        if len(encoded) > 32768:
            raise RequestError("comment text exceeds 32768 bytes")
        return value

    def cues_for(first, last, directory=session_dir):
        try:
            with open(os.path.join(directory, "manifest.json"), encoding="utf-8") as f:
                manifest = json.load(f)
        except (OSError, ValueError, TypeError):
            return None
        full_name = manifest.get("full", {}).get("subs")
        if full_name:
            full = session_root_file(directory, full_name)
            if full and os.path.isfile(full):
                cues = parse_srt_cues(full)
                if len(cues) > last:
                    return [float(cues[first][0]), float(cues[last][1])]
        cues, offset = [], 0.0
        for entry in manifest.get("chunks", []):
            name = entry.get("subs")
            subtitle = session_root_file(directory, name) if name else None
            if not subtitle or not os.path.isfile(subtitle):
                break
            part = parse_srt_cues(subtitle)
            if not part:
                break
            cues.extend((c[0] + offset, c[1] + offset) for c in part)
            offset += float(entry.get("duration") or 0)
        return [cues[first][0], cues[last][1]] if len(cues) > last else None

    scripts_dir = os.path.dirname(os.path.abspath(__file__))
    player_path = os.path.join(scripts_dir, "player.html")
    reply_audio = None
    if project_root:
        try:
            import reply_audio as reply_audio_module
            reply_audio = reply_audio_module
        except ImportError:
            reply_audio = None
    reply_store = None
    if reply_audio is not None and project_root:
        try:
            reply_store = reply_audio.ReplyAudioStore(
                project_root, make_reply_synthesizer())
        except (OSError, ValueError, TypeError) as e:
            print(f"warning: reply audio store unavailable: {e}", file=sys.stderr)
            reply_store = None
    transcribe = make_transcriber()
    transcribe_stream = make_stream_transcriber()
    network_state = {"enabled": False, "server": None, "thread": None,
                     "host": None, "port": None}

    def reply_audio_urls(owner_sid, key):
        base = "/session/" + urllib.parse.quote(str(owner_sid), safe="")
        return {
            "statusURL": f"{base}/reply-audio/{urllib.parse.quote(key, safe='')}",
            "mediaURL": f"{base}/reply-audio/{urllib.parse.quote(key, safe='')}.wav",
        }

    def find_project_comment(comment_id):
        """Live comment by id, or None. State read failures propagate so the
        handler's JSON 500 path reports them instead of masking as missing."""
        if not project_root or not isinstance(comment_id, str) or not comment_id:
            return None
        state = project_store.read_state(project_root)
        for comment in state.get("comments") or []:
            if isinstance(comment, dict) and comment.get("id") == comment_id:
                return comment
        return None

    def find_project_reply(comment_id, reply_id):
        """Authoritative (comment, reply) lookup within the whole project.
        Returns (None, None) when the comment is unknown, (comment, None)
        when the reply is unknown. State read failures propagate."""
        if (not project_root or not isinstance(comment_id, str) or
                not isinstance(reply_id, str)):
            return None, None
        comment = find_project_comment(comment_id)
        if comment is None:
            return None, None
        for reply in comment.get("replies") or []:
            if (isinstance(reply, dict) and
                    project_store.reply_key(reply) == reply_id):
                return comment, reply
        return comment, None

    def reply_target_current(record):
        """Revalidate a stored audio job against live project state: the reply
        must still exist under the recorded session with the exact recorded
        text (no stale content, no cross-session resurrection)."""
        if not isinstance(record, dict):
            return False
        comment, reply = find_project_reply(record.get("commentId"),
                                            record.get("replyId"))
        if reply is None or comment is None:
            return False
        if comment.get("sessionId") != record.get("sessionId"):
            return False
        return reply.get("text") == record.get("text")

    def release_stale_temp(key, record):
        if (reply_store is not None and isinstance(record, dict) and
                not record.get("retained")):
            with contextlib.suppress(Exception):
                reply_store.release(key)

    def reprocess_replies_in_background(voice, sid):
        """Best-effort regeneration of MISSING reply audio in the newly
        active voice (the reprocess_replies opt-in). Queues one prepare per
        reply whose content+voice key is unknown to the store, then keeps
        the activate response unblocked: a daemon thread waits each job out
        and applies the normal reply_audio_save retention to successes.
        Failures log only. Reply keys already include the voice
        (reply_audio._key), so the old voice's audio coexists untouched."""
        import threading

        if reply_store is None or reply_audio is None or not project_root:
            return
        try:
            state = project_store.read_state(project_root)
        except (OSError, ValueError, TypeError) as e:
            print(f"reply reprocess for voice {voice} skipped: {e}",
                  file=sys.stderr)
            return
        jobs = []
        for comment in state.get("comments") or []:
            if (not isinstance(comment, dict) or
                    comment.get("sessionId") != sid):
                continue
            comment_id = comment.get("id")
            if not isinstance(comment_id, str) or not comment_id:
                continue
            for reply in comment.get("replies") or []:
                if not isinstance(reply, dict):
                    continue
                text = reply.get("text") or ""
                if not clean_reply_text(text):
                    continue  # mirrors /reply-audio: unspeakable replies skip
                reply_id = project_store.reply_key(reply)
                if not isinstance(reply_id, str):
                    continue
                try:
                    key = reply_audio._key(sid, comment_id, reply_id,
                                           text, voice)
                except ValueError:
                    continue
                if reply_store.status(key) is not None:
                    continue  # ready/pending/error already tracked per voice
                jobs.append((comment_id, reply_id, text, key))
        if not jobs:
            return

        def run():
            deadline_all = time.monotonic() + 1800  # whole-pass safety cap
            for comment_id, reply_id, text, key in jobs:
                if time.monotonic() > deadline_all:
                    print(f"reply reprocess for voice {voice} gave up "
                          f"mid-queue ({len(jobs)} jobs)", file=sys.stderr)
                    return
                try:
                    status = reply_store.prepare(sid, comment_id,
                                                 reply_id, text, voice)
                    if status.get("state") == "error":
                        print(f"reply reprocess ({voice}/{reply_id or comment_id}): "
                              f"{status.get('error')}", file=sys.stderr)
                        continue
                    # Wait out THIS job (the store processes FIFO); only a
                    # successful generation may be retained, matching the
                    # played-ACK retention rule for on-demand audio.
                    deadline = time.monotonic() + 600
                    while time.monotonic() < deadline:
                        current = reply_store.status(key)
                        if current is None or current.get("state") != "pending":
                            break
                        time.sleep(0.5)
                    current = reply_store.status(key)
                    if current and current.get("state") == "ready":
                        if load_config().get("reply_audio_save"):
                            reply_store.retain(key)
                    elif current:
                        print(f"reply reprocess ({voice}/{reply_id or comment_id}): "
                              f"{current.get('error') or current.get('state')}",
                              file=sys.stderr)
                except (OSError, RuntimeError, ValueError, TypeError) as e:
                    print(f"reply reprocess ({voice}/{reply_id or comment_id}) "
                          f"failed: {e}", file=sys.stderr)

        threading.Thread(target=run, daemon=True,
                         name="reply-reprocess").start()


    def network_status_payload(can_manage):
        return {
            "enabled": network_state["enabled"],
            "url": (f"http://{network_state['host']}:{network_state['port']}/"
                    if network_state["enabled"] else None),
            "host": network_state["host"] if network_state["enabled"] else None,
            "port": network_state["port"] if network_state["enabled"] else None,
            "canManage": can_manage,
            "addresses": lan_addresses(),
        }

    def network_control_allowed(handler):
        """The sharing toggle is manageable only from the trusted loopback
        primary listener with an exact same-origin loopback browser Origin."""
        if not getattr(handler.server, "is_primary_listener", False):
            return False
        peer = handler.client_address[0] if handler.client_address else ""
        if peer not in ("127.0.0.1", "::1", "localhost"):
            return False
        origin = handler.headers.get("Origin")
        if not origin:
            return False
        try:
            parsed = urllib.parse.urlparse(origin)
        except ValueError:
            return False
        return (parsed.scheme == "http" and not parsed.path and
                not parsed.params and not parsed.query and
                not parsed.fragment and
                parsed.netloc.lower() in (expected_authority,
                                          f"localhost:{port}"))

    def can_manage_network(handler):
        return (getattr(handler.server, "is_primary_listener", False) and
                handler.client_address and
                handler.client_address[0] in ("127.0.0.1", "::1", "localhost"))

    def enable_network_sharing():
        """Start the opt-in LAN listener on a real physical address with an
        ephemeral free port. Any failure leaves sharing off."""
        if network_state["enabled"]:
            return None
        addresses = lan_addresses()
        if not addresses:
            return ("no physical LAN address found on this machine "
                    "(VPN/virtual interfaces are excluded)")
        host = addresses[0]
        try:
            lan_server = http.server.ThreadingHTTPServer((host, 0), Handler)
        except OSError as e:
            return f"could not listen on {host}: {e}"
        lan_server.expected_authority = f"{host}:{lan_server.server_address[1]}"
        lan_server.is_primary_listener = False
        lan_server.allow_localhost_alias = False
        lan_server.daemon_threads = True
        thread = threading.Thread(target=lan_server.serve_forever, daemon=True)
        network_state.update({"enabled": True, "server": lan_server,
                              "thread": thread, "host": host,
                              "port": lan_server.server_address[1]})
        thread.start()
        return None

    def disable_network_sharing():
        lan_server = network_state.get("server")
        thread = network_state.get("thread")
        if lan_server is not None:
            with contextlib.suppress(Exception):
                lan_server.shutdown()
            with contextlib.suppress(Exception):
                lan_server.server_close()
        if thread is not None:
            thread.join(timeout=2)
        network_state.update({"enabled": False, "server": None,
                              "thread": None, "host": None, "port": None})

    registered_contexts = {}
    import threading
    registered_context_lock = threading.RLock()
    def load_registered_session(sid):
        if (not project_root or not isinstance(sid, str) or not sid or
                sid in (".", "..") or "/" in sid or "\\" in sid or "\0" in sid):
            return None
        try:
            state = project_store.read_state(project_root)
            entry = next((item for item in state["sessions"] if item.get("id") == sid), None)
            if entry is None:
                return None
            directory = project_store.session_directory(project_root, sid)
            if not directory or not os.path.isdir(directory):
                return None
            metadata_path = os.path.join(directory, "session.json")
            blocks_path = os.path.join(directory, "blocks.json")
            narration_path = os.path.join(directory, "narration.txt")
            with open(metadata_path, encoding="utf-8") as f:
                metadata = json.load(f)
            with open(blocks_path, encoding="utf-8") as f:
                registered_blocks = json.load(f)
            if (not isinstance(metadata, dict) or not isinstance(registered_blocks, dict) or
                    not isinstance(registered_blocks.get("units"), list) or
                    not os.path.isfile(os.path.join(directory, "manifest.json")) or
                    not os.path.isfile(narration_path)):
                return None
            with registered_context_lock:
                context_key = (sid, directory)
                registered_hooks = registered_contexts.get(context_key)
                if registered_hooks is None:
                    registered_hooks = hooks if directory == os.path.realpath(session_dir) else None
                    if registered_hooks is None:
                        registered_hooks = {"preview": make_preview_cb(directory)}
                        if kokoro_ready():
                            cfg = load_config()
                            _, chunks = build_chunks(narration_path)
                            job = streaming_job(
                                directory, chunks,
                                cfg.get("voice") or KOKORO_PINNED["default_voice"],
                                float(cfg.get("speed") or 1.0),
                                int(cfg.get("threads") or 4), narration_path)
                            _, registered_hooks["runtime"] = \
                                make_session_runtime(directory, job)
                    registered_contexts[context_key] = registered_hooks
            registered_title = metadata.get("title") or sid
            return (directory, narration_path, registered_blocks, registered_hooks,
                    registered_title)
        except (OSError, ValueError, TypeError, KeyError):
            return None

    def route_path(handler):
        parsed = urllib.parse.urlsplit(handler.path)
        path = parsed.path
        if path.startswith("/session/"):
            parts = path.split("/")
            if len(parts) < 3 or not parts[2]:
                send_error(handler, 404, "session not found")
                return None
            sid = urllib.parse.unquote(parts[2])
            if not sid or sid in (".", "..") or "/" in sid or "\\" in sid or "\0" in sid:
                send_error(handler, 404, "session not found")
                return None
            selected = load_registered_session(sid)
            if selected is None:
                send_error(handler, 404, "session not found or unusable")
                return None
            handler.session_dir, handler.doc_path, handler.blocks, handler.hooks, handler.title = selected
            handler.session_id = sid
            subpath = "/" + "/".join(parts[3:]) if len(parts) > 3 else "/"
            if subpath in ("/", "/index.html"):
                return "/__player_entry__"
            return subpath
        handler.session_dir = session_dir
        handler.doc_path = doc_path
        handler.blocks = blocks
        handler.hooks = hooks
        handler.title = title
        handler.session_id = session_id
        return path

    def emit(event_type, data=None, directory=None, sid=None):
        selected_dir = directory or session_dir
        selected_id = sid or session_id
        if project_root:
            return project_store.emit_event(project_root, selected_dir, event_type, selected_id, data)
        return project_store.event(event_type, selected_id, data)

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, fmt, *a):  # quiet
            pass

        def send_bytes(self, data, ctype):
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def send_media(self, path, ctype):
            """Serve a file honoring Range requests (media seeking needs 206
            Partial Content; answering 200 with the full file makes browsers
            restart playback from zero on every seek)."""
            size = os.path.getsize(path)
            range_header = self.headers.get("Range")
            start, end = 0, size - 1
            partial = False
            if range_header:
                m = re.match(r"bytes=(\d*)-(\d*)", range_header.strip())
                if m and (m.group(1) or m.group(2)):
                    start = int(m.group(1) or 0)
                    end = int(m.group(2) or size - 1)
                    end = min(end, size - 1)
                    partial = start <= end
            if partial:
                length = end - start + 1
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            else:
                start, end = 0, size - 1
                length = size
                self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(length))
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            with open(path, "rb") as f:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    block = f.read(min(65536, remaining))
                    if not block:
                        break
                    self.wfile.write(block)
                    remaining -= len(block)

        def do_GET(self):

            path = route_path(self)
            if path is None:
                return
            session_dir, doc_path, blocks, hooks, title = (
                self.session_dir, self.doc_path, self.blocks, self.hooks, self.title
            )
            session_id = self.session_id
            if path == "/__player_entry__":
                request = urllib.parse.urlsplit(self.path)
                query = [(key, value) for key, value in
                         urllib.parse.parse_qsl(request.query, keep_blank_values=True)
                         if key != "session"]
                query.append(("session", session_id))
                self.send_response(302)
                self.send_header("Location", "/?" + urllib.parse.urlencode(query))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
            elif path == "/" or path == "/index.html":
                with open(player_path, "rb") as f:
                    self.send_bytes(f.read(), "text/html; charset=utf-8")
            elif path == "/manifest.json":
                p = os.path.join(session_dir, "manifest.json")
                data = None
                if os.path.isfile(p):
                    with open(p, "rb") as f:
                        data = f.read()
                else:
                    # No active manifest yet (first render, pre-first-chunk):
                    # fall back to the in-flight voice's pending manifest so
                    # the session still bootstraps honestly.
                    rt = (self.hooks or {}).get("runtime")
                    pend = rt["pending"]() if rt else None
                    if pend:
                        vp = os.path.join(session_dir, "voices",
                                          os.path.basename(pend["voice"]),
                                          "manifest.json")
                        if os.path.isfile(vp):
                            with open(vp, "rb") as f:
                                data = f.read()
                if data is None:
                    data = b'{"complete":false,"chunks":[]}'
                rt = (self.hooks or {}).get("runtime")
                pend = rt["pending"]() if rt else None
                if pend:
                    try:
                        body = json.loads(data)
                    except ValueError:
                        body = {"complete": False, "chunks": []}
                    body["pending"] = pend
                    data = json.dumps(body, ensure_ascii=False).encode()
                self.send_bytes(data, "application/json")
            elif path == "/title":
                self.send_bytes(
                    (title or os.path.splitext(os.path.basename(doc_path))[0]).encode(),
                    "text/plain; charset=utf-8",
                )
            elif path == "/text.json":
                self.send_bytes(
                    json.dumps(blocks, ensure_ascii=False).encode(),
                    "application/json",
                )
            elif path == "/project.json" and project_root:
                try:
                    manifest_path = os.path.join(session_dir, "manifest.json")
                    if os.path.isfile(manifest_path):
                        with open(manifest_path, encoding="utf-8") as f:
                            manifest = json.load(f)
                        full_recording = manifest.get("full")
                        duration = (
                            full_recording.get("duration")
                            if full_recording is not None
                            else None
                        )
                        voice = manifest.get("voice")
                        if duration is not None or voice is not None:
                            def refresh(data):
                                item = next((s for s in data["sessions"] if s.get("id") == session_id), None)
                                if item:
                                    if duration is not None:
                                        item["duration"] = duration
                                    if voice is not None:
                                        item["voice"] = voice
                            project_store.update(project_root, refresh)
                    project_store.drain_pending(project_root)
                    state = project_store.read_state(project_root)
                    state.pop("_pendingEvents", None)
                    state["currentSessionId"] = session_id
                    self.send_bytes(json.dumps(state, ensure_ascii=False).encode(), "application/json")
                except (OSError, ValueError, TypeError) as e:
                    send_error(self, 500, str(e))
            elif path == "/events" and project_root:
                try:
                    project_store.drain_pending(project_root)
                    with open(os.path.join(session_dir, "events.jsonl"), encoding="utf-8") as f:
                        data = [json.loads(line) for line in f if line.strip()]
                    self.send_bytes(json.dumps(data).encode(), "application/json")
                except FileNotFoundError:
                    self.send_bytes(b"[]", "application/json")
                except (OSError, ValueError, TypeError) as e:
                    send_error(self, 500, str(e))
            elif path == "/settings":
                cfg = load_config()
                self.send_bytes(
                    json.dumps({k: cfg.get(k) for k in UI_KEYS}).encode(),
                    "application/json",
                )
            elif path == "/session":
                self.send_bytes(session_id.encode(), "text/plain; charset=utf-8")
            elif path == "/reply-audio-usage":
                if reply_store is None:
                    send_error(self, 503, "reply audio unavailable")
                    return
                self.send_bytes(json.dumps(reply_store.usage()).encode(),
                                "application/json")
            elif path == "/network-sharing":
                self.send_bytes(
                    json.dumps(network_status_payload(can_manage_network(self))).encode(),
                    "application/json")
            elif path == "/dictation":
                self.send_bytes(
                    json.dumps({"available": stt_ready(), "live": stt_live_ready()}).encode(),
                    "application/json")
            elif path == "/comment-history":
                if not project_root:
                    send_error(self, 404, "project unavailable")
                    return
                query = urllib.parse.parse_qs(
                    urllib.parse.urlsplit(self.path).query, keep_blank_values=True)
                thread = (query.get("thread") or [""])[0]
                if not thread:
                    send_error(self, 400, "missing thread id")
                    return
                # Owned resource: a session-qualified thread id may only be
                # read from its own routed session scope.
                if ":" in thread and thread.split(":", 1)[0] != session_id:
                    send_error(self, 404, "thread not found")
                    return
                try:
                    history = project_store.comment_history(
                        project_root, session_id, thread)
                except (OSError, ValueError, TypeError) as e:
                    send_error(self, 500, str(e))
                    return
                self.send_bytes(json.dumps(history, ensure_ascii=False).encode(),
                                "application/json")
            elif path.startswith("/reply-audio/"):
                raw = path[len("/reply-audio/"):]
                media = raw.endswith(".wav")
                key = urllib.parse.unquote(raw[:-4] if media else raw)
                if not key or "/" in key or "\0" in key:
                    send_error(self, 404, "audio not found")
                    return
                if reply_store is None:
                    send_error(self, 503, "reply audio unavailable")
                    return
                record = reply_store.record(key)
                if record is None or record.get("sessionId") != session_id:
                    send_error(self, 404, "audio not found")
                    return
                try:
                    current = reply_target_current(record)
                except (OSError, ValueError, TypeError) as e:
                    send_error(self, 500, str(e))
                    return
                if not current:
                    release_stale_temp(key, record)
                    send_error(self, 404, "reply no longer available")
                    return
                if media:
                    wav = reply_store.path(key)
                    if wav is None:
                        send_error(self, 404, "audio not ready")
                        return
                    self.send_media(wav, "audio/wav")
                else:
                    payload = dict(reply_store.status(key) or {})
                    payload.update(reply_audio_urls(record.get("sessionId"), key))
                    self.send_bytes(json.dumps(payload).encode(), "application/json")
            elif path == "/voices.json":
                rt = (self.hooks or {}).get("runtime")
                pending_voice = None
                if rt:
                    pend = rt["pending"]()
                    if pend:
                        pending_voice = pend["voice"]
                voices_dir = os.path.join(session_dir, "voices")
                payload_voices = []
                for vid, name, gender, nat, lang in VOICE_CATALOG:
                    saved = False
                    vmanifest = os.path.join(voices_dir, vid, "manifest.json")
                    if os.path.isfile(vmanifest):
                        try:
                            with open(vmanifest, encoding="utf-8") as f:
                                saved = json.load(f).get("complete") is True
                        except (OSError, ValueError, TypeError):
                            saved = False
                    payload_voices.append(
                        {"id": vid, "name": name, "gender": gender,
                         "nationality": nat, "lang": lang, "saved": saved}
                    )
                self.send_bytes(
                    json.dumps(
                        {
                            "current": active_voice_of(session_dir),
                            "pending": pending_voice,
                            "voices": payload_voices,
                            "storage": voice_storage_usage(session_dir),
                            "languages": [
                                {"code": code, "label": label}
                                for code, label in LANGUAGES
                            ],
                        }
                    ).encode(),
                    "application/json",
                )
            elif path.startswith("/audio/") or path.startswith("/subs/"):
                rel = urllib.parse.unquote(
                    path[len("/audio/"):] if path.startswith("/audio/")
                    else path[len("/subs/"):])
                ctype = "audio/wav" if path.startswith("/audio/") else "text/vtt"
                p = session_root_file(session_dir, rel)
                if p is not None and not os.path.isfile(p) and "/" not in rel:
                    # Bare legacy names: the one-time per-voice migration
                    # moves root media into voices/<active>/ and rewrites
                    # the manifest, but a manifest written afterwards (an
                    # older worker, an interrupted migration, or any
                    # external progressive writer listing bare names) must
                    # still play — serve the moved copy from the active
                    # voice directory.
                    p = session_root_file(
                        session_dir, "voices/" + active_voice_of(session_dir)
                        + "/" + rel)
                if p and os.path.isfile(p):
                    self.send_media(p, ctype)
                else:
                    self.send_response(404)
                    self.end_headers()
            else:
                self.send_response(404)
                self.end_headers()

        def do_POST(self):

            path = route_path(self)
            if path is None:
                return
            session_dir, doc_path, blocks, hooks, title = (
                self.session_dir, self.doc_path, self.blocks, self.hooks, self.title
            )
            session_id = self.session_id
            if path == "/network-sharing":
                if not network_control_allowed(self):
                    send_error(self, 403, "network sharing control rejected")
                    return
                try:
                    body = read_json_body(self)
                    if (not isinstance(body, dict) or set(body) != {"enabled"} or
                            not isinstance(body["enabled"], bool)):
                        raise RequestError("expected {enabled: true|false}")
                except RequestError as e:
                    send_error(self, 400, str(e))
                    return
                if body["enabled"] and not network_state["enabled"]:
                    error = enable_network_sharing()
                    if error:
                        send_error(self, 500, error)
                        return
                elif not body["enabled"] and network_state["enabled"]:
                    disable_network_sharing()
                self.send_bytes(
                    json.dumps(network_status_payload(can_manage_network(self))).encode(),
                    "application/json")
                return
            if path == "/transcribe/stream":
                if not local_mutation_request(self):
                    send_error(self, 403, "cross-origin mutation rejected")
                    return
                try:
                    size = int(self.headers.get("Content-Length") or 0)
                except ValueError:
                    size = -1
                if size < 0 or size > MAX_STREAM_CHUNK_BYTES:
                    send_error(self, 400, "expected raw 16-bit PCM (max 1 MB)")
                    return
                pcm = self.rfile.read(size)
                query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
                sid = query.get("sid", [""])[0]
                language = query.get("language", [""])[0]
                try:
                    rate = int(query.get("rate", ["16000"])[0])
                except ValueError:
                    rate = 0
                if not re.fullmatch(r"[A-Za-z0-9_-]{1,40}", sid):
                    send_error(self, 400, "sid must be 1-40 letters, digits, - or _")
                    return
                if language and not re.fullmatch(r"[a-z]{2,3}", language):
                    send_error(self, 400, "language must be a 2-3 letter code")
                    return
                if not 8000 <= rate <= 384000 or size % 2:
                    send_error(self, 400, "rate must be 8000-384000 and PCM 16-bit")
                    return
                if not size and not query.get("end"):
                    send_error(self, 400, "empty body: send PCM audio, or end=1 to end the phrase")
                    return
                try:
                    result = transcribe_stream(sid, None if query.get("end") else pcm,
                                               rate, language or None)
                except RuntimeError as e:
                    send_error(self, 503, str(e))
                    return
                self.send_bytes(json.dumps(result, ensure_ascii=False).encode("utf-8"),
                                "application/json")
                return
            if path == "/transcribe":
                if not local_mutation_request(self):
                    send_error(self, 403, "cross-origin mutation rejected")
                    return
                try:
                    size = int(self.headers.get("Content-Length") or 0)
                except ValueError:
                    size = -1
                if size < 12 or size > MAX_TRANSCRIBE_BYTES:
                    send_error(self, 400, "expected a WAV body (max 24 MB)")
                    return
                audio = self.rfile.read(size)
                if audio[:4] != b"RIFF" or audio[8:12] != b"WAVE":
                    send_error(self, 400, "body is not a WAV file")
                    return
                query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
                language = query.get("language", [""])[0]
                if language and not re.fullmatch(r"[a-z]{2,3}", language):
                    send_error(self, 400, "language must be a 2-3 letter code")
                    return
                task = query.get("task", ["transcribe"])[0]
                if task not in ("transcribe", "translate"):
                    send_error(self, 400, "task must be transcribe or translate")
                    return
                try:
                    result = transcribe(audio, language or None, task)
                except RuntimeError as e:
                    send_error(self, 503, str(e))
                    return
                self.send_bytes(json.dumps(result, ensure_ascii=False).encode("utf-8"),
                                "application/json")
                return
            if path == "/message-star":
                if not local_mutation_request(self):
                    send_error(self, 403, "cross-origin mutation rejected")
                    return
                if not project_root:
                    send_error(self, 400, "project unavailable")
                    return
                try:
                    body = read_json_body(self)
                    if (not isinstance(body, dict) or
                            not set(body) <= {"commentId", "replyId", "starred"} or
                            "commentId" not in body or "starred" not in body):
                        raise RequestError(
                            "expected {commentId, replyId: null|string, starred: bool}")
                    # Owned resource: only the routed session's own comments
                    # may be starred through this route.
                    owner = find_project_comment(body["commentId"])
                    if owner is None or owner.get("sessionId") != session_id:
                        send_error(self, 404, "comment not found")
                        return
                    try:
                        comment = project_store.set_message_star(
                            project_root, body["commentId"],
                            body.get("replyId"), body["starred"])
                    except KeyError:
                        send_error(self, 404, "comment or reply not found")
                        return
                    except ValueError as e:
                        send_error(self, 400, str(e))
                        return
                    self.send_bytes(json.dumps({"comment": comment},
                                               ensure_ascii=False).encode("utf-8"),
                                    "application/json")
                except RequestError as e:
                    send_error(self, 400, str(e))
                except (OSError, ValueError, TypeError) as e:
                    send_error(self, 500, str(e))
                return
            if path == "/reply-audio" or (path.startswith("/reply-audio/") and
                                          path.endswith("/played")):
                if not local_mutation_request(self):
                    send_error(self, 403, "cross-origin mutation rejected")
                    return
                if not project_root or reply_store is None:
                    send_error(self, 503, "reply audio unavailable")
                    return
                if path == "/reply-audio":
                    try:
                        body = read_json_body(self)
                        if (not isinstance(body, dict) or
                                set(body) != {"commentId", "replyId"}):
                            raise RequestError("expected {commentId, replyId}")
                        comment, reply = find_project_reply(
                            body["commentId"], body["replyId"])
                        if (comment is None or reply is None or
                                comment.get("sessionId") != session_id):
                            send_error(self, 404, "reply not found")
                            return
                        spoken = clean_reply_text(reply.get("text") or "")
                        if not spoken:
                            send_error(self, 400,
                                       "reply has no speakable text")
                            return
                        cfg = load_config()
                        voice = cfg.get("voice") or KOKORO_PINNED["default_voice"]
                        status = reply_store.prepare(
                            session_id, comment["id"], body["replyId"],
                            reply.get("text") or "", voice)
                        payload = dict(status)
                        payload.update(reply_audio_urls(session_id, status["key"]))
                        code = {"ready": 200, "pending": 202}.get(
                            status.get("state"), 500)
                        self.send_response(code)
                        data = json.dumps(payload).encode()
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(data)))
                        self.send_header("Cache-Control", "no-store")
                        self.end_headers()
                        self.wfile.write(data)
                    except RequestError as e:
                        send_error(self, 400, str(e))
                    except (OSError, ValueError, TypeError) as e:
                        send_error(self, 500, str(e))
                    return
                key = urllib.parse.unquote(
                    path[len("/reply-audio/"):-len("/played")])
                record = reply_store.record(key)
                if record is None or record.get("sessionId") != session_id:
                    send_error(self, 404, "audio not found")
                    return
                try:
                    current = reply_target_current(record)
                except (OSError, ValueError, TypeError) as e:
                    send_error(self, 500, str(e))
                    return
                if not current:
                    release_stale_temp(key, record)
                    send_error(self, 404, "reply no longer available")
                    return
                try:
                    if load_config().get("reply_audio_save"):
                        status = reply_store.retain(key)
                    else:
                        status = reply_store.status(key)
                    payload = dict(status or {})
                    payload.update(reply_audio_urls(record.get("sessionId"), key))
                    self.send_bytes(json.dumps(payload).encode(), "application/json")
                except (OSError, RuntimeError, ValueError, TypeError) as e:
                    send_error(self, 500, str(e))
                return
            if path == "/comments" and not local_mutation_request(self):
                send_error(self, 403, "cross-origin mutation rejected")
                return
            if path == "/comments":
                if not project_root:
                    send_error(self, 400, "project unavailable")
                    return
                try:
                    body = read_json_body(self)
                    if not isinstance(body, dict) or set(body) != {"units", "text"}:
                        raise RequestError("expected units range and text")
                    units = body["units"]
                    if (not isinstance(units, list) or len(units) != 2 or
                            any(type(x) is not int for x in units) or units[0] < 0 or
                            units[1] < units[0] or units[1] >= len(blocks["units"])):
                        raise RequestError("invalid inclusive unit range")
                    text = validate_comment_text(body["text"])
                    times = cues_for(*units, directory=session_dir)
                    if times is None:
                        raise RequestError("timing not available for this range yet")
                    comment = {
                        "id": project_store.session_id(),
                        "sessionId": session_id,
                        "threadId": f"{session_id}:{units[0]}:{units[1]}",
                        "units": list(units),
                        "times": times,
                        "excerpt": " ".join(blocks["units"][units[0]:units[1] + 1]),
                        "text": text,
                        "createdAt": project_store.now(),
                        "updatedAt": project_store.now(),
                        "replies": [],
                    }

                    def add_comment(state):
                        state["comments"].append(comment)
                        return comment, "comment.created", {
                            "commentId": comment["id"],
                            "threadId": comment["threadId"],
                            "comment": comment,
                        }

                    saved, _ = project_store.update_with_event(
                        project_root, session_dir, add_comment,
                        lambda kind, data: project_store.event(kind, session_id, data)
                    )
                    payload = json.dumps({"comment": saved}, ensure_ascii=False).encode("utf-8")
                    self.send_response(201)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(payload)))
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    self.wfile.write(payload)
                except RequestError as e:
                    send_error(self, 400, str(e))
                except (OSError, ValueError, TypeError) as e:
                    send_error(self, 500, str(e))
                return
            if path in ("/marks", "/events") and not local_mutation_request(self):
                send_error(self, 403, "cross-origin mutation rejected")
                return
            if path in ("/marks", "/events"):
                if not project_root:
                    send_error(self, 400, "project unavailable")
                    return
                try:
                    if (self.headers.get("Content-Type") or "").split(";")[0].lower() != "application/json":
                        raise RequestError("Content-Type must be application/json")
                    try:
                        size = int(self.headers.get("Content-Length") or 0)
                    except ValueError as e:
                        raise RequestError("invalid request size") from e
                    if size < 0 or size > 65536:
                        raise RequestError("invalid request size")
                    try:
                        body = json.loads(self.rfile.read(size))
                    except (ValueError, UnicodeDecodeError) as e:
                        raise RequestError("invalid JSON") from e
                    if path == "/marks":
                        if not isinstance(body, dict) or set(body) != {"units"}:
                            raise RequestError("expected units range")
                        units = body["units"]
                        if (not isinstance(units, list) or len(units) != 2 or
                                any(type(x) is not int for x in units) or units[0] < 0 or
                                units[1] < units[0] or units[1] >= len(blocks["units"])):
                            raise RequestError("invalid inclusive unit range")
                        times = cues_for(*units, directory=session_dir)
                        if times is None:
                            raise RequestError("timing not available for this range yet")
                        mark = {"id": project_store.session_id(), "sessionId": session_id,
                                "units": units, "times": times,
                                "excerpt": " ".join(blocks["units"][units[0]:units[1]+1]),
                                "createdAt": project_store.now()}
                        def add(state):
                            prior = next((m for m in state["marks"] if m.get("sessionId") == session_id and m.get("units") == units), None)
                            if prior:
                                return prior, None, None
                            state["marks"].append(mark)
                            return mark, "mark.added", {"markId": mark["id"], "units": units}
                        saved, _ = project_store.update_with_event(
                            project_root, session_dir, add,
                            lambda kind, data: project_store.event(kind, session_id, data)
                        )
                        self.send_bytes(json.dumps({"mark": saved}, ensure_ascii=False).encode(), "application/json")
                        return
                    if body != {"type": "playback.finished"}:
                        raise RequestError("unsupported event type")
                    self.send_bytes(json.dumps({"event": emit("playback.finished", directory=session_dir, sid=session_id)}).encode(), "application/json")
                    return
                except RequestError as e:
                    send_error(self, 400, str(e))
                    return
                except (OSError, ValueError, TypeError) as e:
                    send_error(self, 500, str(e))
                    return
            if path not in ("/reprocess", "/reprocess/cancel", "/activate",
                            "/preview", "/settings", "/voices/clear"):
                self.send_response(404)
                self.end_headers()
                return
            try:
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(length) or b"{}")
            except ValueError:
                body = {}
            if path == "/settings":
                if not isinstance(body, dict):
                    body = {}
                try:
                    for k, v in body.items():
                        if k not in UI_KEYS:
                            raise ValueError(f"unknown setting '{k}'")
                        if k == "voice_prefs" and isinstance(v, dict):
                            # merge: a tab with a stale map must not erase
                            # other languages' remembered voices
                            v = {**load_voice_prefs(), **v}
                        save_config_key(k, v)
                    cfg = load_config()
                    self.send_bytes(
                        json.dumps({k: cfg.get(k) for k in UI_KEYS}).encode(),
                        "application/json",
                    )
                except ValueError as e:
                    self.send_bytes(json.dumps({"error": str(e)}).encode(),
                                    "application/json")
                return
            rt = (hooks or {}).get("runtime")
            if path == "/reprocess/cancel":
                if not rt:
                    self.send_bytes(json.dumps(
                        {"error": "cancel needs a live serve/listen session"}
                    ).encode(), "application/json")
                    return
                rt["cancel"]()
                self.send_bytes(json.dumps({"cancelled": True}).encode(),
                                "application/json")
                return
            if path == "/voices/clear":
                # Explicit, scoped deletion of saved per-voice audio. The
                # active voice and any voice whose generation is pending
                # are never touched (409); anything else under voices/ is
                # fair game, one voice or all at once.
                # decide AND delete under the runtime lock: an activate on
                # another request thread must not slip in between
                with (rt["lock"] if rt else contextlib.nullcontext()):
                    active = active_voice_of(session_dir)
                    pend = rt["pending"]() if rt else None
                    pending_voice = pend["voice"] if pend else None
                    voices_dir = os.path.join(session_dir, "voices")

                    def clear_blocked(name):
                        return name == active or name == pending_voice

                    if body.get("all") is True:
                        cleared, failures = [], []
                        if os.path.isdir(voices_dir):
                            for name in sorted(os.listdir(voices_dir)):
                                vdir = os.path.join(voices_dir, name)
                                if not os.path.isdir(vdir) or clear_blocked(name):
                                    continue
                                try:
                                    shutil.rmtree(vdir)
                                    cleared.append(name)
                                except OSError as e:
                                    failures.append(f"{name}: {e}")
                        if failures:
                            send_error(self, 500, "; ".join(failures))
                        else:
                            self.send_bytes(
                                json.dumps({"cleared": cleared}).encode(),
                                "application/json")
                        return
                    clear_voice = body.get("voice")
                    if (not isinstance(clear_voice, str) or
                            clear_voice not in VOICE_IDS):
                        send_error(self, 400, "unknown voice")
                        return
                    if clear_blocked(clear_voice):
                        self.send_response(409)
                        data = json.dumps(
                            {"error": "voice is active or its generation is "
                                      "pending"}).encode()
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(data)))
                        self.send_header("Cache-Control", "no-store")
                        self.end_headers()
                        self.wfile.write(data)
                        return
                    vdir = os.path.join(voices_dir, clear_voice)
                    cleared = []
                    if os.path.isdir(vdir):
                        try:
                            shutil.rmtree(vdir)
                            cleared.append(clear_voice)
                        except OSError as e:
                            send_error(self, 500, str(e))
                            return
                    self.send_bytes(json.dumps({"cleared": cleared}).encode(),
                                    "application/json")
                    return
            voice = body.get("voice")
            if not voice or voice not in VOICE_IDS:
                self.send_bytes(json.dumps({"error": "unknown voice"}).encode(),
                                "application/json")
                return
            if path == "/preview":
                cb = (hooks or {}).get("preview")
                if not cb:
                    self.send_bytes(json.dumps({"error": "preview unavailable"}).encode(),
                                    "application/json")
                    return
                self.send_bytes(json.dumps(cb(voice)).encode(), "application/json")
                return
            if path == "/activate":
                if not rt:
                    self.send_bytes(json.dumps(
                        {"error": "activation needs a live serve/listen session"}
                    ).encode(), "application/json")
                    return
                if rt["activate"](voice):
                    # the voice that actually became active is the one
                    # future listens and reply audio use (not a merely
                    # requested, possibly reverted, one). The outgoing
                    # voice's audio is deleted by the player AFTER its swap
                    # lands (POST /voices/clear), never here: the old chunk
                    # may still be playing.
                    save_config_key("voice", voice)
                    cfg = load_config()
                    if cfg.get("reprocess_replies"):
                        reprocess_replies_in_background(voice, session_id)
                    self.send_bytes(json.dumps({"active": voice}).encode(),
                                    "application/json")
                else:
                    self.send_response(409)
                    data = json.dumps(
                        {"error": "voice has no synthesized audio yet"}
                    ).encode()
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(data)))
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    self.wfile.write(data)
                return
            # POST /reprocess — re-synthesize `voice` into voices/<voice>/
            # WITHOUT flipping the active voice; the player flips via
            # /activate once it decides to swap.
            if not rt:
                self.send_bytes(
                    json.dumps(
                        {"error": "re-processing needs a live listen session; "
                                   "relaunch 'rtt.py listen <doc> --voice " + voice + "'"}
                    ).encode(),
                    "application/json",
                )
                return
            start_chunk = body.get("start_chunk", 1)
            if not isinstance(start_chunk, int) or isinstance(start_chunk, bool) \
                    or start_chunk < 1:
                self.send_bytes(json.dumps(
                    {"error": "start_chunk must be an integer >= 1"}
                ).encode(), "application/json")
                return
            if rt["reprocess"](voice, start_chunk):
                self.send_bytes(
                    json.dumps({"reprocessing": True, "voice": voice,
                                "start_chunk": start_chunk}).encode(),
                    "application/json")
            else:
                self.send_bytes(json.dumps({"error": "re-process failed to start"}).encode(),
                                "application/json")


        def do_PATCH(self):

            path = route_path(self)
            if path is None:
                return
            session_dir, doc_path, blocks, hooks, title = (
                self.session_dir, self.doc_path, self.blocks, self.hooks, self.title
            )
            session_id = self.session_id
            if path.startswith("/comments/") and not local_mutation_request(self):
                send_error(self, 403, "cross-origin mutation rejected")
                return
            if not project_root or not path.startswith("/comments/"):
                send_error(self, 404, "not found")
                return
            comment_id = path[len("/comments/"):]
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", comment_id):
                send_error(self, 400, "invalid comment id")
                return
            try:
                body = read_json_body(self)
                if not isinstance(body, dict) or set(body) != {"text"}:
                    raise RequestError("expected comment text")
                text = validate_comment_text(body["text"])

                def update_comment(state):
                    comment = next(
                        (item for item in state["comments"]
                         if item.get("id") == comment_id and item.get("sessionId") == session_id),
                        None,
                    )
                    if comment is None:
                        return None, None, None
                    comment["text"] = text
                    comment["updatedAt"] = project_store.now()
                    # An edit supersedes any acknowledged receipt; a spinner
                    # for an old revision must not linger after editing.
                    comment.pop("agentReceived", None)
                    return comment, "comment.updated", {
                        "commentId": comment_id,
                        "threadId": comment["threadId"],
                        "comment": comment,
                    }

                saved, _ = project_store.update_with_event(
                    project_root, session_dir, update_comment,
                    lambda kind, data: project_store.event(kind, session_id, data)
                )
                if saved is None:
                    send_error(self, 404, "comment not found")
                    return
                self.send_bytes(json.dumps({"comment": saved}, ensure_ascii=False).encode("utf-8"),
                                "application/json")
            except RequestError as e:
                send_error(self, 400, str(e))
            except (OSError, ValueError, TypeError) as e:
                send_error(self, 500, str(e))

        def do_DELETE(self):

            path = route_path(self)
            if path is None:
                return
            session_dir, doc_path, blocks, hooks, title = (
                self.session_dir, self.doc_path, self.blocks, self.hooks, self.title
            )
            session_id = self.session_id
            if path == "/reply-audio" or path.startswith("/reply-audio/"):
                if not local_mutation_request(self):
                    send_error(self, 403, "cross-origin mutation rejected")
                    return
                if not project_root or reply_store is None:
                    send_error(self, 503, "reply audio unavailable")
                    return
                try:
                    if path == "/reply-audio":
                        usage = reply_store.clear()
                        self.send_bytes(json.dumps(usage).encode(),
                                        "application/json")
                        return
                    key = urllib.parse.unquote(path[len("/reply-audio/"):])
                    record = reply_store.record(key)
                    if record is None or record.get("sessionId") != session_id:
                        send_error(self, 404, "audio not found")
                        return
                    if not reply_target_current(record):
                        release_stale_temp(key, record)
                        send_error(self, 404, "reply no longer available")
                        return
                    reply_store.release(key)
                    self.send_bytes(json.dumps({
                        "released": key,
                        "status": reply_store.status(key),
                    }).encode(), "application/json")
                except RequestError as e:
                    send_error(self, 400, str(e))
                except (OSError, RuntimeError, ValueError, TypeError) as e:
                    send_error(self, 500, str(e))
                return
            if path.startswith("/comments/") and not local_mutation_request(self):
                send_error(self, 403, "cross-origin mutation rejected")
                return
            if path.startswith("/comments/"):
                if not project_root:
                    send_error(self, 404, "not found")
                    return
                comment_id = path[len("/comments/"):]
                if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", comment_id):
                    send_error(self, 400, "invalid comment id")
                    return

                def remove_comment(state):
                    comment = next(
                        (item for item in state["comments"]
                         if item.get("id") == comment_id and item.get("sessionId") == session_id),
                        None,
                    )
                    if comment is None:
                        return None, None, None
                    state["comments"].remove(comment)
                    return comment, "comment.deleted", {
                        "commentId": comment_id,
                        "threadId": comment["threadId"],
                        "comment": comment,
                    }

                try:
                    deleted, _ = project_store.update_with_event(
                        project_root, session_dir, remove_comment,
                        lambda kind, data: project_store.event(kind, session_id, data)
                    )
                    if deleted is None:
                        send_error(self, 404, "comment not found")
                        return
                    self.send_bytes(json.dumps({"deleted": comment_id}).encode(),
                                    "application/json")
                except (OSError, ValueError, TypeError) as e:
                    send_error(self, 500, str(e))
                return
            if path.startswith("/marks/") and not local_mutation_request(self):
                send_error(self, 403, "cross-origin mutation rejected")
                return
            if not project_root or not path.startswith("/marks/"):
                send_error(self, 404, "not found")
                return
            mark_id = path[len("/marks/"):]
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", mark_id):
                send_error(self, 400, "invalid mark id")
                return
            def remove(state):
                mark = next((m for m in state["marks"] if m.get("id") == mark_id and m.get("sessionId") == session_id), None)
                if not mark:
                    return False, None, None
                state["marks"].remove(mark)
                return True, "mark.removed", {"markId": mark_id}
            try:
                deleted, _ = project_store.update_with_event(
                    project_root, session_dir, remove,
                    lambda kind, data: project_store.event(kind, session_id, data)
                )
                if not deleted:
                    send_error(self, 404, "mark not found")
                    return
                self.send_bytes(json.dumps({"deleted": mark_id}).encode(), "application/json")
            except (OSError, ValueError, TypeError) as e:
                send_error(self, 500, str(e))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.daemon_threads = True
    server.expected_authority = expected_authority
    server.is_primary_listener = True
    server.allow_localhost_alias = True
    server.reply_audio_store = reply_store
    server.disable_network_sharing = disable_network_sharing
    server.shutdown_reply_audio = (
        reply_store.shutdown if reply_store is not None else None)
    return server


def shutdown_server_extras(server):
    """Runtime stop: close the opt-in LAN listener and cancel temporary
    reply-audio work. Retained reply audio and session files survive."""
    if server is None:
        return
    with contextlib.suppress(Exception):
        server.disable_network_sharing()
    shutdown_store = getattr(server, "shutdown_reply_audio", None)
    if shutdown_store is not None:
        with contextlib.suppress(Exception):
            shutdown_store()


def migrate_session_layout(session_dir):
    """One-time legacy layout migration, idempotent and interruption-safe.

    Old sessions keep chunk_NNNN.wav/.vtt and full.* at the session root,
    with bare file names in manifest.json. The per-voice layout keeps every
    voice under voices/<voice_id>/ and session-root-relative ("voices/<id>/…")
    paths in the manifest. When root-level media exist — or the root
    manifest still has unprefixed paths, i.e. an earlier run was
    interrupted after moving the media — they are moved into voices/<voice>/
    (named by the root manifest voice, then session.json, default
    af_heart), the manifest paths gain the prefix, and session.json
    active_voice and the root manifest.json (a real copy of the active
    voice's manifest) are (re)written. The root manifest is written LAST:
    its prefixed paths are the commit marker, so re-running after an
    interruption at any point is safe (os.replace overwrites consistently)."""
    try:
        names = os.listdir(session_dir)
    except OSError:
        return
    media = [n for n in names
             if n.startswith("chunk_") or n.startswith("full.")]
    root_manifest = os.path.join(session_dir, "manifest.json")
    manifest = None
    try:
        with open(root_manifest, encoding="utf-8") as f:
            manifest = json.load(f)
    except (OSError, ValueError, TypeError):
        manifest = None

    def unprefixed(entry):
        return isinstance(entry, dict) and any(
            isinstance(entry.get(k), str) and entry[k]
            and not entry[k].startswith("voices/") for k in ("file", "subs"))

    partial = isinstance(manifest, dict) and (
        any(unprefixed(e) for e in manifest.get("chunks") or []) or
        unprefixed(manifest.get("full")))
    if not media and not partial:
        return
    voice = active_voice_of(session_dir)
    voice_dir = os.path.join(session_dir, "voices", voice)
    os.makedirs(voice_dir, exist_ok=True)
    prefix = f"voices/{voice}/"
    if isinstance(manifest, dict):
        def reprefix(entry):
            if not isinstance(entry, dict):
                return
            for key in ("file", "subs"):
                val = entry.get(key)
                if (isinstance(val, str) and val and
                        not val.startswith("voices/")):
                    entry[key] = prefix + os.path.basename(val)
        for entry in manifest.get("chunks") or []:
            reprefix(entry)
        if isinstance(manifest.get("full"), dict):
            reprefix(manifest["full"])
    for name in media:
        with contextlib.suppress(OSError):
            os.replace(os.path.join(session_dir, name),
                       os.path.join(voice_dir, name))
    if isinstance(manifest, dict):
        data = json.dumps(manifest, ensure_ascii=False)
        def write(dest):
            tmp = dest + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                f.write(data)
            os.replace(tmp, dest)
        write(os.path.join(voice_dir, "manifest.json"))
        update_session_json(session_dir, active_voice=voice)
        write(root_manifest)
    else:
        update_session_json(session_dir, active_voice=voice)
    print(f"migrated session to per-voice layout (active voice: {voice})",
          file=sys.stderr)


def make_session_runtime(session_dir, job, worker=None):
    """Spawn the synthesis worker and support voice re-processing.
    Shared by listen (live) and serve (replay) so the player's voice change
    re-synthesizes in BOTH modes — no 'relaunch in a terminal' dead ends.
    `worker` is an optional worker-script override (dependency injection;
    the test bootstrap uses it to substitute a controlled synth adapter).

    Media lives under voices/<voice_id>/ (see migrate_session_layout); the
    root manifest.json is a real copy of the ACTIVE voice's manifest, and
    re-processing never flips it — the player flips via activate(). Returns
    (spawn, runtime) where runtime exposes reprocess/cancel/activate/pending
    for the HTTP layer."""
    import threading

    p = kokoro_paths()
    if worker is None:
        worker = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                              "kokoro_worker.py")
    migrate_session_layout(session_dir)
    # procs: voice -> its running worker. Invariant: only the ACTIVE voice
    # (root_voice, possibly still backfilling after an early activate) and
    # the PENDING voice have a worker; leaving that set stops the worker.
    state = {"procs": {}, "pending": None, "cancelled": set(),
             "root_voice": active_voice_of(session_dir)}
    # serializes the root-manifest pointer (activate on the HTTP thread vs
    # report/watch/publish_failure on worker threads). ponytail: one coarse
    # lock for brief file copies; split it only if copies ever get slow.
    lock = threading.Lock()

    def stop(voice):
        """Detach (so its report thread never reads the kill as a failure)
        and kill one voice's worker."""
        proc = state["procs"].pop(voice, None)
        if proc and proc.poll() is None:
            proc.kill()

    def stop_stale(keep):
        """Stop every worker outside {root_voice, pending voice, keep}."""
        pend = state["pending"]
        live = {state["root_voice"], keep, pend["voice"] if pend else None}
        for voice in list(state["procs"]):
            if voice not in live:
                stop(voice)

    def job_out_dir(voice):
        return os.path.join(session_dir, "voices", voice)

    def publish_pending_manifest(voice, speed):
        """Atomically publish a valid IN-PROGRESS manifest in
        voices/<voice>/ BEFORE the worker starts (and before the reprocess
        ACK): an honest pending state guaranteed from chunk zero. Existing
        chunk entries are preserved so the worker's skip-existing matching
        (rapid A→B→A reuse, interrupted resumes) still works."""
        out_dir = job_out_dir(voice)
        os.makedirs(out_dir, exist_ok=True)
        chunks = []
        try:
            with open(os.path.join(out_dir, "manifest.json"),
                      encoding="utf-8") as f:
                old = json.load(f)
            # chunks synthesized at another speed must not be reused
            if (isinstance(old.get("chunks"), list) and
                    old.get("speed") == float(speed)):
                chunks = old["chunks"]
        except (OSError, ValueError, TypeError, AttributeError):
            pass
        manifest = {"complete": False, "chunks": chunks,
                    "voice": voice, "speed": float(speed)}
        tmp = os.path.join(out_dir, "manifest.json.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(manifest, f)
        os.replace(tmp, os.path.join(out_dir, "manifest.json"))

    def publish_failure(voice, speed, message):
        """Mark the voice's manifest as a TERMINAL failure (still
        schema-valid, still not complete) so a dead worker surfaces an
        honest error instead of an endless in-progress state. Keeps any
        partial chunks the worker streamed before dying; mirrors the error
        into the runtime pending block."""
        out_dir = job_out_dir(voice)
        manifest = None
        try:
            with open(os.path.join(out_dir, "manifest.json"),
                      encoding="utf-8") as f:
                manifest = json.load(f)
        except (OSError, ValueError, TypeError):
            manifest = None
        if not isinstance(manifest, dict):
            manifest = {"chunks": [], "voice": voice,
                        "speed": float(speed)}
        manifest["complete"] = False
        manifest["error"] = message
        tmp = os.path.join(out_dir, "manifest.json.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(manifest, f)
        os.replace(tmp, os.path.join(out_dir, "manifest.json"))
        pend = state["pending"]
        if pend and pend["voice"] == voice:
            pend["error"] = message
        # the player polls the ROOT manifest: an active voice's failure
        # (watch() has already stopped mirroring) must reach it
        with lock:
            if state["root_voice"] == voice:
                copy_manifest_to_root(out_dir)

    def copy_manifest_to_root(out_dir):
        """Mirror a voice manifest onto the root manifest.json (the root
        file is a REAL copy of the active voice's manifest)."""
        src = os.path.join(out_dir, "manifest.json")
        if not os.path.isfile(src):
            return False
        try:
            with open(src, "rb") as f:
                data = f.read()
            tmp = os.path.join(session_dir, "manifest.json.tmp")
            with open(tmp, "wb") as f:
                f.write(data)
            os.replace(tmp, os.path.join(session_dir, "manifest.json"))
            return True
        except OSError:
            return False

    def spawn_with(run_voice, start_chunk=None):
        out_dir = job_out_dir(run_voice)
        os.makedirs(out_dir, exist_ok=True)
        run_job = dict(job)
        run_job.update({
            "voice": run_voice,
            "lang": voice_lang(run_voice),
            "out_dir": out_dir,
            "relPrefix": f"voices/{run_voice}/",
        })
        run_job.pop("chunkDir", None)
        if start_chunk is not None:
            run_job["start_chunk"] = start_chunk
        publish_pending_manifest(run_voice, run_job.get("speed", 1.0))
        # First render of a fresh session: no root manifest exists yet, so
        # publish the pending one there too — the session bootstraps into
        # an honest pending state instead of a 404. Re-processing an
        # existing session never touches the root manifest here.
        if not os.path.isfile(os.path.join(session_dir, "manifest.json")):
            copy_manifest_to_root(out_dir)
            state["root_voice"] = run_voice
        proc = subprocess.Popen(
            [p["python"], worker],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
        )
        proc.stdin.write(json.dumps(run_job).encode())
        proc.stdin.close()
        state["procs"][run_voice] = proc

        def report():
            stats = None
            for raw in proc.stdout:
                line = raw.decode(errors="replace").strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if "done" in msg and "total" in msg:
                    # Per-chunk progress: advance the runtime pending block
                    # (done counts priority-ordered contiguous chunks).
                    # (current worker only: a superseded same-voice worker's
                    # buffered lines must not overwrite the new block)
                    pend = state["pending"]
                    if (state["procs"].get(run_voice) is proc and pend
                            and pend["voice"] == msg.get("voice")):
                        pend["done"] = msg["done"]
                        pend["total"] = msg["total"]
                elif "audioSeconds" in msg:
                    stats = msg
            proc.wait()
            if stats is not None:
                print(
                    f"synthesis complete: {stats['audioSeconds']}s audio in "
                    f"{stats['synthS']}s ({stats['realtimeFactor']}x realtime, "
                    f"{stats['threads']} threads); full file: {stats['out']}"
                )
                with lock:
                    if state["procs"].get(run_voice) is not proc:
                        return  # superseded: its files may be rewritten
                    del state["procs"][run_voice]
                    if state["root_voice"] == run_voice:
                        copy_manifest_to_root(out_dir)
                        update_session_json(session_dir,
                                            active_voice=run_voice)
                    pend = state["pending"]
                    if pend and pend["voice"] == run_voice:
                        state["pending"] = None
                return
            # No stats line: the worker died or was superseded. Only the
            # CURRENT worker may declare failure — a proc that reprocess
            # or cancel already killed/replaced must not poison the new
            # manifest (the supersede guard).
            if state["procs"].get(run_voice) is proc:
                del state["procs"][run_voice]
                publish_failure(run_voice, run_job.get("speed", 1.0),
                                "synthesis worker failed")

        def watch():
            # Mirror per-chunk progress of the ACTIVE voice to the root
            # manifest so streaming playback keeps queuing parts while
            # synthesis continues; the report thread performs the final
            # copy once the worker exits.
            src = os.path.join(out_dir, "manifest.json")
            root = os.path.join(session_dir, "manifest.json")
            while proc.poll() is None:
                with lock:
                    if state["root_voice"] == run_voice and os.path.isfile(src):
                        try:
                            with open(src, "rb") as f:
                                data = f.read()
                            try:
                                with open(root, "rb") as f:
                                    old = f.read()
                            except OSError:
                                old = None
                            if old != data:
                                tmp = root + ".tmp"
                                with open(tmp, "wb") as f:
                                    f.write(data)
                                os.replace(tmp, root)
                        except OSError:
                            pass
                time.sleep(0.25)

        threading.Thread(target=report, daemon=True).start()
        threading.Thread(target=watch, daemon=True).start()

    def spawn():
        spawn_with(job["voice"])

    def reprocess(new_voice, start_chunk=1):
        try:
            n = len(job.get("chunks") or [])
            # same clamp as the worker; total is the PRIORITY WINDOW size
            # (the worker's done counts only start_chunk..N) so done/total
            # reaches 1 exactly when the window is complete
            start = max(1, min(start_chunk, n)) if n else 1
            with lock:
                state["cancelled"].discard(new_voice)
                # Stop the superseded pending worker (and any same-voice
                # run being restarted) BEFORE publishing the new block; the
                # active voice's own backfill worker keeps running.
                # ponytail: at most two workers (active + pending).
                stop(new_voice)
                state["pending"] = {
                    "voice": new_voice, "done": 0,
                    "total": n - start + 1 if n else 0, "error": None,
                    "start_chunk": start,
                }
                stop_stale(new_voice)
            # Files NEVER move and are never deleted: the pending manifest
            # publishes first (preserving existing chunk entries for
            # skip-existing), then the worker streams into voices/<new>/.
            print(f"re-processing with voice {new_voice}")
            spawn_with(new_voice, start_chunk=start)
            return True
        except OSError as e:
            print(f"re-process failed: {e}", file=sys.stderr)
            publish_failure(new_voice, job.get("speed", 1.0),
                            f"re-process failed: {e}")
            return False

    def cancel():
        # The player's Revert: stop the PENDING voice's worker and clear
        # the pending block, leaving the partial voices/<v>/ dir intact for
        # a later resume. The active voice (including its own backfill
        # worker) and the root manifest are untouched; with nothing
        # pending (e.g. the swap already activated) this is a no-op.
        with lock:
            pend = state["pending"]
            state["pending"] = None
            if pend and pend["voice"] != state["root_voice"]:
                # an activate for it already in flight must be refused
                state["cancelled"].add(pend["voice"])
                stop(pend["voice"])

    def activate(voice):
        """Swap-time pointer flip (player-initiated): only voices with at
        least one synthesized chunk may become active."""
        out_dir = job_out_dir(voice)
        try:
            with open(os.path.join(out_dir, "manifest.json"),
                      encoding="utf-8") as f:
                manifest = json.load(f)
        except (OSError, ValueError, TypeError):
            return False
        if not isinstance(manifest, dict) or not manifest.get("chunks"):
            return False
        with lock:
            # a Reverted/abandoned switch must not flip late (partial only:
            # a voice that finished is a legitimate saved voice)
            if voice in state["cancelled"] and manifest.get("complete") is not True:
                return False
            # copy first: a failed copy must not leave a half-applied flip
            if not copy_manifest_to_root(out_dir):
                return False
            state["root_voice"] = voice
            update_session_json(session_dir, active_voice=voice)
            pend = state["pending"]
            if pend and pend["voice"] == voice:
                state["pending"] = None
            # the outgoing voice (and a pending switch the user abandoned
            # by picking a saved voice) leaves {active, pending}
            stop_stale(voice)
        return True

    def pending():
        pend = state["pending"]
        return dict(pend) if pend else None

    # lock: the HTTP layer takes it around destructive decisions
    # (voices/clear) so they cannot interleave with an activate
    return spawn, {"reprocess": reprocess, "cancel": cancel,
                   "activate": activate, "pending": pending, "lock": lock}


def streaming_job(session_dir, chunks, voice, speed, threads, doc_path):
    """Build a streaming synthesis job for the per-voice layout: all worker
    output lands in sessions/<sid>/voices/<voice>/, and manifest paths are
    recorded session-root-relative."""
    p = kokoro_paths()
    voice = voice or KOKORO_PINNED["default_voice"]
    return {
        "chunks": chunks,
        "voice": voice,
        "lang": voice_lang(voice),
        "speed": speed,
        "threads": threads,
        "model": p["model"],
        "voices": p["voices"],
        "out_dir": os.path.join(session_dir, "voices", voice),
        "relPrefix": f"voices/{voice}/",
        "docPath": doc_path,
    }


def project_for(source, explicit=None):
    source = os.path.realpath(source)
    if explicit:
        return os.path.realpath(explicit)
    cursor = source if os.path.isdir(source) else os.path.dirname(source)
    while True:
        if os.path.isdir(os.path.join(cursor, ".git")) or os.path.isfile(os.path.join(cursor, ".git")):
            return cursor
        parent = os.path.dirname(cursor)
        if parent == cursor:
            return os.path.dirname(source)
        cursor = parent


def source_reference(source, project):
    source, project = os.path.realpath(source), os.path.realpath(project)
    try:
        return os.path.relpath(source, project) if os.path.commonpath([source, project]) == project else source
    except ValueError:
        return source
def cmd_listen(args):
    cfg = load_config()
    if not kokoro_ready():
        raise SystemExit(
            "error: streaming needs the local Kokoro engine. "
            "Run 'rtt.py setup' first."
        )
    speed = args.speed if args.speed is not None else float(cfg.get("speed") or 1.0)
    voice = args.voice if args.voice is not None else cfg.get("voice")
    threads = args.threads if args.threads is not None else int(cfg.get("threads") or 4)

    import tempfile
    import threading
    import webbrowser

    # a URL source is provenance only: the project and title come from the narration file
    url_source = bool(args.source and re.match(r"https?://", args.source, re.I))
    source_path = os.path.abspath(args.text if url_source or not args.source else args.source)
    project_root = project_for(source_path, args.project)
    session_dir = os.path.join(project_root, ".read-to-me", "sessions", project_store.session_id())
    os.makedirs(session_dir, exist_ok=False)
    doc_path = os.path.abspath(args.text)
    blocks = doc_blocks(doc_path)
    narration_path = os.path.join(session_dir, "narration.txt")
    with open(narration_path, "w", encoding="utf-8") as f:
        with open(doc_path, encoding="utf-8", errors="replace") as source_file:
            f.write(source_file.read())
    with open(os.path.join(session_dir, "blocks.json"), "w", encoding="utf-8") as f:
        json.dump(blocks, f, ensure_ascii=False)
    metadata = {"id": os.path.basename(session_dir),
                "source": args.source if url_source else source_reference(source_path, project_root),
                "title": os.path.splitext(os.path.basename(source_path))[0],
                "createdAt": project_store.now(), "duration": None,
                "voice": voice or KOKORO_PINNED["default_voice"],
                "active_voice": voice or KOKORO_PINNED["default_voice"]}
    with open(os.path.join(session_dir, "session.json"), "w", encoding="utf-8") as f:
        json.dump(metadata, f, ensure_ascii=False)
    project_store.register_session(project_root, metadata, session_dir)
    units, chunk_lists = build_chunks(narration_path)
    job = streaming_job(session_dir, chunk_lists,
                        voice or KOKORO_PINNED["default_voice"], speed,
                        threads, narration_path)
    print(
        f"engine: kokoro streaming ({len(chunk_lists)} chunks, "
        f"{sum(len(' '.join(c)) for c in chunk_lists)} chars, speed {speed}, threads {threads})"
    )
    print(f"session: {session_dir}")

    port = args.port or free_port()
    hooks = {"preview": make_preview_cb(session_dir)}
    server = make_server(session_dir, doc_path, port, blocks, hooks, project_root,
                         title=metadata["title"])
    url = f"http://127.0.0.1:{port}/"
    print(f"player:  {url}")
    threading.Thread(target=server.serve_forever, daemon=True).start()

    spawn, runtime = make_session_runtime(session_dir, job)
    hooks["runtime"] = runtime
    spawn()

    webbrowser.open(url)
    print("browser opened; audio starts as soon as the first part is ready.")
    print("Ctrl+C here stops the player page (files remain in the session dir).")

    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        print(f"\nstopped. audio kept in {session_dir}")
    finally:
        shutdown_server_extras(server)
    return 0

def cmd_serve(args):
    session_dir = os.path.realpath(args.session_dir)
    if not os.path.isfile(os.path.join(session_dir, "manifest.json")):
        raise SystemExit(f"error: {args.session_dir} is not a session directory")
    durable = (os.path.basename(os.path.dirname(session_dir)) == "sessions" and
               os.path.basename(os.path.dirname(os.path.dirname(session_dir))) == ".read-to-me")
    durable_root = os.path.dirname(os.path.dirname(os.path.dirname(session_dir))) if durable else None
    snapshot = os.path.join(session_dir, "blocks.json")
    narration = os.path.join(session_dir, "narration.txt")
    metadata_path = os.path.join(session_dir, "session.json")
    metadata = {}
    if os.path.isfile(metadata_path):
        with open(metadata_path, encoding="utf-8") as f:
            metadata = json.load(f)
    if durable and os.path.isfile(snapshot) and os.path.isfile(narration):
        with open(snapshot, encoding="utf-8") as f:
            blocks = json.load(f)
        doc_path = narration
    elif args.doc:
        doc_path = os.path.abspath(args.doc)
        blocks = doc_blocks(doc_path)
        with open(doc_path, encoding="utf-8", errors="replace") as source_file:
            actual_narration = source_file.read()
        with open(narration, "w", encoding="utf-8") as narration_file:
            narration_file.write(actual_narration)
        with open(snapshot, "w", encoding="utf-8") as snapshot_file:
            json.dump(blocks, snapshot_file, ensure_ascii=False)
    else:
        raise SystemExit("error: legacy session requires a narration document argument")
    if not kokoro_ready():
        raise SystemExit(
            "error: serving needs the local Kokoro engine for re-processing "
            "and previews. Run 'rtt.py setup' first."
        )
    project_root = os.path.realpath(args.project or durable_root or project_for(args.doc))
    source = metadata.get("source")
    title = metadata.get("title")
    if not metadata and args.doc:
        source = source_reference(args.doc, project_root)
        title = os.path.splitext(os.path.basename(args.doc))[0]
    if not metadata:
        metadata = {"id": os.path.basename(session_dir), "source": source,
                    "title": title or os.path.basename(session_dir),
                    "createdAt": project_store.now(), "duration": None, "voice": None}
        if durable:
            with open(metadata_path, "w", encoding="utf-8") as f:
                json.dump(metadata, f, ensure_ascii=False)
    project_store.register_session(project_root, metadata, session_dir)
    cfg = load_config()
    units, chunk_lists = build_chunks(doc_path)
    job = streaming_job(session_dir, chunk_lists, cfg.get("voice"),
                        float(cfg.get("speed") or 1.0),
                        int(cfg.get("threads") or 4), doc_path)
    spawn, runtime = make_session_runtime(session_dir, job)
    port = args.port or free_port()
    server = make_server(session_dir, doc_path, port, blocks,
                         hooks={"preview": make_preview_cb(session_dir),
                                "runtime": runtime}, project_root=project_root,
                         title=title or metadata.get("title"))
    url = f"http://127.0.0.1:{port}/"
    print(f"player:  {url}  (session: {args.session_dir})")
    import webbrowser

    webbrowser.open(url)
    print("Ctrl+C stops the player page.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nstopped.")
    finally:
        shutdown_server_extras(server)
    return 0

# ----------------------------------------------------------------- play ----

PLAYER_CANDIDATES = ("mpv", "vlc")

# Player input overrides shipped with this skill: quitting is Ctrl+C only,
# so accidental Escape/q presses never cancel playback.
INPUT_CONF = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "mpv-input.conf"
)


def player_command(player, media, subs=None, start=None, save_position=True):
    exe = shutil.which(player) if player else None
    if exe is None:
        for cand in PLAYER_CANDIDATES:
            exe = shutil.which(cand)
            if exe:
                player = player or cand
                break
    if exe is None:
        return None, None
    name = player or os.path.basename(exe)
    if name.startswith("mpv"):
        cmd = [exe, "--force-window=yes"]
        if os.path.isfile(INPUT_CONF):
            cmd += ["--input-conf=" + INPUT_CONF]
        if subs:
            cmd += ["--sub-file=" + subs]
        if save_position:
            cmd += ["--save-position-on-quit"]
        if start:
            cmd += ["--start=" + start]
        cmd.append(media)
        return name, cmd
    if name.startswith("vlc"):
        cmd = [exe]
        if subs:
            cmd += ["--sub-file=" + subs]
        if start:
            cmd += ["--start-time=" + start]
        cmd.append(media)
        return name, cmd
    # Unknown player: media and subs as plain trailing args (best effort).
    cmd = [exe, media] + (["--sub-file=" + subs] if subs else [])
    return name, cmd


def cmd_play(args):
    cfg = load_config()
    player = args.player or cfg.get("player")
    subs = args.subs
    if subs is None and args.subs_path_auto and os.path.isfile(args.subs_path_auto):
        subs = args.subs_path_auto
    name, cmd = player_command(player, args.media, subs, args.start)
    if cmd is None:
        print(
            "error: no player found (tried: " + ", ".join(PLAYER_CANDIDATES) + "). "
            "Install mpv (recommended: subtitles + seek bar) or vlc, "
            "or set 'player' in config.",
            file=sys.stderr,
        )
        return 3
    if args.dry_run:
        print(" ".join(cmd))
        return 0
    print(f"launching {name}: {args.media}" + (f" + {subs}" if subs else ""))
    res = subprocess.run(cmd)
    return res.returncode


# ------------------------------------------------------------------ main ----

def build_parser():
    p = argparse.ArgumentParser(prog="rtt.py", description=__doc__.splitlines()[0])
    sub = p.add_subparsers(dest="cmd", required=True)

    t = sub.add_parser("trim", help="cap long pauses in a WAV (ffmpeg)")
    t.add_argument("in_wav")
    t.add_argument("out_wav")
    t.add_argument("--cap", type=float, default=None, help="max pause seconds (default 0.35)")
    t.add_argument("--threshold", default="-45dB", help="silence amplitude threshold")
    t.add_argument("--dry-run", action="store_true")
    t.set_defaults(func=cmd_trim)

    s = sub.add_parser("srt", help="align a text file to a WAV and write an .srt")
    s.add_argument("text", help="source text/markdown file that was spoken")
    s.add_argument("wav", help="the WAV as it will be played (post-trim if trimmed)")
    s.add_argument("out", nargs="?", help="output .srt (default: <wav>.srt)")
    s.add_argument("--min-gap", type=float, default=0.25)
    s.add_argument("--anchor-min", type=float, default=0.30,
                   help="pause length that counts as a sentence anchor")
    s.add_argument("--snap-tol", type=float, default=1.5)
    s.set_defaults(func=cmd_srt)

    pl = sub.add_parser("play", help="launch a player with subtitles")
    pl.add_argument("media")
    pl.add_argument("--subs", help="subtitle file (default: auto-detect <media>.srt)")
    pl.add_argument("--player", help="player executable (default: autodetect)")
    pl.add_argument("--start", help="start position, e.g. 12:30")
    pl.add_argument("--dry-run", action="store_true")
    pl.set_defaults(func=cmd_play, subs_path_auto=None)

    sp = sub.add_parser("speak", help="speak a text/markdown file to a WAV")
    sp.add_argument("text", help="source text/markdown file")
    sp.add_argument("--out", required=True, help="output WAV path")
    sp.add_argument("--speed", type=float, default=None, help="default: config speed")
    sp.add_argument("--voice", default=None, help="engine voice id (default: config voice)")
    sp.add_argument("--engine", default=None,
                    help="auto | kokoro | macos-say | win-tts (default: auto)")
    sp.add_argument("--threads", type=int, default=None,
                    help="kokoro inference threads (default: config threads, 4)")
    sp.set_defaults(func=cmd_speak)

    st = sub.add_parser("status", help="what is installed, missing tools, and where files live")
    st.set_defaults(func=cmd_status)

    su = sub.add_parser("setup", help="one-time install of the local voice (and dictation)")
    su.add_argument("--no-dictation", action="store_true",
                    help="skip speech-to-text dictation (saves ~450MB)")
    su.add_argument("--live", action="store_true",
                    help="also install the live dictation preview (~700MB)")
    su.set_defaults(func=cmd_setup)

    ln = sub.add_parser("listen", help="stream a doc: play in the browser while synthesizing")
    ln.add_argument("text", help="source text/markdown file")
    ln.add_argument("--speed", type=float, default=None, help="default: config speed")
    ln.add_argument("--voice", default=None, help="engine voice id (default: config voice)")
    ln.add_argument("--threads", type=int, default=None,
                    help="kokoro inference threads (default: config threads, 4)")
    ln.add_argument("--port", type=int, default=None, help="serve on this port (default: free port)")
    ln.set_defaults(func=cmd_listen)
    ln.add_argument("--source", help="original document (file or URL), kept as provenance")
    ln.add_argument("--project", help="project root for durable session data")

    sv = sub.add_parser("serve", help="serve a completed session in the browser (no synthesis)")
    sv.add_argument("session_dir", help="session directory containing manifest.json")
    sv.add_argument("doc", nargs="?", help="legacy narration document (optional for durable sessions)")
    sv.add_argument("--port", type=int, default=None, help="serve on this port (default: free port)")
    sv.set_defaults(func=cmd_serve)
    sv.add_argument("--project", help="project root for project state")
    c = sub.add_parser("config", help="read or write the skill config")
    c.add_argument("action", nargs="?", choices=("path", "get", "set"), default="get")
    c.add_argument("key", nargs="?")
    c.add_argument("value", nargs="?")
    c.set_defaults(func=cmd_config)
    import comment_cli
    comment_cli.add_subparsers(sub, project_for)
    import library
    library.add_subparsers(sub)
    return p


def main(argv=None):
    # agents run listen/serve in the background with stdout in a file: the
    # player URL and session dir must land there at once, not at exit
    sys.stdout.reconfigure(line_buffering=True)
    args = build_parser().parse_args(argv)
    if args.cmd == "play" and args.subs is None:
        # auto-detect subtitles next to the media file
        cand = os.path.splitext(args.media)[0] + ".srt"
        if os.path.isfile(cand):
            args.subs_path_auto = cand
        else:
            args.subs_path_auto = None
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
