// Thread-server boundary tests: message stars, comment history, reply audio
// lifecycle/retention, and runtime LAN sharing control. Uses the shared
// fixture session and real CLI reply helpers — no mock echoes.
import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureFixture, startServer, freePort, createProjectContext, REPO, FIXTURE_DIR } from "./helpers.mjs";

test.beforeAll(async () => { await ensureFixture(); });

async function withServer(projectRoot, fn, settings = {}, options = {}) {
  const port = freePort();
  const server = await startServer(port, settings, { projectRoot, ...options });
  try {
    await fn(`http://127.0.0.1:${port}`, server);
  } finally {
    server.kill();
    server.cleanup?.();
  }
}

async function request(base, path, body, method = "POST", headers = {}) {
  return fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function createComment(base, units = [1, 2], text = "Remember this passage") {
  const response = await request(base, "/comments", { units, text });
  expect(response.ok).toBe(true);
  return (await response.json()).comment;
}

function addReply(projectRoot, commentId, text) {
  const dir = mkdtempSync(join(tmpdir(), "read-to-me-reply-"));
  const file = join(dir, "reply.md");
  writeFileSync(file, text, "utf8");
  try {
    const result = spawnSync("python3", [
      join(REPO, "scripts", "rtt.py"), "reply", commentId,
      "--file", file, "--project", projectRoot,
    ], { encoding: "utf8" });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload.comment.replies.length).toBeGreaterThan(0);
    return payload.comment.replies[payload.comment.replies.length - 1];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function pollReplyAudio(base, statusURL, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    const response = await fetch(base + statusURL);
    expect(response.status).toBe(200);
    last = await response.json();
    expect(last.state).not.toBe("error");
    if (last.state === "ready") return last;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error(`reply audio did not become ready: ${JSON.stringify(last)}`);
}

test("settings expose reply audio keys with approved defaults", async () => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async base => {
      const settings = await (await fetch(base + "/settings")).json();
      expect(settings.reply_audio_auto_read).toBe(false);
      expect(settings.reply_audio_save).toBe(true);

      const saved = await (await request(base, "/settings",
        { reply_audio_auto_read: true, reply_audio_save: false })).json();
      expect(saved.reply_audio_auto_read).toBe(true);
      expect(saved.reply_audio_save).toBe(false);

      const rejected = await request(base, "/settings", { reply_audio_auto_read: "yes" });
      expect(rejected.status).toBe(200); // settings endpoint reports errors in-band
      expect((await rejected.json()).error).toMatch(/true or false/);
    });
  } finally {
    context.cleanup();
  }
});

test("message-star stars comments and replies with authoritative snapshots", async () => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async (base, server) => {
      const comment = await createComment(base);
      const starred = await request(base, "/message-star",
        { commentId: comment.id, replyId: null, starred: true });
      expect(starred.status).toBe(200);
      expect((await starred.json()).comment).toMatchObject({
        id: comment.id, text: comment.text, starred: true,
      });

      const reply = addReply(context.projectRoot, comment.id,
        "The lighthouse answers twice.");
      const replyStarred = await request(base, "/message-star",
        { commentId: comment.id, replyId: reply.id, starred: true });
      const replySnapshot = (await replyStarred.json()).comment;
      const starredReply = replySnapshot.replies.find(item => (item.id ?? item.createdAt) === (reply.id ?? reply.createdAt));
      expect(starredReply.starred).toBe(true);
      expect(starredReply.text).toBe(reply.text);
      // starring must not touch edit timestamps or reply text
      expect(replySnapshot.updatedAt).toBe(comment.updatedAt);

      // idempotent: repeat toggle emits no extra event
      const logPath = join(server.sessionDir, "events.jsonl");
      const countEvents = kind => readFileSync(logPath, "utf8")
        .split("\n").filter(line => line.includes(`"type":"${kind}"`)).length;
      const before = countEvents("message.starred");
      await request(base, "/message-star",
        { commentId: comment.id, replyId: reply.id, starred: true });
      expect(countEvents("message.starred")).toBe(before);

      const unstarred = await request(base, "/message-star",
        { commentId: comment.id, replyId: reply.id, starred: false });
      const clearedReply = (await unstarred.json()).comment.replies
        .find(item => (item.id ?? item.createdAt) === (reply.id ?? reply.createdAt));
      expect(clearedReply.starred ?? false).toBe(false);
      expect(countEvents("message.unstarred")).toBe(1); // exactly one unstar event

      // session-scoped route shape
      const scoped = await request(base, "/session/fixture-session/message-star",
        { commentId: comment.id, replyId: null, starred: true });
      expect(scoped.status).toBe(200);

      // unknown targets 404, invalid arguments 400
      expect((await request(base, "/message-star",
        { commentId: "missing", replyId: null, starred: true })).status).toBe(404);
      expect((await request(base, "/message-star",
        { commentId: comment.id, replyId: "missing", starred: true })).status).toBe(404);
      expect((await request(base, "/message-star",
        { commentId: comment.id, replyId: null, starred: "yes" })).status).toBe(400);

      // durable across restart
      server.kill();
      await new Promise(resolve => setTimeout(resolve, 300));
      const restartPort = freePort();
      const restarted = await startServer(restartPort, {}, {
        projectRoot: context.projectRoot, sessionDir: server.sessionDir,
      });
      try {
        const state = await (await fetch(
          `http://127.0.0.1:${restartPort}/project.json`)).json();
        const persisted = state.comments.find(item => item.id === comment.id);
        expect(persisted.starred).toBe(true);
        expect(persisted.replies[0].starred ?? false).toBe(false);
      } finally {
        restarted.kill();
        restarted.cleanup?.();
      }
    });
  } finally {
    context.cleanup();
  }
});

test("comment-history returns genuine recorded revisions only", async () => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async base => {
      const comment = await createComment(base, [1, 1], "Original note");
      const edited = await request(base, `/comments/${comment.id}`,
        { text: "Edited note" }, "PATCH");
      expect(edited.ok).toBe(true);
      // identical successive text must not create a revision entry
      await request(base, `/comments/${comment.id}`, { text: "Edited note" }, "PATCH");
      await request(base, `/comments/${comment.id}`, { text: "Edited note twice" }, "PATCH");

      const history = await (await fetch(
        `${base}/comment-history?thread=${encodeURIComponent(comment.threadId)}`)).json();
      const entry = history.comments[comment.id];
      expect(entry.available).toBe(true);
      expect(entry.complete).toBe(true);
      expect(entry.revisions.map(revision => revision.text))
        .toEqual(["Original note", "Edited note", "Edited note twice"]);
      expect(entry.revisions.map(revision => revision.kind))
        .toEqual(["created", "updated", "updated"]);
      expect(entry.revisions[0].id).toBeTruthy();
      expect(entry.revisions[0].createdAt).toBeTruthy();

      // deleted comments are never resurrected in history
      await request(base, `/comments/${comment.id}`, undefined, "DELETE");
      const afterDelete = await (await fetch(
        `${base}/comment-history?thread=${encodeURIComponent(comment.threadId)}`)).json();
      expect(afterDelete.comments[comment.id]).toBeUndefined();

      // unknown threads get no fabricated revisions
      const unknown = await (await fetch(
        `${base}/comment-history?thread=fixture-session:9:9`)).json();
      expect(unknown.comments["fixture-session:9:9"] ?? Object.keys(unknown.comments))
        .toEqual([]);

      // session-scoped route shape
      const scoped = await fetch(
        `${base}/session/fixture-session/comment-history?thread=` +
        encodeURIComponent(comment.threadId));
      expect(scoped.status).toBe(200);
      expect((await scoped.json()).comments).toEqual({});

      expect((await fetch(`${base}/comment-history`)).status).toBe(400);
    });
  } finally {
    context.cleanup();
  }
});

test("reply audio rejects unknown targets and unspeakable replies honestly", async () => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async base => {
      expect((await request(base, "/reply-audio",
        { commentId: "missing", replyId: "missing" })).status).toBe(404);

      const comment = await createComment(base, [1, 1], "Anchor for reply");
      const reply = addReply(context.projectRoot, comment.id,
        "```python\nprint('not speakable')\n```");
      const unspeakable = await request(base, "/reply-audio",
        { commentId: comment.id, replyId: reply.id });
      expect(unspeakable.status).toBe(400);
      expect((await unspeakable.json()).error).toMatch(/speakable/);

      expect((await fetch(`${base}/reply-audio/unknownkey`)).status).toBe(404);
      expect((await fetch(`${base}/session/fixture-session/reply-audio/unknownkey`)).status)
        .toBe(404);

      const usage = await (await fetch(`${base}/reply-audio-usage`)).json();
      expect(usage).toMatchObject({
        bytes: expect.any(Number), files: expect.any(Number),
        temporaryBytes: expect.any(Number), temporaryFiles: expect.any(Number),
      });
    });
  } finally {
    context.cleanup();
  }
});

test("reply audio synthesizes, retains across restart, and clears without touching document audio",
  { timeout: 180000 }, async () => {
    const context = createProjectContext();
    try {
      await withServer(context.projectRoot, async (base, server) => {
        const comment = await createComment(base, [1, 1], "Anchor for audio");
        addReply(context.projectRoot, comment.id, "The lighthouse blinks twice at dusk.");

        const project = await (await fetch(base + "/project.json")).json();
        const reply = project.comments
          .find(item => item.id === comment.id).replies[0];
        const replyId = reply.id ?? `${reply.createdAt}:${reply.text}`;

        const prepared = await request(base, "/reply-audio",
          { commentId: comment.id, replyId });
        expect(prepared.status).toBe(202);
        const job = await prepared.json();
        expect(job.state).toBe("pending");
        expect(job.retained).toBe(false);
        expect(job.statusURL).toMatch(new RegExp(
          `^/session/fixture-session/reply-audio/${encodeURIComponent(job.key)}$`));
        expect(job.mediaURL).toBe(`${job.statusURL}.wav`);

        const ready = await pollReplyAudio(base, job.statusURL);
        expect(ready.retained).toBe(false);
        expect(ready.statusURL).toBe(job.statusURL);
        expect(ready.mediaURL).toBe(job.mediaURL);

        // real WAV media, full and range requests
        const media = await fetch(base + job.mediaURL);
        expect(media.status).toBe(200);
        expect(media.headers.get("content-type")).toBe("audio/wav");
        const full = Buffer.from(await media.arrayBuffer());
        expect(full.length).toBeGreaterThan(44);
        expect(full.toString("ascii", 0, 4)).toBe("RIFF");
        const ranged = await fetch(base + job.mediaURL,
          { headers: { range: "bytes=0-99" } });
        expect(ranged.status).toBe(206);
        expect(ranged.headers.get("content-range"))
          .toBe(`bytes 0-99/${full.length}`);
        expect((await ranged.arrayBuffer()).byteLength).toBe(100);

        // actual usage reflects the real artifact, not fabricated numbers
        const usage = await (await fetch(base + "/reply-audio-usage")).json();
        expect(usage.bytes).toBeGreaterThan(0);
        expect(usage.files).toBeGreaterThan(0);

        // successful playback acknowledgement retains (reply_audio_save default)
        const played = await request(base, `${job.statusURL}/played`);
        expect(played.status).toBe(200);
        expect((await played.json()).retained).toBe(true);

        // durable across server restart
        server.kill();
        await new Promise(resolve => setTimeout(resolve, 300));
        const restartPort = freePort();
        const restarted = await startServer(restartPort, {}, {
          projectRoot: context.projectRoot, sessionDir: server.sessionDir,
        });
        try {
          const restartBase = `http://127.0.0.1:${restartPort}`;
          const retained = await (await fetch(restartBase + job.statusURL)).json();
          expect(retained.state).toBe("ready");
          expect(retained.retained).toBe(true);
          expect((await fetch(restartBase + job.mediaURL)).status).toBe(200);
          const retainedUsage = await (await fetch(
            restartBase + "/reply-audio-usage")).json();
          expect(retainedUsage.bytes).toBeGreaterThan(0);

          // DELETE releases temporary artifacts only: retained survives
          const released = await request(restartBase, job.statusURL, undefined, "DELETE");
          expect(released.ok).toBe(true);
          const afterRelease = await (await fetch(restartBase + job.statusURL)).json();
          expect(afterRelease.state).toBe("ready");
          expect(afterRelease.retained).toBe(true);

          // deleted target: status and media are gone, not stale
          await request(restartBase, `/comments/${comment.id}`, undefined, "DELETE");
          expect((await fetch(restartBase + job.statusURL)).status).toBe(404);
          expect((await fetch(restartBase + job.mediaURL)).status).toBe(404);

          // explicit clear wipes saved reply audio but never document audio
          const cleared = await request(restartBase, "/reply-audio", undefined, "DELETE");
          expect(cleared.ok).toBe(true);
          expect(await cleared.json()).toMatchObject({ bytes: 0, files: 0 });
          // document audio lives per-voice under voices/<active_voice>/
          const metadata = JSON.parse(readFileSync(
            join(server.sessionDir, "session.json"), "utf8"));
          const activeVoice = metadata.active_voice || metadata.voice;
          expect(existsSync(join(server.sessionDir, "voices", activeVoice,
            "full.wav"))).toBe(true);
        } finally {
          restarted.kill();
          restarted.cleanup?.();
        }
      });
    } finally {
      context.cleanup();
    }
  });

test("reply audio played acknowledgement does not retain when saving is disabled",
  { timeout: 120000 }, async () => {
    const context = createProjectContext();
    try {
      await withServer(context.projectRoot, async base => {
        const comment = await createComment(base, [1, 1], "Anchor for unsaved audio");
        addReply(context.projectRoot, comment.id, "The tide turns once more.");
        const project = await (await fetch(base + "/project.json")).json();
        const reply = project.comments
          .find(item => item.id === comment.id).replies[0];
        const replyId = reply.id ?? `${reply.createdAt}:${reply.text}`;

        await request(base, "/settings", { reply_audio_save: false });
        const prepared = await request(base, "/reply-audio",
          { commentId: comment.id, replyId });
        const job = await prepared.json();
        await pollReplyAudio(base, job.statusURL);
        const played = await (await request(base, `${job.statusURL}/played`)).json();
        expect(played.retained).toBe(false);

        // turning saving back on does not retroactively retain; files stay replayable
        await request(base, "/settings", { reply_audio_save: true });
        expect((await (await request(base, `${job.statusURL}/played`)).json()).retained)
          .toBe(true);
      }, { reply_audio_save: false });
    } finally {
      context.cleanup();
    }
  });

test("network sharing starts off, is loopback-only controllable, and closes on disable", async () => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async base => {
      const initial = await (await fetch(base + "/network-sharing")).json();
      expect(initial).toMatchObject({
        enabled: false, url: null, host: null, port: null, canManage: true,
      });
      expect(Array.isArray(initial.addresses)).toBe(true);

      // control rejections: missing origin and foreign origin
      expect((await request(base, "/network-sharing", { enabled: true })).status)
        .toBe(403);
      expect((await request(base, "/network-sharing", { enabled: true }, "POST",
        { origin: "http://evil.example" })).status).toBe(403);

      // absent-origin behavior on normal APIs is preserved
      const settings = await request(base, "/settings", { reply_audio_auto_read: true });
      expect(settings.ok).toBe(true);

      const enabled = await request(base, "/network-sharing", { enabled: true },
        "POST", { origin: base });
      if (!enabled.ok) {
        // enabling failure remains off with a useful error
        expect(enabled.status).toBeGreaterThanOrEqual(500);
        expect((await enabled.json()).error).toBeTruthy();
        expect((await (await fetch(base + "/network-sharing")).json()).enabled)
          .toBe(false);
        return;
      }
      const status = await enabled.json();
      expect(status.enabled).toBe(true);
      expect(status.port).not.toBe(Number(base.split(":")[2]));
      expect(status.host).not.toBe("127.0.0.1");
      expect(status.url).toBe(`http://${status.host}:${status.port}/`);
      expect(status.canManage).toBe(true);

      // LAN clients can use the shared player but never manage exposure
      const lanProject = await fetch(status.url + "project.json");
      expect(lanProject.ok).toBe(true);
      const lanView = await (await fetch(status.url + "network-sharing")).json();
      expect(lanView.enabled).toBe(true);
      expect(lanView.canManage).toBe(false);
      expect((await request(status.url, "/network-sharing", { enabled: false },
        "POST", { origin: status.url.slice(0, -1) })).status).toBe(403);

      // LAN clients can run normal player mutations under the exact authority
      const lanComment = await fetch(status.url + "comments", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: status.url.slice(0, -1),
        },
        body: JSON.stringify({ units: [1, 1], text: "LAN client note" }),
      });
      expect(lanComment.status).toBe(201);
      expect((await lanComment.json()).comment.text).toBe("LAN client note");

      // cross-origin mutation from the LAN peer is still rejected
      expect((await fetch(status.url + "comments", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://evil.example",
        },
        body: JSON.stringify({ units: [1, 1], text: "forged" }),
      })).status).toBe(403);

      // disabling actually closes the listener
      const disabled = await request(base, "/network-sharing", { enabled: false },
        "POST", { origin: base });
      expect(disabled.ok).toBe(true);
      expect((await disabled.json()).enabled).toBe(false);
      await expect(fetch(status.url + "project.json")).rejects.toThrow();
      const after = await (await fetch(base + "/network-sharing")).json();
      expect(after).toMatchObject({ enabled: false, url: null, port: null });
    });
  } finally {
    context.cleanup();
  }
});

test("owned thread resources enforce routed session isolation", async () => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async (base, server) => {
      // Register a second, real session in the same project.
      const foreignDir = join(context.projectRoot, ".read-to-me", "sessions",
        "foreign-session");
      cpSync(FIXTURE_DIR, foreignDir, { recursive: true });
      rmSync(join(foreignDir, "events.jsonl"), { force: true });
      rmSync(join(foreignDir, ".events.lock"), { force: true });
      const foreignPort = freePort();
      const foreign = await startServer(foreignPort, {}, {
        projectRoot: context.projectRoot, sessionDir: foreignDir,
      });
      try {
        const foreignBase = `http://127.0.0.1:${foreignPort}`;
        const foreignComment = await createComment(foreignBase, [1, 1],
          "Foreign session note");
        addReply(context.projectRoot, foreignComment.id,
          "Foreign session reply.");
        const state = await (await fetch(base + "/project.json")).json();
        const comment = state.comments.find(item => item.id === foreignComment.id);
        const reply = comment.replies[0];
        const replyId = reply.id ?? `${reply.createdAt}:${reply.text}`;
        const thread = comment.threadId;

        // Wrong scope (routed fixture-session): 404 and no mutation.
        expect((await request(base, "/message-star",
          { commentId: comment.id, replyId: null, starred: true })).status)
          .toBe(404);
        expect((await fetch(
          `${base}/comment-history?thread=${encodeURIComponent(thread)}`)).status)
          .toBe(404);
        expect((await request(base, "/reply-audio",
          { commentId: comment.id, replyId })).status).toBe(404);
        const after = await (await fetch(base + "/project.json")).json();
        expect(after.comments.find(item => item.id === comment.id).starred ?? false)
          .toBe(false);

        // Right scope: the owning session route on the other listener works.
        const scoped = await request(base, "/session/foreign-session/message-star",
          { commentId: comment.id, replyId: null, starred: true });
        expect(scoped.status).toBe(200);
        const prepared = await request(base, "/session/foreign-session/reply-audio",
          { commentId: comment.id, replyId });
        expect(prepared.status).toBe(202);
        const job = await prepared.json();
        expect(job.statusURL)
          .toMatch(/^\/session\/foreign-session\/reply-audio\//);
        expect(job.mediaURL).toBe(`${job.statusURL}.wav`);

        // Wrong-scope status/media/ACK/release: 404, no side effects.
        const key = encodeURIComponent(job.key);
        expect((await fetch(
          `${base}/session/fixture-session/reply-audio/${key}`)).status).toBe(404);
        expect((await fetch(
          `${base}/session/fixture-session/reply-audio/${key}.wav`)).status)
          .toBe(404);
        expect((await request(base, `/reply-audio/${key}/played`)).status)
          .toBe(404);
        expect((await request(base, `/reply-audio/${key}`, undefined, "DELETE"))
          .status).toBe(404);

        // In scope the job is untouched by the rejected attempts.
        const inScope = await (await fetch(base + job.statusURL)).json();
        expect(["pending", "ready"]).toContain(inScope.state);
        expect(inScope.retained).toBe(false);

        // Owner-scoped history resolves; exactly one real star event.
        const history = await fetch(
          `${base}/session/foreign-session/comment-history?thread=` +
          encodeURIComponent(thread));
        expect(history.status).toBe(200);
        expect((await history.json()).comments[comment.id].available).toBe(true);
        const events = readFileSync(join(foreignDir, "events.jsonl"), "utf8");
        expect(events.split("\n")
          .filter(line => line.includes('"type":"message.starred"')).length)
          .toBe(1);
      } finally {
        foreign.kill();
        foreign.cleanup?.();
      }
      // Clear is project-global by design and cancels the pending temp job.
      const cleared = await request(base, "/reply-audio", undefined, "DELETE");
      expect(cleared.ok).toBe(true);
    });
  } finally {
    context.cleanup();
  }
});
