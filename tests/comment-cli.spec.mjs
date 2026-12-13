import { test, expect } from "@playwright/test";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureFixture, startServer, freePort, createProjectContext, FIXTURE_DIR, REPO } from "./helpers.mjs";

test.beforeAll(async () => { await ensureFixture(); });

const cli = join(REPO, "scripts", "rtt.py");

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

async function createComment(base, text) {
  const response = await fetch(base + "/comments", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ units: [1, 1], text }),
  });
  expect(response.ok).toBe(true);
  return (await response.json()).comment;
}

function runCli(args, cwd = process.cwd()) {
  return spawnSync("python3", [cli, ...args], { encoding: "utf8", cwd });
}


function watchFor(args) {
  const proc = spawn("python3", [cli, "watch", ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  proc.stdout.setEncoding("utf8");
  proc.stderr.setEncoding("utf8");
  proc.stdout.on("data", value => { stdout += value; });
  proc.stderr.on("data", value => { stderr += value; });
  const done = new Promise((resolve, reject) => {
    proc.once("error", reject);
    proc.once("exit", (code, signal) => code === 0
      ? resolve({ stdout, stderr })
      : reject(new Error(`watch exited ${code ?? signal}: ${stderr}`)));
  });
  return { proc, done };
}

test("reply reads UTF-8 markdown from a file, appends to the thread, and rejects deleted comments", async () => {
  const context = createProjectContext();
  const temporaryRoot = mkdtempSync(join(tmpdir(), "read-to-me-cli-reply-"));
  try {
    await withServer(context.projectRoot, async base => {
      const comment = await createComment(base, "Question for the agent");
      const replyFile = join(temporaryRoot, "answer.md");
      writeFileSync(replyFile, "Réponse\n\nSecond paragraph.", "utf8");
      const result = runCli(["reply", comment.id, "--file", replyFile, "--project", context.projectRoot]);
      expect(result.status).toBe(0);
      const state = await (await fetch(base + "/project.json")).json();
      const savedReplies = state.comments.find(item => item.id === comment.id).replies;
      expect(savedReplies).toEqual([
        expect.objectContaining({ text: "Réponse\n\nSecond paragraph." }),
      ]);
      expect(savedReplies[0]).not.toHaveProperty("provider");
      expect(savedReplies[0]).not.toHaveProperty("model");
      const blankFile = join(temporaryRoot, "blank.md");
      writeFileSync(blankFile, " \n\t\n", "utf8");
      const blankReply = runCli(["reply", comment.id, "--file", blankFile, "--project", context.projectRoot]);
      expect(blankReply.status).not.toBe(0);
      const afterBlank = await (await fetch(base + "/project.json")).json();
      expect(afterBlank.comments.find(item => item.id === comment.id).replies).toHaveLength(1);


      const deleted = await fetch(base + `/comments/${comment.id}`, { method: "DELETE" });
      expect(deleted.ok).toBe(true);
      const missing = runCli(["reply", comment.id, "--file", replyFile, "--project", context.projectRoot]);
      expect(missing.status).not.toBe(0);
    });
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
    context.cleanup();
  }
});

test("reply identity fields persist independently through project state, reply events, and restart", async () => {
  const context = createProjectContext();
  const temporaryRoot = mkdtempSync(join(tmpdir(), "read-to-me-cli-reply-identity-"));
  let restarted;
  try {
    await withServer(context.projectRoot, async (base, server) => {
      const replyFile = join(temporaryRoot, "answer.md");
      writeFileSync(replyFile, "An attributed answer.", "utf8");
      const cases = [
        { text: "provider only", flags: ["--provider", "openai-codex"] },
        { text: "model only", flags: ["--model", "gpt-6.1-sol"] },
        { text: "both", flags: ["--provider", "openai-codex", "--model", "gpt-6.1-sol"] },
      ];
      const comments = [];
      for (const item of cases) {
        const comment = await createComment(base, item.text);
        comments.push(comment);
        const result = runCli([
          "reply", comment.id, "--file", replyFile, "--project", context.projectRoot, ...item.flags,
        ]);
        expect(result.status).toBe(0);
      }

      const state = await (await fetch(base + "/project.json")).json();
      const replies = comments.map(comment =>
        state.comments.find(item => item.id === comment.id).replies[0]);
      expect(replies[0]).toMatchObject({ provider: "openai-codex" });
      expect(replies[0]).not.toHaveProperty("model");
      expect(replies[1]).toMatchObject({ model: "gpt-6.1-sol" });
      expect(replies[1]).not.toHaveProperty("provider");
      expect(replies[2]).toMatchObject({ provider: "openai-codex", model: "gpt-6.1-sol" });

      const events = (await import("node:fs")).readFileSync(join(server.sessionDir, "events.jsonl"), "utf8")
        .trim().split("\n").map(line => JSON.parse(line));
      const replyEvents = events.filter(event => event.type === "comment.replied");
      expect(replyEvents).toHaveLength(3);
      expect(replyEvents.map(event => event.comment.replies[0])).toEqual(replies);

      const stopped = new Promise(resolve => server.once("exit", resolve));
      server.kill();
      await stopped;
      const restartPort = freePort();
      restarted = await startServer(restartPort, {}, {
        projectRoot: context.projectRoot,
        sessionDir: server.sessionDir,
      });
      const afterRestart = await (await fetch(`http://127.0.0.1:${restartPort}/project.json`)).json();
      expect(comments.map(comment =>
        afterRestart.comments.find(item => item.id === comment.id).replies[0])).toEqual(replies);
    });
  } finally {
    restarted?.kill();
    restarted?.cleanup?.();
    rmSync(temporaryRoot, { recursive: true, force: true });
    context.cleanup();
  }
});

test("watch catches up from a cursor, scopes to its session, and ignores replies", async () => {
  const context = createProjectContext();
  const temporaryRoot = mkdtempSync(join(tmpdir(), "read-to-me-cli-watch-"));
  try {
    await withServer(context.projectRoot, async (base, server) => {
      const comment = await createComment(base, "Catch-up comment");
      const eventLines = (await import("node:fs")).readFileSync(join(server.sessionDir, "events.jsonl"), "utf8")
        .trim().split("\n").map(line => JSON.parse(line));
      const cursor = eventLines.find(event => event.type === "session.created").id;
      const replyFile = join(temporaryRoot, "reply.md");
      writeFileSync(replyFile, "Reply must not wake the comment watcher", "utf8");
      const reply = runCli(["reply", comment.id, "--file", replyFile, "--project", context.projectRoot]);
      expect(reply.status).toBe(0);

      const otherSessionDir = join(context.projectRoot, ".read-to-me", "sessions", "watch-other-session");
      cpSync(FIXTURE_DIR, otherSessionDir, { recursive: true });
      rmSync(join(otherSessionDir, "events.jsonl"), { force: true });
      rmSync(join(otherSessionDir, ".events.lock"), { force: true });
      const otherPort = freePort();
      const otherServer = await startServer(otherPort, {}, { projectRoot: context.projectRoot, sessionDir: otherSessionDir });
      try {
        const unrelated = await createComment(`http://127.0.0.1:${otherPort}`, "Unrelated session comment");
        expect(unrelated.sessionId).not.toBe(comment.sessionId);
        const watcher = watchFor([context.projectRoot, "--session", comment.sessionId, "--after", cursor]);
        const output = await watcher.done;
        const emitted = JSON.parse(output.stdout);
        expect(emitted).toMatchObject({ type: "comment.created", sessionId: comment.sessionId, commentId: comment.id });
        expect(emitted.id).not.toBe(cursor);
        const invalidCursor = runCli(["watch", context.projectRoot, "--session", comment.sessionId, "--after", "unknown-event-id"]);
        expect(invalidCursor.status).not.toBe(0);
        expect(invalidCursor.stderr).toMatch(/event|cursor|unknown|not found/i);
        const currentWatcher = watchFor([context.projectRoot, "--session", comment.sessionId, "--after", emitted.id]);
        const next = await createComment(base, "Next comment after the cursor");
        const currentOutput = await currentWatcher.done;
        expect(JSON.parse(currentOutput.stdout)).toMatchObject({ type: "comment.created", commentId: next.id, sessionId: comment.sessionId });
      } finally {
        otherServer.kill();
        otherServer.cleanup?.();
      }
    });
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
    context.cleanup();
  }
});

test("reply without --project discovers the git root from a root and a worktree .git file", async () => {
  const temporaryRoot = mkdtempSync(join(tmpdir(), "read-to-me-cli-git-root-"));
  const fs = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const mainRoot = join(temporaryRoot, "main");
  const worktreeRoot = join(temporaryRoot, "linked-worktree");
  try {
    fs.mkdirSync(mainRoot, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: mainRoot });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: mainRoot });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: mainRoot });
    writeFileSync(join(mainRoot, "tracked.txt"), "fixture\n", "utf8");
    execFileSync("git", ["add", "tracked.txt"], { cwd: mainRoot });
    execFileSync("git", ["commit", "-qm", "fixture"], { cwd: mainRoot });
    execFileSync("git", ["worktree", "add", "-qb", "reply-test", worktreeRoot], { cwd: mainRoot });
    expect(fs.readFileSync(join(worktreeRoot, ".git"), "utf8")).toMatch(/^gitdir:/);

    for (const projectRoot of [mainRoot, worktreeRoot]) {
      await withServer(projectRoot, async base => {
        const comment = await createComment(base, `Comment in ${projectRoot}`);
        const replyFile = join(temporaryRoot, "reply.md");
        writeFileSync(replyFile, `Reply for ${projectRoot}`, "utf8");
        const result = runCli(["reply", comment.id, "--file", replyFile], projectRoot);
        expect(result.status).toBe(0);
        const state = await (await fetch(base + "/project.json")).json();
        expect(state.comments.find(item => item.id === comment.id).replies)
          .toEqual([expect.objectContaining({ text: `Reply for ${projectRoot}` })]);
      });
    }
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test("watch delivers a newly appended matching event even when its timestamp sorts before the cursor", async () => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async (base, server) => {
      const comment = await createComment(base, "Cursor comment");
      const log = join(server.sessionDir, "events.jsonl");
      const fs = await import("node:fs");
      const persisted = fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
      const cursorEvent = persisted.find(event => event.type === "comment.created");
      const watcher = watchFor([
        context.projectRoot, "--session", comment.sessionId, "--after", cursorEvent.id,
      ]);
      await new Promise(resolve => setTimeout(resolve, 300));

      const inserted = {
        ...cursorEvent,
        id: "inserted-before-cursor",
        type: "comment.updated",
        createdAt: "2000-01-01T00:00:00Z",
      };
      fs.appendFileSync(log, `${JSON.stringify(inserted)}\n`, "utf8");
      const { stdout } = await watcher.done;
      expect(stdout.trim().split("\n")).toHaveLength(1);
      expect(JSON.parse(stdout)).toMatchObject({
        id: inserted.id,
        type: "comment.updated",
        sessionId: comment.sessionId,
        commentId: comment.id,
      });
    });
  } finally {
    context.cleanup();
  }
});

async function readEvents(server) {
  const fs = await import("node:fs");
  return fs.readFileSync(join(server.sessionDir, "events.jsonl"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
}

function revisionEvents(events, commentId) {
  return events.filter(event =>
    (event.type === "comment.created" || event.type === "comment.updated") &&
    event.commentId === commentId);
}

async function editComment(base, comment, text) {
  const response = await fetch(`${base}/comments/${comment.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  expect(response.ok).toBe(true);
  return (await response.json()).comment;
}

test("received acknowledges the current revision idempotently without mutating comment data", async () => {
  const context = createProjectContext();
  const temporaryRoot = mkdtempSync(join(tmpdir(), "read-to-me-cli-received-"));
  try {
    await withServer(context.projectRoot, async (base, server) => {
      const comment = await createComment(base, "Receipt question");
      const created = revisionEvents(await readEvents(server), comment.id)
        .find(event => event.type === "comment.created");

      const first = runCli([
        "received", comment.id, "--event", created.id, "--project", context.projectRoot,
      ]);
      expect(first.status).toBe(0);
      const firstReceipt = JSON.parse(first.stdout).receipt;
      expect(firstReceipt).toMatchObject({
        eventId: created.id,
        commentUpdatedAt: comment.updatedAt,
      });
      expect(typeof firstReceipt.at).toBe("string");

      const state = await (await fetch(base + "/project.json")).json();
      const saved = state.comments.find(item => item.id === comment.id);
      expect(saved.agentReceived).toEqual(firstReceipt);
      expect(saved.text).toBe(comment.text);
      expect(saved.updatedAt).toBe(comment.updatedAt);
      expect(saved.replies).toEqual([]);

      const second = runCli([
        "received", comment.id, "--event", created.id, "--project", context.projectRoot,
      ]);
      expect(second.status).toBe(0);
      expect(JSON.parse(second.stdout).receipt).toEqual(firstReceipt);
      const events = await readEvents(server);
      expect(events.filter(event => event.type === "comment.received")).toHaveLength(1);
      expect(revisionEvents(events, comment.id)).toHaveLength(1);
    });
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
    context.cleanup();
  }
});

test("received rejects stale, unknown, mismatched, and deleted targets without mutation", async () => {
  const context = createProjectContext();
  const temporaryRoot = mkdtempSync(join(tmpdir(), "read-to-me-cli-received-stale-"));
  try {
    await withServer(context.projectRoot, async (base, server) => {
      const comment = await createComment(base, "First wording");
      const other = await createComment(base, "Other comment");
      const created = revisionEvents(await readEvents(server), comment.id)
        .find(event => event.type === "comment.created");

      const edited = await editComment(base, comment, "Edited wording");
      expect(edited.updatedAt).not.toBe(comment.updatedAt);
      const stale = runCli([
        "received", comment.id, "--event", created.id, "--project", context.projectRoot,
      ]);
      expect(stale.status).not.toBe(0);
      expect(stale.stderr).toMatch(/stale|latest/i);

      // Roundtrip the wording back: the original text matches again, but the
      // created event is still not the latest revision event in append order.
      const roundtrip = await editComment(base, comment, "First wording");
      expect(roundtrip.text).toBe(comment.text);
      const notLatest = runCli([
        "received", comment.id, "--event", created.id, "--project", context.projectRoot,
      ]);
      expect(notLatest.status).not.toBe(0);
      expect(notLatest.stderr).toMatch(/latest/i);
      const updated = revisionEvents(await readEvents(server), comment.id)
        .filter(event => event.type === "comment.updated")
        .at(-1);
      expect(runCli([
        "received", comment.id, "--event", updated.id, "--project", context.projectRoot,
      ]).status).toBe(0);
      const receivedState = await (await fetch(base + "/project.json")).json();
      expect(receivedState.comments.find(item => item.id === comment.id).agentReceived)
        .toMatchObject({ eventId: updated.id });

      const unknown = runCli([
        "received", comment.id, "--event", "no-such-event", "--project", context.projectRoot,
      ]);
      expect(unknown.status).not.toBe(0);

      const otherCreated = revisionEvents(await readEvents(server), other.id)
        .find(event => event.type === "comment.created");
      const mismatched = runCli([
        "received", comment.id, "--event", otherCreated.id, "--project", context.projectRoot,
      ]);
      expect(mismatched.status).not.toBe(0);
      expect(mismatched.stderr).toMatch(/belong|comment/i);

      const state = await (await fetch(base + "/project.json")).json();
      expect(state.comments.find(item => item.id === comment.id).agentReceived)
        .toMatchObject({ eventId: updated.id });
      expect((await readEvents(server)).filter(event => event.type === "comment.received"))
        .toHaveLength(1);

      const deleted = await fetch(`${base}/comments/${comment.id}`, { method: "DELETE" });
      expect(deleted.ok).toBe(true);
      const afterDelete = runCli([
        "received", comment.id, "--event", created.id, "--project", context.projectRoot,
      ]);
      expect(afterDelete.status).not.toBe(0);
    });
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
    context.cleanup();
  }
});

test("reply --observed-event records provenance and clears the matching receipt in one commit", async () => {
  const context = createProjectContext();
  const temporaryRoot = mkdtempSync(join(tmpdir(), "read-to-me-cli-observed-"));
  try {
    await withServer(context.projectRoot, async (base, server) => {
      const comment = await createComment(base, "Observed question");
      const created = revisionEvents(await readEvents(server), comment.id)
        .find(event => event.type === "comment.created");
      const receipt = runCli([
        "received", comment.id, "--event", created.id, "--project", context.projectRoot,
      ]);
      expect(receipt.status).toBe(0);

      const answer = join(temporaryRoot, "observed.md");
      writeFileSync(answer, "Answer with provenance.", "utf8");
      const replied = runCli([
        "reply", comment.id, "--file", answer, "--project", context.projectRoot,
        "--observed-event", created.id, "--provider", "openai-codex", "--model", "gpt-6.1-sol",
      ]);
      expect(replied.status).toBe(0);
      const payload = JSON.parse(replied.stdout);
      expect(payload.comment.replies[0]).toMatchObject({
        text: "Answer with provenance.",
        provider: "openai-codex",
        model: "gpt-6.1-sol",
        observedEventId: created.id,
      });
      expect(payload.comment).not.toHaveProperty("agentReceived");
      expect(payload.event).toMatchObject({ type: "comment.replied" });

      const state = await (await fetch(base + "/project.json")).json();
      const saved = state.comments.find(item => item.id === comment.id);
      expect(saved).not.toHaveProperty("agentReceived");
      expect(saved.updatedAt).toBe(comment.updatedAt);
      expect(saved.text).toBe(comment.text);

      const events = await readEvents(server);
      const kinds = events.map(event => event.type);
      expect(kinds.filter(kind => kind === "comment.received")).toHaveLength(1);
      expect(kinds[kinds.length - 1]).toBe("comment.replied");
      expect(kinds).not.toContain("comment.updated");

      const invalid = runCli([
        "reply", comment.id, "--file", answer, "--project", context.projectRoot,
        "--observed-event", "no-such-event",
      ]);
      expect(invalid.status).not.toBe(0);

      // Acknowledging an event a reply already explicitly completed restarts
      // nothing: no agentReceived returns and no second comment.received fires.
      const acknowledged = runCli([
        "received", comment.id, "--event", created.id, "--project", context.projectRoot,
      ]);
      expect(acknowledged.status).toBe(0);
      const finalState = await (await fetch(base + "/project.json")).json();
      expect(finalState.comments.find(item => item.id === comment.id))
        .not.toHaveProperty("agentReceived");
      expect((await readEvents(server)).filter(event => event.type === "comment.received"))
        .toHaveLength(1);
    });
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
    context.cleanup();
  }
});

test("old, unqualified, and already-completed receipts keep newer processing visible", async () => {
  const context = createProjectContext();
  const temporaryRoot = mkdtempSync(join(tmpdir(), "read-to-me-cli-receipt-order-"));
  try {
    await withServer(context.projectRoot, async (base, server) => {
      const comment = await createComment(base, "Ordering question");
      const created = revisionEvents(await readEvents(server), comment.id)
        .find(event => event.type === "comment.created");
      const answer = join(temporaryRoot, "order.md");
      writeFileSync(answer, "Ordering answer.", "utf8");

      expect(runCli([
        "received", comment.id, "--event", created.id, "--project", context.projectRoot,
      ]).status).toBe(0);
      const edited = await editComment(base, comment, "Edited ordering question");
      const updated = revisionEvents(await readEvents(server), comment.id)
        .find(event => event.type === "comment.updated");
      expect(updated).toBeDefined();

      // Explicit receipt for the NEW revision; the receipt flag is back.
      expect(runCli([
        "received", comment.id, "--event", updated.id, "--project", context.projectRoot,
      ]).status).toBe(0);
      let state = await (await fetch(base + "/project.json")).json();
      let saved = state.comments.find(item => item.id === comment.id);
      expect(saved.agentReceived).toMatchObject({ eventId: updated.id });
      expect(saved.updatedAt).toBe(edited.updatedAt);

      // An honest late answer to the OLD revision must not clear the newer receipt.
      const old = runCli([
        "reply", comment.id, "--file", answer, "--project", context.projectRoot,
        "--observed-event", created.id,
      ]);
      expect(old.status).toBe(0);
      state = await (await fetch(base + "/project.json")).json();
      saved = state.comments.find(item => item.id === comment.id);
      expect(saved.replies[0]).toMatchObject({ observedEventId: created.id });
      expect(saved.agentReceived).toMatchObject({ eventId: updated.id });

      // An unqualified manual reply never guesses provenance either.
      const unqualified = runCli([
        "reply", comment.id, "--file", answer, "--project", context.projectRoot,
      ]);
      expect(unqualified.status).toBe(0);
      state = await (await fetch(base + "/project.json")).json();
      saved = state.comments.find(item => item.id === comment.id);
      expect(saved.replies[1]).not.toHaveProperty("observedEventId");
      expect(saved.agentReceived).toMatchObject({ eventId: updated.id });

      // Acknowledging the current event again is idempotent and restarts nothing.
      expect(runCli([
        "received", comment.id, "--event", updated.id, "--project", context.projectRoot,
      ]).status).toBe(0);
      // An older completed event is still rejected outright.
      expect(runCli([
        "received", comment.id, "--event", created.id, "--project", context.projectRoot,
      ]).status).not.toBe(0);
      state = await (await fetch(base + "/project.json")).json();
      saved = state.comments.find(item => item.id === comment.id);
      expect(saved.agentReceived).toMatchObject({ eventId: updated.id });
      // Exactly one receipt event for the new revision: the duplicate
      // received above emitted nothing.
      expect((await readEvents(server)).filter(event =>
        event.type === "comment.received" && event.eventId === updated.id))
        .toHaveLength(1);

      // The matching explicit reply clears the newer receipt in the same commit.
      const matching = runCli([
        "reply", comment.id, "--file", answer, "--project", context.projectRoot,
        "--observed-event", updated.id,
      ]);
      expect(matching.status).toBe(0);
      expect(JSON.parse(matching.stdout).comment).not.toHaveProperty("agentReceived");
      state = await (await fetch(base + "/project.json")).json();
      expect(state.comments.find(item => item.id === comment.id))
        .not.toHaveProperty("agentReceived");
    });
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
    context.cleanup();
  }
});

test("comment.received never wakes the default watcher or enters revision history", async () => {
  const context = createProjectContext();
  const temporaryRoot = mkdtempSync(join(tmpdir(), "read-to-me-cli-received-quiet-"));
  try {
    await withServer(context.projectRoot, async (base, server) => {
      const comment = await createComment(base, "Quiet receipt question");
      const events = await readEvents(server);
      const cursor = events[events.length - 1].id;

      const watcher = watchFor([context.projectRoot, "--session", comment.sessionId, "--after", cursor]);
      await new Promise(resolve => setTimeout(resolve, 300));
      const created = revisionEvents(await readEvents(server), comment.id)
        .find(event => event.type === "comment.created");
      const receipt = runCli([
        "received", comment.id, "--event", created.id, "--project", context.projectRoot,
      ]);
      expect(receipt.status).toBe(0);

      const outcome = await Promise.race([
        watcher.done.then(() => "emitted"),
        new Promise(resolve => setTimeout(() => resolve("silent"), 1500)),
      ]);
      expect(outcome).toBe("silent");
      watcher.proc.kill();
      await watcher.done.catch(() => {});

      const history = await (await fetch(
        `${base}/comment-history?thread=${encodeURIComponent(comment.threadId)}`)).json();
      const entry = history.comments[comment.id];
      expect(entry.available).toBe(true);
      expect(entry.complete).toBe(true);
      expect(entry.revisions.map(revision => revision.kind)).toEqual(["created"]);
      expect(entry.revisions[0].id).toBe(created.id);
    });
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
    context.cleanup();
  }
});
