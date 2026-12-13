"""CLI commands for durable read-to-me comments."""
import argparse
import json
import os
import sys
import time
import uuid

import project_store




def _read_events(project, session_filter=None):
    """Drain the outbox and read a coherent persisted event snapshot."""
    project_store.drain_pending(project)
    with project_store.locked(project):
        state = project_store.read_state(project)
        records = []
        for session in state.get("sessions", []):
            sid = session.get("id")
            if not sid or (session_filter is not None and sid != session_filter):
                continue
            path = os.path.join(project_store.session_directory(project, sid), "events.jsonl")
            try:
                with open(path, encoding="utf-8") as stream:
                    for line_number, line in enumerate(stream):
                        if not line.strip():
                            continue
                        try:
                            event = json.loads(line)
                        except json.JSONDecodeError:
                            # An interrupted final append is not a persisted event.
                            if not line.endswith("\n"):
                                continue
                            raise ValueError("invalid event record in " + path)
                        if (isinstance(event, dict) and event.get("id")
                                and event.get("sessionId") == sid):
                            records.append((event.get("createdAt", ""), sid,
                                            line_number, event["id"], event))
            except FileNotFoundError:
                continue
    records.sort(key=lambda item: (item[0], item[1], item[2], item[3]))
    return [record[-1] for record in records]


def _event_types(value):
    requested = [item.strip() for item in value.split(",") if item.strip()]
    if not requested or any(item not in ("comment", "finished") for item in requested):
        raise argparse.ArgumentTypeError("events must be a comma-separated list of comment,finished")
    types = set()
    if "comment" in requested:
        types.update(("comment.created", "comment.updated"))
    if "finished" in requested:
        types.add("playback.finished")
    return types


def _cmd_reply(args):
    project = args.project_resolver(os.getcwd(), args.project)
    try:
        with open(args.file, "r", encoding="utf-8") as source:
            text = source.read()
        if not text.strip():
            print("error: reply file is blank", file=sys.stderr)
            return 2
        state = project_store.read_state(project)
    except (OSError, UnicodeError, ValueError) as error:
        print("error: " + str(error), file=sys.stderr)
        return 2
    initial = next((item for item in state.get("comments", [])
                    if item.get("id") == args.comment_id), None)
    if initial is None:
        print("error: comment not found (it may have been deleted)", file=sys.stderr)
        return 1
    session = next((item for item in state.get("sessions", [])
                    if item.get("id") == initial.get("sessionId")), None)
    if session is None:
        print("error: comment session is not registered", file=sys.stderr)
        return 2
    session_dir = project_store.session_directory(project, initial["sessionId"])
    session_id = initial["sessionId"]
    result = {"comment": None}
    if args.observed_event is not None:
        try:
            project_store.find_comment_revision_event(
                project, args.comment_id, args.observed_event)
        except KeyError as error:
            print("error: " + str(error), file=sys.stderr)
            return 1
        except ValueError as error:
            print("error: " + str(error), file=sys.stderr)
            return 2

    def mutate(state):
        comment = next((item for item in state.get("comments", [])
                        if item.get("id") == args.comment_id), None)
        if comment is None:
            return None, None, None
        reply = {"id": uuid.uuid4().hex, "text": text,
                 "createdAt": project_store.now()}
        if args.provider is not None:
            reply["provider"] = args.provider
        if args.model is not None:
            reply["model"] = args.model
        if args.observed_event is not None:
            reply["observedEventId"] = args.observed_event
        comment.setdefault("replies", []).append(reply)
        receipt = comment.get("agentReceived")
        if (args.observed_event is not None and isinstance(receipt, dict)
                and receipt.get("eventId") == args.observed_event):
            # Same-atomic-commit receipt completion. An older or unqualified
            # reply never guesses and never clears a newer active receipt.
            comment.pop("agentReceived", None)
        snapshot = dict(comment)
        snapshot["replies"] = list(comment["replies"])
        result["comment"] = snapshot
        return snapshot, "comment.replied", {
            "commentId": comment["id"], "threadId": comment.get("threadId"),
            "comment": snapshot,
        }

    try:
        _, event = project_store.update_with_event(
            project, session_dir, mutate,
            lambda kind, data: project_store.event(kind, session_id, data),
        )
    except (OSError, ValueError) as error:
        print("error: " + str(error), file=sys.stderr)
        return 2
    if result["comment"] is None:
        print("error: comment not found (it may have been deleted)", file=sys.stderr)
        return 1
    print(json.dumps({"comment": result["comment"], "event": event}, ensure_ascii=False))
    return 0

def _cmd_received(args):
    project = args.project_resolver(os.getcwd(), args.project)
    try:
        receipt = project_store.record_comment_receipt(
            project, args.comment_id, args.event)
    except KeyError as error:
        print("error: " + str(error), file=sys.stderr)
        return 1
    except (OSError, ValueError) as error:
        print("error: " + str(error), file=sys.stderr)
        return 2
    print(json.dumps({"receipt": receipt}, ensure_ascii=False))
    return 0


def _cmd_watch(args):
    project = args.project_resolver(args.project, args.project)
    try:
        types = args.events
        events = _read_events(project, args.session)
        seen_ids = set()
        if args.after is not None:
            ids = [event["id"] for event in events]
            if args.after not in ids:
                print("error: unknown event cursor: " + args.after, file=sys.stderr)
                return 2
            # Mark only the prefix through the cursor as handled; events after it
            # in this snapshot are durable catch-up events.
            seen_ids.update(ids[:ids.index(args.after) + 1])
        else:
            # Default watches begin at the current tail, not the backlog.
            seen_ids.update(event["id"] for event in events)
        while True:
            for event in events:
                event_id = event["id"]
                if event_id in seen_ids:
                    continue
                seen_ids.add(event_id)
                if event.get("type") in types:
                    print(json.dumps(event, ensure_ascii=False), flush=True)
                    return 0
            time.sleep(0.2)
            events = _read_events(project, args.session)
    except (OSError, ValueError) as error:
        print("error: " + str(error), file=sys.stderr)
        return 2


def add_subparsers(subparsers, project_resolver):
    """Register reply/watch commands using the injected project resolver."""
    reply = subparsers.add_parser("reply", help="reply to a player comment")
    reply.add_argument("comment_id")
    reply.add_argument("--file", required=True, help="UTF-8 Markdown reply file")
    reply.add_argument("--project", help="project root (default: discover from cwd)")
    reply.add_argument("--provider", help="actual provider that authored the reply")
    reply.add_argument("--model", help="actual model that authored the reply")
    reply.add_argument("--observed-event",
                       help="comment.created/comment.updated event id this reply answers")
    reply.set_defaults(func=_cmd_reply, project_resolver=project_resolver)

    received = subparsers.add_parser(
        "received", help="acknowledge receipt of a comment revision event")
    received.add_argument("comment_id")
    received.add_argument("--event", required=True,
                          help="comment.created/comment.updated event id received")
    received.add_argument("--project", help="project root (default: discover from cwd)")
    received.set_defaults(func=_cmd_received, project_resolver=project_resolver)

    watch = subparsers.add_parser("watch", help="wait for a comment or playback completion")
    watch.add_argument("project", help="project root")
    watch.add_argument("--session", help="only watch this session")
    watch.add_argument("--after", help="resume after this persisted event ID")
    watch.add_argument("--events", type=_event_types,
                       default=_event_types("comment,finished"),
                       help="comma-separated event classes: comment,finished")
    watch.set_defaults(func=_cmd_watch, project_resolver=project_resolver)
