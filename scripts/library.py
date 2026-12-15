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
    rtt.py library begin <lib> <part.md>... --title T [--variant-of ID]
                         [--voice V]
    rtt.py library widget <lib> --url <library-page-url> [--playlist F]
                          [--requests F] [--settings F] [--out data.json]
    rtt.py voices

`begin` and `widget` feed the Android Home screen widget: `begin` notes a
recording about to be made (its parts and an estimate of how long each
takes), each `add` of the same group marks a part done, and `widget`
writes the widget's data.json from tracks.json, that progress and the
page's own db documents (playlist picks, requests, widget settings).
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
PROGRESS = "progress.json"   # local to the session; never published
SCHEMA = 1
# Narration speaks about 16.7 characters a second at speed 1; synthesis,
# trimming, alignment and encoding together take about this share of the
# audio's length on a two-core sandbox, plus a fixed start-up cost.
CHARS_PER_SECOND = 16.7
WORK_PER_AUDIO_SECOND = 0.75
WORK_OVERHEAD_S = 20
WIDGET_ITEMS = 40
WIDGET_LOG = 200
WIDGET_COLORS = ("violet", "teal", "blue", "graphite", "wallpaper")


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


def _now_ms():
    return int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000)


def load_progress(lib):
    path = os.path.join(lib, PROGRESS)
    if not os.path.isfile(path):
        return []
    with open(path, encoding="utf-8") as f:
        return json.load(f).get("recordings", [])


def save_progress(lib, recordings):
    path = os.path.join(lib, PROGRESS)
    with open(path + ".tmp", "w", encoding="utf-8") as f:
        json.dump({"recordings": recordings}, f, ensure_ascii=False, indent=1)
    os.replace(path + ".tmp", path)


def estimate_seconds(chars, speed=1.0):
    """Wall-clock seconds that `library add` takes for a narration."""
    audio = chars / CHARS_PER_SECOND / max(0.25, speed or 1.0)
    return round(audio * WORK_PER_AUDIO_SECOND + WORK_OVERHEAD_S)


def _mark_part_done(lib, group):
    recs = load_progress(lib)
    for rec in recs:
        if rec["group"] == group and rec["done"] < len(rec["parts"]):
            rec["done"] += 1
            rec["start"] = _now_ms()   # the next part starts now
            break
    save_progress(lib, [r for r in recs if r["done"] < len(r["parts"])])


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
    _mark_part_done(lib, track["group"])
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


def cmd_begin(args):
    data = load(args.lib)
    group, title = uuid.uuid4().hex[:10], args.title
    voice = args.voice or _config_value("voice") or "af_heart"
    speed = args.speed if args.speed is not None else (
        _config_value("speed") or 1.0)
    narrations = list(args.parts)
    if args.variant_of:
        root = next((t for t in data["tracks"] if t["id"] == args.variant_of),
                    None)
        if root is None:
            raise SystemExit(f"error: no track {args.variant_of!r}")
        root = next((t for t in data["tracks"]
                     if t["id"] == root.get("variantOf")), root)
        group, title = root.get("group") or root["id"], title or root["title"]
        parts = [len(root["narration"])]
    else:
        if not narrations or not title:
            raise SystemExit("error: give the part files and --title "
                             "(or --variant-of)")
        parts = []
        for p in narrations:
            with open(p, encoding="utf-8") as f:
                parts.append(len(f.read()))
    rec = {"group": group, "title": title, "voice": voice,
           "variant": bool(args.variant_of), "start": _now_ms(), "done": 0,
           "parts": [estimate_seconds(c, speed) for c in parts]}
    recs = [r for r in load_progress(args.lib) if r["group"] != group]
    save_progress(args.lib, recs + [rec])
    print(json.dumps({"group": group, "parts": len(parts),
                      "estimate_s": sum(rec["parts"])}))
    return 0


def _read_json(path, default):
    if not path:
        return default
    with open(path, encoding="utf-8") as f:
        value = json.load(f)
    # a db document as a tool prints it: {"id", "data": {...}} or the data
    if isinstance(value, dict) and isinstance(value.get("data"), dict):
        value = value["data"]
    return value


def _ms(iso):
    try:
        return int(datetime.datetime.fromisoformat(iso).timestamp() * 1000)
    except (TypeError, ValueError):
        return 0


def _voice_name(voice_id):
    return _voice_info(voice_id)["voiceName"]


def widget_feed(data, url, playlist=None, requests=None, settings=None,
                progress=None, now=None):
    """The Android widget's data.json, as a dict."""
    now = now or _now_ms()
    tracks = data["tracks"]
    by_id = {t["id"]: t for t in tracks}
    pick = (playlist or {}).get("pick") or {}
    settings = settings or {}
    color = settings.get("color")
    color = color if color in WIDGET_COLORS else "violet"

    def version(root):
        p = pick.get(root["id"])
        t = by_id.get(p)
        return t if t and (t["id"] == root["id"]
                           or t.get("variantOf") == root["id"]) else root

    groups = {}
    for t in tracks:
        if not t.get("variantOf"):
            groups.setdefault(t.get("group") or t["id"], []).append(t)
    ready = []
    for g, roots in groups.items():
        roots.sort(key=lambda t: (t.get("created") or "", t["title"]))
        first = roots[0]
        versions = [t for t in tracks
                    if t["id"] == first["id"] or t.get("variantOf") == first["id"]]
        versions.sort(key=lambda t: t.get("created") or "")
        picked = version(first)
        names = [picked.get("voiceName") or _voice_name(picked["voice"])]
        for v in versions:
            n = v.get("voiceName") or _voice_name(v["voice"])
            if n not in names:
                names.append(n)
        title = first["title"]
        if len(roots) > 1:
            title = re.sub(r",?\s*part\s+\d+\s*$", "", title, flags=re.I)
        link = "g-" + g if re.fullmatch(r"[A-Za-z0-9-]+", g) else picked["id"]
        ready.append({
            "state": "ready", "title": title, "voices": names,
            "dur": round(sum(version(r)["duration"] for r in roots)),
            "parts": len(roots), "link": link,
            "created": max(_ms(t.get("created")) for t in tracks
                           if (t.get("group") or t["id"]) == g)})
    ready.sort(key=lambda x: -x["created"])

    making = []
    for rec in progress or []:
        est = rec["parts"]
        done = rec["done"]
        if done >= len(est):
            continue
        part_end = rec["start"] + est[done] * 1000
        end = part_end + sum(est[done + 1:]) * 1000
        making.append({
            "state": "recording", "title": rec["title"],
            "voices": [_voice_name(rec["voice"])], "variant": rec["variant"],
            "part": done + 1, "parts": len(est), "start": rec["start"],
            "partEnd": part_end, "end": end})

    waiting = []
    if settings.get("showWaiting"):
        busy = {(r["title"], r["voices"][0]) for r in making}
        for q in requests or []:
            q = q.get("data", q) if isinstance(q, dict) else {}
            root = by_id.get(q.get("track"))
            if q.get("status") != "pending" or not root:
                continue
            name = _voice_name(str(q.get("voice")))
            if (root["title"], name) in busy:
                continue
            waiting.append({"state": "waiting", "title": root["title"],
                            "voices": [name], "variant": True})

    log = sorted(([_ms(t.get("created")), round(t["duration"])]
                  for t in tracks), reverse=True)[:WIDGET_LOG]
    return {
        "at": datetime.datetime.fromtimestamp(now / 1000, datetime.timezone.utc)
        .strftime("%Y-%m-%dT%H:%M:%SZ"),
        "library": url, "color": color,
        "items": (making + waiting + ready)[:WIDGET_ITEMS],
        "log": log}


def cmd_widget(args):
    if not re.match(r"^https://claude\.ai/", args.url):
        raise SystemExit("error: --url must be the library's claude.ai link")
    feed = widget_feed(load(args.lib), args.url,
                       playlist=_read_json(args.playlist, {}),
                       requests=_read_json(args.requests, []),
                       settings=_read_json(args.settings, {}),
                       progress=load_progress(args.lib))
    text = json.dumps(feed, ensure_ascii=False, separators=(",", ":"))
    while len(text.encode("utf-8")) > 16000 and len(feed["items"]) > 1:
        feed["items"].pop()   # the widget takes 16 KB at most
        feed["log"] = feed["log"][:100]
        text = json.dumps(feed, ensure_ascii=False, separators=(",", ":"))
    with open(args.out, "w", encoding="utf-8") as f:
        f.write(text + "\n")
    print(json.dumps({"out": args.out, "items": len(feed["items"]),
                      "bytes": len(text.encode("utf-8"))}))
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

    b = ls.add_parser("begin", help="note a recording about to be made, "
                                    "for the widget's progress")
    b.add_argument("lib")
    b.add_argument("parts", nargs="*", help="the narration file of each part")
    b.add_argument("--title")
    b.add_argument("--variant-of", metavar="TRACK_ID")
    b.add_argument("--voice")
    b.add_argument("--speed", type=float)
    b.set_defaults(func=cmd_begin)

    w = ls.add_parser("widget", help="write the Android widget's data.json")
    w.add_argument("lib")
    w.add_argument("--url", required=True, help="the library page's link")
    w.add_argument("--playlist", help="the db document state/playlist (JSON)")
    w.add_argument("--requests", help="the db collection requests (JSON list)")
    w.add_argument("--settings", help="the db document state/widget (JSON)")
    w.add_argument("--out", default="data.json")
    w.set_defaults(func=cmd_widget)
