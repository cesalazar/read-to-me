"""Library mode: recordings collected in a folder that a static page plays.

For hosts where the user's browser cannot reach a player on 127.0.0.1,
such as a cloud agent session. Each recording is synthesized, trimmed,
aligned and encoded to MP3, then listed in tracks.json next to a copy of
library.html (as index.html). The folder is self-contained: publish it as
a web page, or open index.html from a static server.

    rtt.py library init  <lib> [--from <tracks.json>]
    rtt.py library split <narration.md> --out-dir <dir> [--max-chars N]
    rtt.py library add   <lib> <narration.md> --title T [--source S]
                         [--group G] [--voice V] [--speed X]
    rtt.py library add   <lib> --variant-of <track-id> --voice V
    rtt.py library remove <lib> <track-id>
    rtt.py library list  <lib>
    rtt.py voices
"""

import datetime
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import uuid

import voices_catalog

HERE = os.path.dirname(os.path.abspath(__file__))
RTT = os.path.join(HERE, "rtt.py")
TEMPLATE = os.path.join(HERE, "library.html")
MANIFEST = "tracks.json"
SCHEMA = 1


# -------------------------------------------------------------- manifest ----

def _manifest_path(lib):
    return os.path.join(lib, MANIFEST)


def load(lib):
    path = _manifest_path(lib)
    if not os.path.isfile(path):
        return {"version": SCHEMA, "tracks": []}
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    data.setdefault("version", SCHEMA)
    data.setdefault("tracks", [])
    return data


def save(lib, data):
    path = _manifest_path(lib)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
        f.write("\n")
    os.replace(tmp, path)


def _install_page(lib):
    os.makedirs(os.path.join(lib, "audio"), exist_ok=True)
    shutil.copyfile(TEMPLATE, os.path.join(lib, "index.html"))


# ------------------------------------------------------------- helpers ----

def _run(cmd):
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                         text=True)
    if res.returncode != 0:
        sys.stderr.write(res.stdout)
        raise SystemExit(f"error: {' '.join(cmd[:3])} ... failed "
                         f"(exit {res.returncode})")
    return res.stdout


def _srt_time(s):
    h, m, rest = s.strip().split(":")
    sec, ms = rest.replace(".", ",").split(",")
    return int(h) * 3600 + int(m) * 60 + int(sec) + int(ms) / 1000.0


def parse_srt(path):
    """[[start, end, text], ...] from an .srt file."""
    with open(path, encoding="utf-8") as f:
        blocks = re.split(r"\n\s*\n", f.read().strip())
    cues = []
    for b in blocks:
        lines = [ln for ln in b.splitlines() if ln.strip()]
        ts = next((i for i, ln in enumerate(lines) if "-->" in ln), None)
        if ts is None:
            continue
        a, b2 = lines[ts].split("-->")
        text = " ".join(lines[ts + 1:]).strip()
        if text:
            cues.append([round(_srt_time(a), 3), round(_srt_time(b2), 3), text])
    # neighbours may overlap a little; clamp so one cue is active at a time
    for i in range(len(cues) - 1):
        if cues[i][1] > cues[i + 1][0]:
            cues[i][1] = cues[i + 1][0]
    return cues


def _norm(text):
    return re.sub(r"[^a-z0-9]+", " ", text.lower()).strip()


def mark_paragraphs(cues, narration):
    """Append a block kind to each cue that opens a paragraph or heading.

    A cue becomes [start, end, text, "h"] (heading) or "p" (paragraph),
    so the page can keep the narration's layout.
    """
    starts = []
    for para in re.split(r"\n\s*\n", narration):
        para = para.strip()
        if not para:
            continue
        kind = "h" if para.startswith("#") else "p"
        starts.append((kind, _norm(para.lstrip("#"))))
    out, j = [], 0
    for cue in cues:
        if j < len(starts):
            kind, head = starts[j]
            text = _norm(cue[2])
            if head and (head.startswith(text[:40]) or text.startswith(head[:40])):
                j += 1
                words = cue[2].split()
                n = len(head.split())
                if kind == "h" and text.startswith(head + " ") and n < len(words):
                    # the aligner merged a heading into the next sentence
                    a, b, full = cue[0], cue[1], cue[2]
                    first = " ".join(words[:n])
                    cut = a + (b - a) * len(first) / max(1, len(full))
                    out.append([a, round(cut, 3), first, "h"])
                    cue = [round(cut, 3), b, " ".join(words[n:])]
                    kind = "p"
                cue.append(kind)
            elif kind == "h" and head and text.endswith(" " + head):
                # the aligner glued a heading onto the sentence before it
                j += 1
                words = cue[2].split()
                n = len(head.split())
                a, b, full = cue[0], cue[1], cue[2]
                tail = " ".join(words[-n:])
                cut = b - (b - a) * len(tail) / max(1, len(full))
                out.append([a, round(cut, 3), " ".join(words[:-n])]
                           + cue[3:])
                cue = [round(cut, 3), b, tail, "h"]
        out.append(cue)
    cues[:] = out
    return cues


def _duration(path):
    out = _run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                "-of", "default=nw=1:nk=1", path])
    return round(float(out.strip()), 2)


def _voice_info(voice_id):
    for vid, name, gender, nat, lang in voices_catalog.VOICE_CATALOG:
        if vid == voice_id:
            return {"voice": vid, "voiceName": name,
                    "voiceLabel": f"{name} ({nat} {gender})", "lang": lang}
    return {"voice": voice_id, "voiceName": voice_id,
            "voiceLabel": voice_id, "lang": "en-us"}


def _config_value(key):
    out = _run([sys.executable, RTT, "config", "get"])
    m = re.search(rf"^{re.escape(key)}\s*=\s*(.+)$", out, re.M)
    if not m:
        return None
    try:
        return json.loads(m.group(1))
    except ValueError:
        return None


# ------------------------------------------------------------ commands ----

def cmd_init(args):
    _install_page(args.lib)
    if args.from_json:
        with open(args.from_json, encoding="utf-8") as f:
            data = json.load(f)
        if data.get("version", SCHEMA) > SCHEMA:
            raise SystemExit("error: tracks.json is from a newer read-to-me")
    else:
        data = load(args.lib)
    save(args.lib, data)
    print(f"library ready: {os.path.abspath(args.lib)} "
          f"({len(data['tracks'])} tracks)")
    return 0


def split_text(text, max_chars):
    """Split at headings, then paragraphs, into parts of about max_chars."""
    paras = [p.strip() for p in re.split(r"\n\s*\n", text) if p.strip()]
    parts, cur = [], []
    size = 0
    for p in paras:
        heading = p.lstrip().startswith("#")
        if cur and (size + len(p) > max_chars or
                    (heading and size > max_chars * 0.5)):
            parts.append("\n\n".join(cur))
            cur, size = [], 0
        cur.append(p)
        size += len(p)
    if cur:
        parts.append("\n\n".join(cur))
    return parts


def cmd_split(args):
    with open(args.narration, encoding="utf-8") as f:
        parts = split_text(f.read(), args.max_chars)
    os.makedirs(args.out_dir, exist_ok=True)
    stem = os.path.splitext(os.path.basename(args.narration))[0]
    for i, part in enumerate(parts, 1):
        path = os.path.join(args.out_dir, f"{stem} part {i:02d}.md")
        with open(path, "w", encoding="utf-8") as f:
            f.write(part + "\n")
        print(path)
    return 0


def cmd_add(args):
    lib = args.lib
    if not os.path.isfile(os.path.join(lib, "index.html")):
        _install_page(lib)
    data = load(lib)
    root = None
    if args.variant_of:
        root = next((t for t in data["tracks"] if t["id"] == args.variant_of),
                    None)
        if root is None:
            raise SystemExit(f"error: no track {args.variant_of!r}")
        root = next((t for t in data["tracks"]
                     if t["id"] == root.get("variantOf")), root)
        args.title = args.title or root["title"]
        args.source = args.source or root.get("source")
        args.group = args.group or root.get("group")
        args.kind = root.get("kind", args.kind)
        if not args.narration:
            fd, args.narration = tempfile.mkstemp(suffix=".md",
                                                  prefix="rtt-narration-")
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(root["narration"])
    if not args.narration or not args.title:
        raise SystemExit("error: narration and --title are required "
                         "(unless --variant-of names the track)")
    voice = args.voice or _config_value("voice") or "af_heart"
    if voice not in voices_catalog.VOICE_IDS:
        raise SystemExit(f"error: unknown voice {voice!r}; run `rtt.py voices`")
    speed = args.speed if args.speed is not None else (
        _config_value("speed") or 1.0)
    tid = uuid.uuid4().hex[:10]
    with tempfile.TemporaryDirectory(prefix="rtt-lib-") as tmp:
        raw = os.path.join(tmp, "raw.wav")
        wav = os.path.join(tmp, "final.wav")
        srt = os.path.join(tmp, "final.srt")
        _run([sys.executable, RTT, "speak", args.narration, "--out", raw,
              "--voice", voice, "--speed", str(speed)])
        if shutil.which("ffmpeg"):
            _run([sys.executable, RTT, "trim", raw, wav, "--cap", "0.35"])
        else:
            shutil.copyfile(raw, wav)
        _run([sys.executable, RTT, "srt", args.narration, wav, srt])
        audio_rel = f"audio/{tid}.mp3"
        mp3 = os.path.join(lib, audio_rel)
        os.makedirs(os.path.dirname(mp3), exist_ok=True)
        _run(["ffmpeg", "-v", "error", "-y", "-i", wav, "-ac", "1",
              "-b:a", f"{args.bitrate}k", mp3])
        cues = parse_srt(srt)
    with open(args.narration, encoding="utf-8") as f:
        narration = f.read()
    mark_paragraphs(cues, narration)
    track = {
        "id": tid,
        "title": args.title,
        "group": args.group or tid,
        "source": args.source,
        "kind": args.kind,
        "created": datetime.datetime.now(datetime.timezone.utc)
        .isoformat(timespec="seconds"),
        "speed": speed,
        "duration": _duration(mp3),
        "audio": audio_rel,
        "bytes": os.path.getsize(mp3),
        "cues": cues,
        "narration": narration,
    }
    track.update(_voice_info(voice))
    if root is not None:
        track["variantOf"] = root["id"]
    data["tracks"].append(track)
    save(lib, data)
    print(json.dumps({"id": tid, "audio": audio_rel,
                      "duration": track["duration"],
                      "voice": voice, "speed": speed,
                      "publish": ["index.html", MANIFEST, audio_rel]}))
    return 0


def cmd_remove(args):
    data = load(args.lib)
    keep = [t for t in data["tracks"]
            if args.id not in (t["id"], t.get("group"), t.get("variantOf"))]
    gone = [t for t in data["tracks"] if t not in keep]
    if not gone:
        raise SystemExit(f"error: no track or group {args.id!r}")
    data["tracks"] = keep
    save(args.lib, data)
    for t in gone:
        p = os.path.join(args.lib, t["audio"])
        if os.path.exists(p):
            os.remove(p)
    print(json.dumps({"removed": [t["id"] for t in gone],
                      "remove_paths": [t["audio"] for t in gone]}))
    return 0


def cmd_list(args):
    for t in load(args.lib)["tracks"]:
        mark = f"  (version of {t['variantOf']})" if t.get("variantOf") else ""
        print(f"{t['id']}  {t['duration']:7.1f}s  {t['voice']:<12} "
              f"x{t['speed']:<4} {t['title']}{mark}")
    return 0


def cmd_voices(args):
    for vid, name, gender, nat, lang in voices_catalog.VOICE_CATALOG:
        print(f"{vid:<13} {name:<9} {gender:<7} {nat}")
    return 0


def add_subparsers(sub):
    v = sub.add_parser("voices", help="list the voice ids")
    v.set_defaults(func=cmd_voices)

    lb = sub.add_parser("library", help="recordings for a static web player")
    ls = lb.add_subparsers(dest="lib_cmd", required=True)

    i = ls.add_parser("init", help="create or restore a library folder")
    i.add_argument("lib")
    i.add_argument("--from", dest="from_json",
                   help="restore from a tracks.json (e.g. the published one)")
    i.set_defaults(func=cmd_init)

    s = ls.add_parser("split", help="split a long narration into parts")
    s.add_argument("narration")
    s.add_argument("--out-dir", required=True)
    s.add_argument("--max-chars", type=int, default=4000,
                   help="about 4 minutes of speech at 4000 (default)")
    s.set_defaults(func=cmd_split)

    a = ls.add_parser("add", help="synthesize a narration into the library")
    a.add_argument("lib")
    a.add_argument("narration", nargs="?",
                   help="optional with --variant-of: reuses its narration")
    a.add_argument("--title")
    a.add_argument("--variant-of", metavar="TRACK_ID",
                   help="record that track's narration again as another "
                        "version (other voice or speed); both are kept")
    a.add_argument("--source", help="URL or file name the narration is from")
    a.add_argument("--kind", default="read",
                   choices=("read", "summary", "reply", "other"))
    a.add_argument("--group", help="shared id that ties parts together")
    a.add_argument("--voice", help="voice id (default: config, else af_heart)")
    a.add_argument("--speed", type=float, help="speaking rate (default: config)")
    a.add_argument("--bitrate", type=int, default=48, help="MP3 kbit/s, mono")
    a.set_defaults(func=cmd_add)

    r = ls.add_parser("remove", help="drop a track, or every part of a group")
    r.add_argument("lib")
    r.add_argument("id")
    r.set_defaults(func=cmd_remove)

    li = ls.add_parser("list", help="list tracks")
    li.add_argument("lib")
    li.set_defaults(func=cmd_list)
