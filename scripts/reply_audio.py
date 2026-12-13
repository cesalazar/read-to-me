"""Reply-audio artifact lifecycle for read-to-me.

Deep module owning on-demand reply narration artifacts: per-session private
storage under `<project>/.read-to-me/reply-audio/<sessionId>/`, with a clear
`tmp/` vs `saved/` distinction, JSON metadata beside every WAV, and an
in-memory job registry rebuilt from disk at startup.

This module knows nothing about HTTP or the UI. The server injects a real
synthesizer callback `synthesizer(text, voice, output_path)` that must write a
RIFF/WAVE file at `output_path`; there is deliberately no fallback engine here
— a missing/invalid callback or a failed synthesis is reported as an honest
`error` status.

Lifecycle:
- prepare() queues generation (one bounded worker, same-key dedupe) into a
  UNIQUE per-job staging path under `tmp/`; status is `pending` then `ready`
  or `error`. Each registry entry carries a generation counter: a job
  publishes only while the registry still owns that exact generation, so
  release/clear followed by a re-prepare of the same key can never let a
  stale worker publish into or delete the new job's files.
- retain() atomically moves a ready artifact tmp -> saved; saved artifacts
  survive process restarts and are never removed by release(), shutdown(),
  sweeps, or clear-races — only explicit clear() deletes them.
- release() discards ONLY temporary/unretained jobs and artifacts.
- clear() removes this project's saved reply audio and cancels/discards
  temporary work, raising on real deletion failures instead of suppressing
  them. It never touches document audio, comments, marks, or previews (they
  live outside this tree).
- Stale `tmp/` artifacts older than STALE_TEMP_TTL_SECONDS — incomplete
  crash orphans AND ready-but-never-played audio — are reclaimed at startup
  and re-checked (throttled) on prepare()/usage(), so a browser crash without
  DELETE cannot leak unretained audio. Saved artifacts have no TTL.
- Ready entries whose WAV vanished externally (another process's clear,
  manual deletion) stop reporting `ready`: the next status()/path()/
  prepare() observes the missing artifact and flips the entry to an honest
  error so an explicit next prepare() regenerates it.

Thread-safety: a single condition lock guards the registry, the job queue,
and all filesystem moves so concurrent prepare/retain/release/clear cannot
publish stale success or leave orphan artifacts.

Worker liveness: the worker thread never dies on job failures. Synthesis
exceptions, invalid output, and publish-time filesystem errors (a vanished
directory tree, permissions, disk full) all become honest `error` statuses
after this job's staging files are cleaned up; the worker keeps serving.
"""
import datetime
import hashlib
import json
import os
import shutil
import threading
import time

STALE_TEMP_TTL_SECONDS = 24 * 60 * 60  # unretained tmp artifacts older than this are reclaimed
_SWEEP_INTERVAL_SECONDS = 15 * 60  # how often prepare/usage re-check tmp ages


def _now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def store_root(project_root):
    return os.path.join(project_root, ".read-to-me", "reply-audio")


def _session_dir(root, session_id):
    return os.path.join(root, session_id)


def _tmp_dir(root, session_id):
    return os.path.join(_session_dir(root, session_id), "tmp")


def _saved_dir(root, session_id):
    return os.path.join(_session_dir(root, session_id), "saved")


def _key(session_id, comment_id, reply_id, text, voice):
    """Stable content+voice+identity-aware key (hex, URL/filesystem safe)."""
    payload = json.dumps(
        {"sessionId": session_id, "commentId": comment_id, "replyId": reply_id,
         "text": text, "voice": voice},
        ensure_ascii=False, sort_keys=True, separators=(",", ":"),
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _validate_wav(path):
    """Raise ValueError unless path is a plausible RIFF/WAVE file."""
    size = os.path.getsize(path)
    if size < 44:
        raise ValueError(f"synthesizer produced no audio ({size} bytes)")
    with open(path, "rb") as f:
        head = f.read(12)
    if head[:4] != b"RIFF" or head[8:12] != b"WAVE":
        raise ValueError("synthesizer did not produce a RIFF/WAVE file")


def _write_json_atomic(path, data):
    tmp = path + ".part"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def _read_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def _unlink_quietly(path):
    try:
        os.unlink(path)
    except OSError:
        pass


class ReplyAudioStore:
    """Artifact store; synthesizer(text, voice, output_path) must write a WAV."""

    def __init__(self, project_root, synthesizer):
        self._project = os.path.realpath(project_root)
        self._synthesizer = synthesizer
        self._root = store_root(self._project)
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._jobs = []
        self._registry = {}
        self._shutdown = False
        self._generation = 0
        self._token = 0
        self._last_sweep = time.time()
        self._reclaim_stale_tmp()
        self._load_retained()
        self._worker = threading.Thread(target=self._work, name="reply-audio", daemon=True)
        self._worker.start()

    # ---- construction helpers -------------------------------------------------

    def _next_generation(self):
        self._generation += 1
        return self._generation

    def _reclaim_stale_tmp(self):
        """Delete tmp orphans older than the TTL; leave fresh files alone."""
        if not os.path.isdir(self._root):
            return
        now = time.time()
        for session in os.listdir(self._root):
            tmp = _tmp_dir(self._root, session)
            if not os.path.isdir(tmp):
                continue
            for name in os.listdir(tmp):
                path = os.path.join(tmp, name)
                try:
                    age = now - os.path.getmtime(path)
                except OSError:
                    continue
                if age > STALE_TEMP_TTL_SECONDS:
                    _unlink_quietly(path)

    def _sweep_stale_tmp(self):
        """Age-based reclaim of ALL stale unretained tmp artifacts.

        Runs on prepare()/usage(), throttled. Deletes tmp files older than
        STALE_TEMP_TTL_SECONDS and drops their registry entries, so a browser
        crash without DELETE cannot leak ready-but-unplayed audio. Pending
        (live) jobs and retained artifacts are never touched.
        """
        now = time.time()
        if now - self._last_sweep < _SWEEP_INTERVAL_SECONDS:
            return
        self._last_sweep = now
        if not os.path.isdir(self._root):
            return
        for session in os.listdir(self._root):
            tmp = _tmp_dir(self._root, session)
            if not os.path.isdir(tmp):
                continue
            for name in os.listdir(tmp):
                path = os.path.join(tmp, name)
                stem = (name[:-4] if name.endswith(".wav")
                        else name.rsplit(".", 1)[0] if "." in name else None)
                try:
                    age = now - os.path.getmtime(path)
                except OSError:
                    continue
                if age <= STALE_TEMP_TTL_SECONDS:
                    continue
                # staging names are "<key>.<token>"; registry keys are bare
                bare = stem.rsplit(".", 1)[0] if stem and "." in stem else stem
                entry = self._registry.get(bare) if bare else None
                if entry is not None and (entry["state"] == "pending" or entry["retained"]):
                    continue  # live job or retained artifact: leave alone
                _unlink_quietly(path)
                if entry is not None and entry["state"] == "ready" and name.endswith(".json"):
                    del self._registry[bare]

    def _load_retained(self):
        """Rebuild retained (saved) entries from disk so restart keeps replay."""
        if not os.path.isdir(self._root):
            return
        for session in os.listdir(self._root):
            self._recover_tmp(session)
            saved = _saved_dir(self._root, session)
            if not os.path.isdir(saved):
                continue
            for name in os.listdir(saved):
                if not name.endswith(".json"):
                    continue
                meta_path = os.path.join(saved, name)
                wav_path = meta_path[:-len(".json")] + ".wav"
                try:
                    meta = _read_json(meta_path)
                except (OSError, ValueError):
                    continue
                if not os.path.isfile(wav_path):
                    _unlink_quietly(meta_path)  # honest: metadata without audio is stale
                    continue
                key = meta.get("key") or name[:-len(".json")]
                self._registry[key] = self._entry(meta, state="ready", retained=True)

    def _recover_tmp(self, session):
        """Recover completed-but-unretained tmp artifacts (fresh enough)."""
        tmp = _tmp_dir(self._root, session)
        if not os.path.isdir(tmp):
            return
        for name in os.listdir(tmp):
            if not name.endswith(".json"):
                continue
            meta_path = os.path.join(tmp, name)
            wav_path = meta_path[:-len(".json")] + ".wav"
            if not os.path.isfile(wav_path):
                continue
            try:
                age = time.time() - os.path.getmtime(wav_path)
                meta = _read_json(meta_path)
            except (OSError, ValueError):
                continue
            if age > STALE_TEMP_TTL_SECONDS:
                _unlink_quietly(wav_path)
                _unlink_quietly(meta_path)
                continue
            key = meta.get("key") or name[:-len(".json")]
            if key not in self._registry:
                self._registry[key] = self._entry(meta, state="ready", retained=False)

    @staticmethod
    def _entry(meta, state, retained):
        return {
            "meta": dict(meta),
            "state": state,
            "retained": retained,
            "error": None,
            "retain_requested": retained,
            "cancelled": False,
            "generation": 0,
        }

    def _canonical_wav(self, session_id, key, retained):
        directory = _saved_dir(self._root, session_id) if retained else _tmp_dir(self._root, session_id)
        return os.path.join(directory, key + ".wav")

    def _discard_temp_files(self, session_id, key):
        """Remove canonical tmp files and any staging files for key."""
        tmp = _tmp_dir(self._root, session_id)
        _unlink_quietly(os.path.join(tmp, key + ".wav"))
        _unlink_quietly(os.path.join(tmp, key + ".json"))
        try:
            names = os.listdir(tmp)
        except OSError:
            return
        for name in names:
            if name == key + ".wav" or name == key + ".json":
                continue
            if name.startswith(key + "."):
                _unlink_quietly(os.path.join(tmp, name))

    def _ensure_artifact_locked(self, entry):
        """Flip a ready entry to honest error when its WAV vanished externally."""
        if entry["state"] != "ready":
            return
        session = entry["meta"]["sessionId"]
        key = entry["meta"]["key"]
        if not os.path.isfile(self._canonical_wav(session, key, entry["retained"])):
            entry["state"] = "error"
            entry["error"] = "artifact missing from disk"
            entry["retained"] = False
            entry["retain_requested"] = False  # no saved file exists; next ACK must re-decide

    # ---- worker ----------------------------------------------------------------

    def _owns_locked(self, entry, job):
        return (entry is not None and not entry["cancelled"] and
                entry["generation"] == job["generation"])

    def _work(self):
        while True:
            with self._cond:
                while not self._jobs:
                    if self._shutdown:
                        return
                    self._cond.wait()
                job = self._jobs.pop(0)
                if not self._owns_locked(self._registry.get(job["key"]), job):
                    # Stale before the callback: drop without invoking synthesis.
                    _unlink_quietly(job["tmp_wav"])
                    _unlink_quietly(job["tmp_json"])
                    continue
            error = None
            try:
                if callable(self._synthesizer):
                    self._synthesizer(job["text"], job["voice"], job["tmp_wav"])
                    _validate_wav(job["tmp_wav"])
                else:
                    raise ValueError("synthesizer callback is not callable")
            except Exception as exc:  # honest job error; no fallback audio
                error = f"{type(exc).__name__}: {exc}"
            with self._cond:
                entry = self._registry.get(job["key"])
                if not self._owns_locked(entry, job):
                    # Released, cleared, or replaced mid-flight: cleanup ONLY
                    # this job's staging; never publish stale success.
                    _unlink_quietly(job["tmp_wav"])
                    _unlink_quietly(job["tmp_json"])
                    continue
                if error:
                    entry["state"] = "error"
                    entry["error"] = error
                    _unlink_quietly(job["tmp_wav"])
                    _unlink_quietly(job["tmp_json"])
                    continue
                try:
                    meta = dict(entry["meta"])
                    meta["bytes"] = os.path.getsize(job["tmp_wav"])
                    if entry["retain_requested"]:
                        self._publish_saved_locked(job["key"], entry, job, meta)
                    else:
                        session = job["session_id"]
                        tmp_dir = _tmp_dir(self._root, session)
                        # The owned directory can be gone here: an external or
                        # cross-process actor (another server's clear) may have
                        # removed the session tree while this job synthesized.
                        # Recreating the directory we are about to publish into
                        # is honest; real filesystem failures below still
                        # surface as an error status instead of a dead worker.
                        os.makedirs(tmp_dir, exist_ok=True)
                        canonical_json = os.path.join(tmp_dir, job["key"] + ".json")
                        _write_json_atomic(canonical_json, meta)
                        os.replace(job["tmp_wav"], self._canonical_wav(session, job["key"], False))
                        entry["meta"] = meta
                        entry["state"] = "ready"
                        entry["error"] = None
                except OSError as exc:
                    # A publish-time filesystem failure is an honest job error,
                    # not a worker crash: clean up staging and keep serving.
                    entry["state"] = "error"
                    entry["error"] = f"{type(exc).__name__}: {exc}"
                    _unlink_quietly(job["tmp_wav"])
                    _unlink_quietly(job["tmp_json"])

    def _publish_saved_locked(self, key, entry, job, meta):
        """Move a staging artifact to saved atomically; caller holds the lock."""
        saved = _saved_dir(self._root, job["session_id"])
        os.makedirs(saved, exist_ok=True)
        saved_json = os.path.join(saved, key + ".json")
        _write_json_atomic(saved_json, meta)
        os.replace(job["tmp_wav"], os.path.join(saved, key + ".wav"))
        _unlink_quietly(job["tmp_json"])
        entry["meta"] = meta
        entry["state"] = "ready"
        entry["error"] = None
        entry["retained"] = True

    # ---- public API --------------------------------------------------------------

    @staticmethod
    def _validate_args(session_id, comment_id, reply_id, text, voice):
        if (not isinstance(session_id, str) or not session_id or
                os.path.basename(session_id) != session_id or session_id in (".", "..")):
            raise ValueError("session_id must be a plain directory name")
        if not isinstance(reply_id, str):
            raise ValueError("reply_id must be a string (empty string is a valid legacy id-less reply)")
        for label, value in (("comment_id", comment_id), ("text", text), ("voice", voice)):
            if not isinstance(value, str) or not value:
                raise ValueError(f"{label} must be a non-empty string")

    def _status_locked(self, entry):
        status = {"key": entry["meta"]["key"], "state": entry["state"],
                  "retained": entry["retained"]}
        if entry["error"]:
            status["error"] = entry["error"]
        return status

    def prepare(self, session_id, comment_id, reply_id, text, voice):
        """Queue on-demand generation; dedupes same content+voice+identity."""
        self._validate_args(session_id, comment_id, reply_id, text, voice)
        key = _key(session_id, comment_id, reply_id, text, voice)
        if not callable(self._synthesizer):
            return {"key": key, "state": "error", "retained": False,
                    "error": "synthesizer callback is not callable"}
        with self._cond:
            if self._shutdown:
                return {"key": key, "state": "error", "retained": False,
                        "error": "reply-audio store is shut down"}
            self._sweep_stale_tmp()
            entry = self._registry.get(key)
            if entry is not None:
                self._ensure_artifact_locked(entry)
                if entry["state"] == "error":
                    entry["state"] = "pending"  # retry on next prepare
                    entry["error"] = None
                    # A fresh generation starts temporary: audio regenerated after
                    # an error (missing file or engine failure) has not been played,
                    # so only a new successful-play ACK may retain it.
                    entry["retained"] = False
                    entry["retain_requested"] = False
                    self._jobs.append(self._job(session_id, key, text, voice,
                                                entry["generation"]))
                    self._cond.notify()
                return self._status_locked(entry)
            meta = {"key": key, "sessionId": session_id, "commentId": comment_id,
                    "replyId": reply_id, "text": text, "voice": voice,
                    "createdAt": _now()}
            entry = self._entry(meta, state="pending", retained=False)
            entry["generation"] = self._next_generation()
            self._registry[key] = entry
            self._jobs.append(self._job(session_id, key, text, voice, entry["generation"]))
            self._cond.notify()
            return self._status_locked(entry)

    def _job(self, session_id, key, text, voice, generation):
        """A synthesis job with its OWN staging paths (never shared by key)."""
        tmp = _tmp_dir(self._root, session_id)
        os.makedirs(tmp, exist_ok=True)
        self._token += 1
        staging = os.path.join(tmp, f"{key}.{self._token}")
        return {"key": key, "generation": generation, "session_id": session_id,
                "text": text, "voice": voice,
                "tmp_wav": staging + ".wav", "tmp_json": staging + ".json"}

    def status(self, key):
        """Status dict {key,state,retained,error?} or None when unknown."""
        if not isinstance(key, str) or not key:
            return None
        with self._lock:
            entry = self._registry.get(key)
            if entry is None:
                return None
            self._ensure_artifact_locked(entry)
            return self._status_locked(entry)

    def record(self, key):
        """Identity metadata for server authorization/revalidation, or None."""
        if not isinstance(key, str) or not key:
            return None
        with self._lock:
            entry = self._registry.get(key)
            if entry is None:
                return None
            return dict(entry["meta"])

    def path(self, key):
        """Absolute path of the ready WAV for this store, or None."""
        if not isinstance(key, str) or not key:
            return None
        with self._lock:
            entry = self._registry.get(key)
            if entry is None:
                return None
            self._ensure_artifact_locked(entry)
            if entry["state"] != "ready":
                return None
            session = entry["meta"]["sessionId"]
            wav = self._canonical_wav(session, key, entry["retained"])
            return os.path.abspath(wav) if os.path.isfile(wav) else None

    def retain(self, key):
        """Atomically persist a ready artifact (temp -> durable); survives restart."""
        if not isinstance(key, str) or not key:
            return None
        with self._cond:
            entry = self._registry.get(key)
            if entry is None:
                return None
            self._ensure_artifact_locked(entry)
            entry["retain_requested"] = True
            if entry["state"] == "ready" and not entry["retained"]:
                session = entry["meta"]["sessionId"]
                tmp_wav = self._canonical_wav(session, key, False)
                if os.path.isfile(tmp_wav):
                    job = {"key": key, "session_id": session, "tmp_wav": tmp_wav,
                           "tmp_json": os.path.join(_tmp_dir(self._root, session), key + ".json")}
                    self._publish_saved_locked(key, entry, job, dict(entry["meta"]))
            return self._status_locked(entry)

    def release(self, key):
        """Discard ONLY temporary/unretained job+artifact; retained untouched."""
        if not isinstance(key, str) or not key:
            return None
        with self._cond:
            entry = self._registry.get(key)
            if entry is None:
                return None
            self._ensure_artifact_locked(entry)
            status = self._status_locked(entry)
            if entry["retained"]:
                return status
            entry["cancelled"] = True
            self._discard_temp_files(entry["meta"]["sessionId"], key)
            del self._registry[key]
            return status

    def usage(self):
        """Real bytes/files across this project's owned reply-audio cache.

        Counts every artifact under the owned root (saved vs temporary),
        including leftovers of unregistered/deleted sessions — matching
        clear() scope so usage never under-reports real disk growth.
        Document audio, previews, comments and marks live elsewhere and
        never appear here.
        """
        total = {"bytes": 0, "files": 0, "temporaryBytes": 0, "temporaryFiles": 0}
        with self._lock:
            self._sweep_stale_tmp()
        if not os.path.isdir(self._root):
            return total
        for session in os.listdir(self._root):
            for kind, prefix in (("saved", None), ("tmp", "temporary")):
                directory = os.path.join(_session_dir(self._root, session), kind)
                if not os.path.isdir(directory):
                    continue
                for name in os.listdir(directory):
                    path = os.path.join(directory, name)
                    try:
                        size = os.path.getsize(path)
                    except OSError:
                        continue
                    total["bytes"] += size
                    total["files"] += 1
                    if prefix:
                        total["temporaryBytes"] += size
                        total["temporaryFiles"] += 1
        return total

    def clear(self):
        """Remove this project's saved reply audio and cancel/discard temp work.

        Returns usage() after the clear; raises RuntimeError listing any
        deletion that actually failed (best-effort across all sessions first)
        instead of silently claiming success. Never touches recordings,
        comments, marks, previews, or document audio — they live outside
        this tree.
        """
        failures = []
        with self._cond:
            for key, entry in list(self._registry.items()):
                entry["cancelled"] = True
            self._registry.clear()
            self._jobs.clear()  # queued work must not run after clear
            if os.path.isdir(self._root):
                for session in os.listdir(self._root):
                    try:
                        shutil.rmtree(os.path.join(self._root, session))
                    except OSError as exc:
                        failures.append(f"{session}: {exc}")
            self._cond.notify_all()
        if failures:
            raise RuntimeError("reply-audio clear failed for " + "; ".join(failures))
        return self.usage()

    def shutdown(self):
        """Stop accepting work; drop queued jobs and cancel temp work safely.

        Retained files are never deleted here; an in-flight synthesis whose
        entry was cancelled cleans up only its own staging path.
        """
        with self._cond:
            self._shutdown = True
            self._jobs.clear()  # queued work must not run after shutdown
            for key, entry in list(self._registry.items()):
                if not entry["retained"]:
                    entry["cancelled"] = True
                    self._discard_temp_files(entry["meta"]["sessionId"], key)
                    del self._registry[key]
            self._cond.notify_all()
