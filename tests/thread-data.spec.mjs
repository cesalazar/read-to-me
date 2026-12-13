import { test, expect } from "@playwright/test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureFixture, startServer, freePort, createProjectContext, REPO } from "./helpers.mjs";

test.beforeAll(async () => { await ensureFixture(); });

const cli = join(REPO, "scripts", "rtt.py");
const SCRIPTS = join(REPO, "scripts");

async function withServer(projectRoot, fn) {
  const port = freePort();
  const server = await startServer(port, {}, { projectRoot });
  try {
    await fn(`http://127.0.0.1:${port}`, server);
  } finally {
    server.kill();
    server.cleanup?.();
  }
}

async function createComment(base, text, units = [1, 1]) {
  const response = await fetch(base + "/comments", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ units, text }),
  });
  expect(response.ok).toBe(true);
  return (await response.json()).comment;
}

async function editComment(base, commentId, text) {
  const response = await fetch(`${base}/comments/${commentId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  expect(response.ok).toBe(true);
  return (await response.json()).comment;
}

function runStore(code, ...args) {
  return spawnSync("python3", ["-c", code, ...args], { encoding: "utf8" });
}

const STAR_CODE = `
import json, sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import project_store
reply_id = json.loads(sys.argv[3])
starred = json.loads(sys.argv[4])
try:
    snapshot = project_store.set_message_star(sys.argv[1], sys.argv[2], reply_id, starred)
except KeyError as error:
    print(json.dumps({"error": "key", "message": str(error)}))
    sys.exit(3)
except ValueError as error:
    print(json.dumps({"error": "value", "message": str(error)}))
    sys.exit(2)
print(json.dumps({"comment": snapshot}, ensure_ascii=False))
`;

const HISTORY_CODE = `
import json, sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import project_store
print(json.dumps(project_store.comment_history(sys.argv[1], sys.argv[2], sys.argv[3]), ensure_ascii=False))
`;

function setStar(projectRoot, commentId, replyId, starred) {
  return runStore(STAR_CODE, projectRoot, commentId, JSON.stringify(replyId ?? null), JSON.stringify(starred));
}

function readHistory(projectRoot, sessionId, threadId) {
  const result = runStore(HISTORY_CODE, projectRoot, sessionId, threadId);
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout);
}

function readEvents(server) {
  const path = join(server.sessionDir, "events.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
}

function replyKeyOf(reply) {
  return reply.id ?? `${reply.createdAt || ""}:${reply.text || ""}`;
}

test("stars persist durably, toggle idempotently, and leave text, timestamps, and unread state untouched", async () => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async (base, server) => {
      const comment = await createComment(base, "Star me");
      const star = setStar(context.projectRoot, comment.id, null, true);
      expect(star.status).toBe(0);
      expect(star.stdout).toContain('"starred": true');

      const state = await (await fetch(base + "/project.json")).json();
      const saved = state.comments.find(item => item.id === comment.id);
      expect(saved.starred).toBe(true);
      const { text, createdAt, updatedAt } = saved;

      const starEvents = readEvents(server).filter(event => event.type === "message.starred");
      expect(starEvents).toHaveLength(1);
      expect(starEvents[0]).toMatchObject({ commentId: comment.id, replyId: null, starred: true });

      // Desired-state repeat: no duplicate event, no timestamp churn.
      const again = setStar(context.projectRoot, comment.id, null, true);
      expect(again.status).toBe(0);
      expect(readEvents(server).filter(event => event.type === "message.starred")).toHaveLength(1);
      const unchanged = await (await fetch(base + "/project.json")).json();
      const afterRepeat = unchanged.comments.find(item => item.id === comment.id);
      expect(afterRepeat).toMatchObject({ text, createdAt, updatedAt, starred: true });

      const unstar = setStar(context.projectRoot, comment.id, null, false);
      expect(unstar.status).toBe(0);
      const finalState = await (await fetch(base + "/project.json")).json();
      expect(finalState.comments.find(item => item.id === comment.id)).not.toHaveProperty("starred");
      const unstarEvents = readEvents(server).filter(event => event.type === "message.unstarred");
      expect(unstarEvents).toHaveLength(1);
      expect(unstarEvents[0]).toMatchObject({ commentId: comment.id, replyId: null, starred: false });

      const badArgs = setStar(context.projectRoot, comment.id, null, "yes");
      expect(badArgs.status).toBe(2);
      const missingComment = setStar(context.projectRoot, "no-such-comment", null, true);
      expect(missingComment.status).toBe(3);
      const missingReply = setStar(context.projectRoot, comment.id, "no-such-reply", true);
      expect(missingReply.status).toBe(3);
    });
  } finally {
    context.cleanup();
  }
});

test("reply stars key on legacy-compatible reply identity and survive restart", async () => {
  const context = createProjectContext();
  const temporaryRoot = mkdtempSync(join(tmpdir(), "read-to-me-reply-stars-"));
  try {
    await withServer(context.projectRoot, async base => {
      const comment = await createComment(base, "Two answers please");
      const firstFile = join(temporaryRoot, "first.md");
      const secondFile = join(temporaryRoot, "second.md");
      writeFileSync(firstFile, "First answer.", "utf8");
      writeFileSync(secondFile, "Second answer.", "utf8");
      for (const file of [firstFile, secondFile]) {
        const result = spawnSync("python3", [cli, "reply", comment.id, "--file", file, "--project", context.projectRoot], { encoding: "utf8" });
        expect(result.status).toBe(0);
      }

      const state = await (await fetch(base + "/project.json")).json();
      const saved = state.comments.find(item => item.id === comment.id);
      const keys = saved.replies.map(replyKeyOf);
      expect(keys.every(key => typeof key === "string" && key.length > 0)).toBe(true);

      expect(setStar(context.projectRoot, comment.id, keys[0], true).status).toBe(0);
      expect(setStar(context.projectRoot, comment.id, keys[1], true).status).toBe(0);
      const starred = await (await fetch(base + "/project.json")).json();
      const replies = starred.comments.find(item => item.id === comment.id).replies;
      expect(replies[0].starred).toBe(true);
      expect(replies[1].starred).toBe(true);
      expect(starred.comments.find(item => item.id === comment.id)).not.toHaveProperty("starred");

      // A legacy-shaped reply without an id is still addressable by createdAt:text,
      // and a reply with a PRESENT empty id is addressable by its stringified id
      // ("" — never the createdAt:text fallback).
      const legacyResult = runStore(`
import json, sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import project_store
with project_store.locked(sys.argv[1]):
    state = project_store.read_state(sys.argv[1])
comment = next(item for item in state["comments"] if item["id"] == sys.argv[2])
comment["replies"].append({"text": "Legacy answer.", "createdAt": project_store.now()})
comment["replies"].append({"id": "", "text": "Empty id answer.", "createdAt": project_store.now()})
project_store.write_state(sys.argv[1], state)
legacy, empty_id = comment["replies"][-2:]
print(json.dumps({"legacy": project_store.reply_key(legacy), "emptyId": project_store.reply_key(empty_id)}))
`, context.projectRoot, comment.id);
      expect(legacyResult.status).toBe(0);
      const legacyKeys = JSON.parse(legacyResult.stdout);
      expect(setStar(context.projectRoot, comment.id, legacyKeys.legacy, true).status).toBe(0);
      expect(setStar(context.projectRoot, comment.id, legacyKeys.emptyId, true).status).toBe(0);

      // The empty-id reply was starred by its own key — the comment itself and
      // the neighboring replies were not touched.
      const withEmptyId = await (await fetch(base + "/project.json")).json();
      const emptyIdThread = withEmptyId.comments.find(item => item.id === comment.id);
      expect(emptyIdThread).not.toHaveProperty("starred");
      expect(emptyIdThread.replies.map(reply => reply.starred === true)).toEqual([true, true, true, true]);

      // Unstar exactly one reply; restart; the rest of the flags persist.
      expect(setStar(context.projectRoot, comment.id, keys[0], false).status).toBe(0);
    });
    await withServer(context.projectRoot, async base => {
      const state = await (await fetch(base + "/project.json")).json();
      const comment = state.comments[0];
      const keys = comment.replies.map(replyKeyOf);
      const flags = comment.replies.map(reply => reply.starred === true);
      expect(flags).toEqual([false, true, true, true]);
      expect(setStar(context.projectRoot, comment.id, keys[0], true).status).toBe(0);
      expect(setStar(context.projectRoot, comment.id, "stale-key", true).status).toBe(3);
    });
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
    context.cleanup();
  }
});

test("comment_history returns the original plus ordered edits from the genuine event log", async () => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async base => {
      const edited = await createComment(base, "first wording");
      await createComment(base, "second thread", [2, 2]);
      await editComment(base, edited.id, "second wording");
      await editComment(base, edited.id, "second wording"); // identical: skipped
      await editComment(base, edited.id, "third wording");

      const history = readHistory(context.projectRoot, edited.sessionId, edited.threadId);
      const entry = history.comments[edited.id];
      expect(entry.available).toBe(true);
      expect(entry.complete).toBe(true);
      expect(entry.revisions.map(revision => [revision.text, revision.kind])).toEqual([
        ["first wording", "created"],
        ["second wording", "updated"],
        ["third wording", "updated"],
      ]);
      const stamps = entry.revisions.map(revision => revision.createdAt);
      expect([...stamps].sort()).toEqual(stamps);
      for (const revision of entry.revisions) {
        expect(revision.id).toMatch(/^[0-9a-f]{32}$/);
      }

      // The untouched comment on the same anchor has just its create revision,
      // and the other anchor's comment is not in this thread's history.
      const untouched = readHistory(context.projectRoot, edited.sessionId, edited.threadId).comments;
      expect(Object.keys(untouched)).toEqual([edited.id]);
    });
  } finally {
    context.cleanup();
  }
});

test("comment_history stays explicit about missing logs, partial history, and deleted comments", async () => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async (base, server) => {
      const partial = await createComment(base, "partial wording");
      const deleted = await createComment(base, "soon deleted");
      await editComment(base, deleted.id, "deleted wording");

      const logPath = join(server.sessionDir, "events.jsonl");
      const genuine = readFileSync(logPath, "utf8");

      // Partial: only an update survives — available, not complete, original unknown.
      const orphanEvent = {
        id: "ab".repeat(16),
        type: "comment.updated",
        sessionId: partial.sessionId,
        createdAt: new Date().toISOString().replace("+00:00", "Z"),
        commentId: partial.id,
        threadId: partial.threadId,
        comment: { ...partial, text: "recovered edit" },
      };
      writeFileSync(logPath, JSON.stringify(orphanEvent) + "\n", "utf8");
      const partialHistory = readHistory(context.projectRoot, partial.sessionId, partial.threadId);
      expect(partialHistory.comments[partial.id]).toEqual({
        available: true,
        complete: false,
        revisions: [expect.objectContaining({ text: "recovered edit", kind: "updated" })],
      });

      // Missing log entirely: nothing is fabricated.
      rmSync(logPath);
      const missingHistory = readHistory(context.projectRoot, partial.sessionId, partial.threadId);
      for (const entry of Object.values(missingHistory.comments)) {
        expect(entry).toEqual({ available: false, complete: false, revisions: [] });
      }

      // Deleted comments are never resurrected from the log.
      writeFileSync(logPath, genuine, "utf8");
      const removed = await fetch(`${base}/comments/${deleted.id}`, { method: "DELETE" });
      expect(removed.ok).toBe(true);
      const afterDelete = readHistory(context.projectRoot, deleted.sessionId, deleted.threadId);
      expect(Object.keys(afterDelete.comments)).toEqual([partial.id]);
      expect(partialHistory.comments[partial.id].revisions[0].text).toBe("recovered edit");
    });
  } finally {
    context.cleanup();
  }
});

test("star toggles do not wake the default comment watcher", async () => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async base => {
      const comment = await createComment(base, "Quiet star target");
      await new Promise(resolve => setTimeout(resolve, 400));
      const proc = spawn("python3", [cli, "watch", context.projectRoot], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let settled = false;
      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", chunk => { stdout += chunk; });
      const exited = new Promise(resolve => {
        proc.once("exit", code => { settled = true; resolve(code); });
      });
      await new Promise(resolve => setTimeout(resolve, 400));

      expect(setStar(context.projectRoot, comment.id, null, true).status).toBe(0);
      expect(setStar(context.projectRoot, comment.id, null, false).status).toBe(0);
      await new Promise(resolve => setTimeout(resolve, 900));
      expect(settled).toBe(false);

      await createComment(base, "Wake the watcher");
      const code = await Promise.race([
        exited,
        new Promise(resolve => setTimeout(() => resolve("timeout"), 5000)),
      ]);
      expect(code).toBe(0);
      expect(JSON.parse(stdout).type).toBe("comment.created");
      if (!settled) proc.kill();
    });
  } finally {
    context.cleanup();
  }
});
