"""Durable, cross-process-safe project state for read-to-me."""
import contextlib
import datetime
import json
import os
import tempfile
import uuid

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows uses msvcrt locking below
    fcntl = None

try:
    import msvcrt
except ImportError:  # pragma: no cover - POSIX uses fcntl
    msvcrt = None


@contextlib.contextmanager
def _file_lock(file):
    if fcntl:
        fcntl.flock(file.fileno(), fcntl.LOCK_EX)
    elif msvcrt:
        file.seek(0)
        if os.path.getsize(file.name) == 0:
            file.write(b"\0")
            file.flush()
        file.seek(0)
        msvcrt.locking(file.fileno(), msvcrt.LK_LOCK, 1)
    else:
        raise RuntimeError("cross-process file locking is unsupported on this platform")
    try:
        yield
    finally:
        if fcntl:
            fcntl.flock(file.fileno(), fcntl.LOCK_UN)
        else:
            file.seek(0)
            msvcrt.locking(file.fileno(), msvcrt.LK_UNLCK, 1)


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def session_id():
    return uuid.uuid4().hex


def paths(project):
    root = os.path.join(project, ".read-to-me")
    return root, os.path.join(root, "read-to-me.json")


@contextlib.contextmanager
def locked(project):
    root, _ = paths(project)
    os.makedirs(root, exist_ok=True)
    ignore_path = os.path.join(root, ".gitignore")
    try:
        with open(ignore_path, encoding="utf-8") as ignore:
            existing = ignore.read().splitlines()
    except FileNotFoundError:
        existing = []
    if "*" not in existing:
        with open(ignore_path, "a", encoding="utf-8") as ignore:
            if existing and existing[-1] != "":
                ignore.write("\n")
            ignore.write("*\n")
    lock_path = os.path.join(root, ".state.lock")
    with open(lock_path, "a+b") as lock:
        with _file_lock(lock):
            yield

def read_state(project):
    _, path = paths(project)
    if not os.path.exists(path):
        return {"version": 1, "sessions": [], "marks": [], "comments": []}
    with open(path, encoding="utf-8") as f:
        state = json.load(f)
    if (not isinstance(state, dict) or state.get("version") != 1 or
            not all(isinstance(state.get(k), list) for k in ("sessions", "marks", "comments"))):
        raise ValueError("invalid read-to-me project state schema")
    for index, comment in enumerate(state["comments"]):
        if not isinstance(comment, dict):
            raise ValueError(f"invalid read-to-me project comment at index {index}: expected an object")
        replies = comment.get("replies")
        if not isinstance(replies, list):
            raise ValueError(
                f"invalid read-to-me project comment at index {index}: replies must be a list"
            )
        for reply_index, reply in enumerate(replies):
            if not isinstance(reply, dict):
                raise ValueError(
                    f"invalid read-to-me project comment at index {index}: "
                    f"reply at index {reply_index} must be an object"
                )
    return state


def session_directory(project, sid):
    """Resolve a session's event-log directory from its persisted registry entry."""
    state = read_state(project)
    session = next((item for item in state["sessions"] if item.get("id") == sid), None)
    if session is None:
        return None
    recorded = session.get("sessionDir")
    if recorded:
        return os.path.realpath(recorded)
    return os.path.realpath(os.path.join(paths(project)[0], "sessions", sid))


def write_state(project, state):
    root, path = paths(project)
    fd, tmp = tempfile.mkstemp(prefix=".read-to-me-", dir=root)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def update(project, mutator):
    with locked(project):
        state = read_state(project)
        original = json.dumps(state, sort_keys=True, ensure_ascii=False)
        result = mutator(state)
        if json.dumps(state, sort_keys=True, ensure_ascii=False) != original:
            write_state(project, state)
        return result, state

def _drain_pending_locked(project, state):
    pending = state.get("_pendingEvents", [])
    for item in pending:
        append_event(item["sessionDir"], item["event"])
    if pending:
        del state["_pendingEvents"]
        write_state(project, state)


def drain_pending(project):
    with locked(project):
        state = read_state(project)
        _drain_pending_locked(project, state)


def update_with_event(project, session_dir, mutator, event_factory):
    """Commit state and its event together, then drain the durable outbox."""
    with locked(project):
        state = read_state(project)
        original = json.dumps(state, sort_keys=True, ensure_ascii=False)
        result, event_type, data = mutator(state)
        if event_type is None:
            if json.dumps(state, sort_keys=True, ensure_ascii=False) != original:
                write_state(project, state)
            _drain_pending_locked(project, state)
            return result, None
        event = event_factory(event_type, data)
        state.setdefault("_pendingEvents", []).append(
            {"sessionDir": session_dir, "event": event}
        )
        write_state(project, state)
        _drain_pending_locked(project, state)
        return result, event


def emit_event(project, session_dir, event_type, sid, data=None):
    def mutate(state):
        return None, event_type, data
    return update_with_event(
        project, session_dir, mutate,
        lambda kind, payload: event(kind, sid, payload)
    )[1]


def _append_event_once(path, event):
    ids = set()
    last_line_terminated = True
    try:
        with open(path, "rb") as existing:
            while True:
                start = existing.tell()
                line = existing.readline()
                if not line:
                    break
                terminated = line.endswith(b"\n")
                if line.strip():
                    try:
                        record = json.loads(line)
                    except (json.JSONDecodeError, UnicodeDecodeError):
                        if terminated:
                            raise
                        # Only an unterminated final fragment can be the result
                        # of an interrupted append. Keep every complete record.
                        with open(path, "r+b") as repair:
                            repair.truncate(start)
                            repair.flush()
                            os.fsync(repair.fileno())
                        last_line_terminated = True
                        break
                    if not isinstance(record, dict):
                        raise ValueError("invalid event record in events.jsonl")
                    ids.add(record.get("id"))
                last_line_terminated = terminated
    except FileNotFoundError:
        pass

    # A valid final record without LF must be delimited before another append.
    if not last_line_terminated and os.path.exists(path):
        with open(path, "ab") as existing:
            existing.write(b"\n")
            existing.flush()
            os.fsync(existing.fileno())
    if event["id"] not in ids:
        with open(path, "a", encoding="utf-8") as f:
            f.write(json.dumps(event, ensure_ascii=False, separators=(",", ":")) + "\n")
            f.flush()
            os.fsync(f.fileno())


def append_event(session_dir, event):
    os.makedirs(session_dir, exist_ok=True)
    path = os.path.join(session_dir, "events.jsonl")
    lock_path = os.path.join(session_dir, ".events.lock")
    with open(lock_path, "a+b") as lock:
        with _file_lock(lock):
            _append_event_once(path, event)


def event(event_type, sid, data=None):
    result = {"id": uuid.uuid4().hex, "type": event_type, "sessionId": sid, "createdAt": now()}
    if data:
        result.update(data)
    return result


def register_session(project, session, session_dir):
    session_record = dict(session)
    session_record["sessionDir"] = os.path.realpath(session_dir)

    def mutate(state):
        existing = next((s for s in state["sessions"] if s.get("id") == session["id"]), None)
        if existing is not None:
            for key in ("duration", "voice"):
                if session.get(key) is not None:
                    existing[key] = session[key]
            # Legacy sessions may be replayed from outside the project tree.
            # Keep their actual event-log location instead of guessing a path.
            existing["sessionDir"] = session_record["sessionDir"]
            return False, None, None
        state["sessions"].append(session_record)
        return True, "session.created", {
            "source": session.get("source"), "title": session.get("title")
        }
    created, _ = update_with_event(
        project, session_dir, mutate,
        lambda kind, data: event(kind, session["id"], data)
    )
    return created


STARRED_EVENT_KINDS = ("message.starred", "message.unstarred")
_COMMENT_HISTORY_EVENT_TYPES = ("comment.created", "comment.updated")
COMMENT_RECEIVED_EVENT_TYPE = "comment.received"


def reply_key(reply):
    """Stable reply identity matching the player's `reply.id ?? createdAt:text`.

    Replies written by older tooling may lack an id; the legacy key keeps
    those addressable without rewriting persisted records. Like the player's
    `??`, only a missing (None) id falls back — a present id is stringified
    as-is.
    """
    identity = reply.get("id")
    if identity is not None:
        return str(identity)
    return f"{reply.get('createdAt') or ''}:{reply.get('text') or ''}"


def _star_target(comment, reply_id):
    if reply_id is None:
        return comment
    for reply in comment.get("replies", []):
        if reply_key(reply) == reply_id:
            return reply
    return None


def set_message_star(project, comment_id, reply_id, starred):
    """Durably star or unstar a comment (reply_id None) or one of its replies.

    Idempotent desired-state setter: the flag only changes when needed and
    no event is emitted when the flag is already in the requested state, so
    repeat toggles never spam the log. Star kinds are message.starred /
    message.unstarred — deliberately NOT comment.* — so the default comment
    watcher and reply tooling stay asleep. The flag never touches comment or
    reply text, edit timestamps, or unread tracking.

    Raises ValueError for invalid arguments and KeyError when the comment,
    reply, or its session is missing (deleted targets are never resurrected).
    """
    if not isinstance(comment_id, str) or not comment_id:
        raise ValueError("comment_id must be a non-empty string")
    if reply_id is not None and not isinstance(reply_id, str):
        raise ValueError("reply_id must be None or a string")
    if type(starred) is not bool:
        raise ValueError("starred must be a boolean")

    with locked(project):
        state = read_state(project)
        comment = next((item for item in state["comments"]
                        if item.get("id") == comment_id), None)
        if comment is None:
            raise KeyError(f"comment not found: {comment_id}")
        if _star_target(comment, reply_id) is None:
            raise KeyError(f"reply not found on comment {comment_id}: {reply_id}")
        sid = comment.get("sessionId")
        if not any(item.get("id") == sid for item in state["sessions"]):
            raise KeyError(f"comment session is not registered: {sid}")
        session_dir = session_directory(project, sid)

    def mutate(state):
        comment = next((item for item in state["comments"]
                        if item.get("id") == comment_id), None)
        if comment is None:
            raise KeyError(f"comment not found: {comment_id}")
        target = _star_target(comment, reply_id)
        if target is None:
            raise KeyError(f"reply not found on comment {comment_id}: {reply_id}")
        if (target.get("starred") is True) == starred:
            return comment, None, None
        if starred:
            target["starred"] = True
        else:
            target.pop("starred", None)
        kind = STARRED_EVENT_KINDS[0] if starred else STARRED_EVENT_KINDS[1]
        return comment, kind, {
            "commentId": comment_id,
            "replyId": None if reply_id is None else reply_key(target),
            "threadId": comment.get("threadId"),
            "starred": starred,
        }

    snapshot, _ = update_with_event(
        project, session_dir, mutate,
        lambda kind, data: event(kind, sid, data)
    )
    return snapshot


def find_comment_revision_event(project, comment_id, event_id):
    """Resolve and validate a comment.created/comment.updated event for a comment.

    Returns (comment, session_dir, record) from a coherent persisted snapshot.
    Raises KeyError for a deleted comment or unregistered session, and
    ValueError for a missing event id, a non-revision event type, or an event
    belonging to a different comment or session. Never mutates state.
    """
    if not isinstance(comment_id, str) or not comment_id:
        raise ValueError("comment_id must be a non-empty string")
    if not isinstance(event_id, str) or not event_id:
        raise ValueError("event_id must be a non-empty string")
    drain_pending(project)
    with locked(project):
        state = read_state(project)
        comment = next((item for item in state["comments"]
                        if item.get("id") == comment_id), None)
        if comment is None:
            raise KeyError(f"comment not found: {comment_id}")
        sid = comment.get("sessionId")
        if not any(item.get("id") == sid for item in state["sessions"]):
            raise KeyError(f"comment session is not registered: {sid}")
        session_dir = session_directory(project, sid)
    record = None
    for candidate in _read_session_event_log(session_dir):
        if candidate.get("id") == event_id:
            record = candidate
            break
    if record is None:
        raise ValueError(f"event not found in session log: {event_id}")
    if record.get("type") not in _COMMENT_HISTORY_EVENT_TYPES:
        raise ValueError(f"event is not a comment revision: {event_id}")
    if record.get("sessionId") != sid or record.get("commentId") != comment_id:
        raise ValueError(f"event does not belong to comment {comment_id}: {event_id}")
    return comment, session_dir, record


def record_comment_receipt(project, comment_id, event_id):
    """Durably acknowledge that an agent received a comment revision event.

    Validates the owning comment.created/comment.updated event is the latest
    revision event for the comment in append order and that its snapshot
    matches the comment's current text and updatedAt (older, stale revisions
    are rejected without mutation; event ids stay authoritative even when
    roundtrip edits or frozen clocks make an older snapshot look current)
    and persists comment.agentReceived =
    {eventId, commentUpdatedAt, at}. Comment text, updatedAt, replies, and
    unread data are never touched. Emits comment.received, which is excluded
    from the default watcher allow-list and revision history by construction.

    Idempotent: repeating the same active receipt, or acknowledging an event
    a reply already explicitly completed via reply.observedEventId, mutates
    nothing and emits no event. Raises KeyError for deleted targets and
    ValueError for missing/mismatched/stale events.
    """
    comment, session_dir, record = find_comment_revision_event(project, comment_id, event_id)
    # Event IDs are authoritative: the supplied event must be the LATEST
    # created/updated event for this comment in append order, so equal
    # timestamps or roundtrip text cannot let an older event claim a newer
    # revision.
    latest = None
    for candidate in _read_session_event_log(session_dir):
        if (candidate.get("type") in _COMMENT_HISTORY_EVENT_TYPES
                and candidate.get("sessionId") == comment.get("sessionId")
                and candidate.get("commentId") == comment_id):
            latest = candidate
    if latest is None or latest.get("id") != event_id:
        raise ValueError(
            f"event {event_id} is not the latest revision of comment {comment_id}")
    snapshot = record.get("comment")
    if (not isinstance(snapshot, dict)
            or snapshot.get("text") != comment.get("text")
            or snapshot.get("updatedAt") != comment.get("updatedAt")):
        raise ValueError(
            f"event {event_id} is a stale revision of comment {comment_id}")
    sid = comment.get("sessionId")

    def mutate(state):
        comment = next((item for item in state["comments"]
                        if item.get("id") == comment_id), None)
        if comment is None:
            raise KeyError(f"comment not found: {comment_id}")
        replies = comment.get("replies") or []
        if any(isinstance(reply, dict) and reply.get("observedEventId") == event_id
               for reply in replies):
            # A reply already explicitly completed this event.
            return None, None, None
        existing = comment.get("agentReceived")
        if (isinstance(existing, dict) and existing.get("eventId") == event_id
                and existing.get("commentUpdatedAt") == comment.get("updatedAt")):
            return existing, None, None
        receipt = {
            "eventId": event_id,
            "commentUpdatedAt": comment.get("updatedAt"),
            "at": now(),
        }
        comment["agentReceived"] = receipt
        return receipt, COMMENT_RECEIVED_EVENT_TYPE, {
            "commentId": comment_id,
            "threadId": comment.get("threadId"),
            "eventId": event_id,
        }

    receipt, _ = update_with_event(
        project, session_dir, mutate,
        lambda kind, data: event(kind, sid, data)
    )
    return receipt


def _read_session_event_log(session_dir):
    """Parse a session's durable event log in append order.

    A trailing unterminated fragment is an interrupted append, not an event.
    A missing log yields no events; partial history stays explicit.
    """
    path = os.path.join(session_dir, "events.jsonl")
    records = []
    try:
        with open(path, encoding="utf-8") as stream:
            for line in stream:
                if not line.strip():
                    continue
                try:
                    record = json.loads(line)
                except json.JSONDecodeError:
                    if not line.endswith("\n"):
                        continue
                    raise ValueError("invalid event record in " + path)
                if isinstance(record, dict) and record.get("id"):
                    records.append(record)
    except FileNotFoundError:
        pass
    return records


def comment_history(project, sid, thread_id):
    """Genuine per-comment revision history recovered from the session event log.

    Only comments still live in the requested thread are reported — deleted
    comments are never resurrected. Revisions come solely from recorded
    comment.created/comment.updated snapshots in append order, skipping
    successive identical text. available means at least one genuine revision
    was recorded; complete means the original comment.created is known.
    Missing or partial logs stay explicit: no fabricated original, no
    guessed history, and no answer-provenance labels.
    """
    if not isinstance(sid, str) or not sid:
        raise ValueError("session_id must be a non-empty string")
    if not isinstance(thread_id, str) or not thread_id:
        raise ValueError("thread_id must be a non-empty string")

    drain_pending(project)
    with locked(project):
        state = read_state(project)
        live = [item for item in state["comments"]
                if item.get("id") and item.get("sessionId") == sid
                and item.get("threadId") == thread_id]
        session_dir = session_directory(project, sid)

    revisions_by_comment = {item["id"]: [] for item in live}
    if session_dir is not None:
        for record in _read_session_event_log(session_dir):
            if record.get("sessionId") != sid:
                continue
            kind = record.get("type")
            if kind not in _COMMENT_HISTORY_EVENT_TYPES:
                continue
            comment_id = record.get("commentId")
            if comment_id not in revisions_by_comment:
                continue
            snapshot = record.get("comment")
            if not isinstance(snapshot, dict) or not isinstance(snapshot.get("text"), str):
                continue
            revisions = revisions_by_comment[comment_id]
            if revisions and revisions[-1]["text"] == snapshot["text"]:
                continue
            revisions.append({
                "id": record["id"],
                "text": snapshot["text"],
                "createdAt": record.get("createdAt", ""),
                "kind": "created" if kind == "comment.created" else "updated",
            })

    return {"comments": {
        item["id"]: {
            "available": bool(revisions_by_comment[item["id"]]),
            "complete": (bool(revisions_by_comment[item["id"]])
                         and revisions_by_comment[item["id"]][0]["kind"] == "created"),
            "revisions": revisions_by_comment[item["id"]],
        }
        for item in live
    }}

