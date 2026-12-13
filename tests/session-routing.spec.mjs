import { test, expect } from "@playwright/test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { ensureFixture, startServer, freePort, FIXTURE_DIR } from "./helpers.mjs";

test.beforeAll(async () => { await ensureFixture(); });

function copySession(destination) {
  mkdirSync(destination, { recursive: true });
  for (const name of readdirSync(FIXTURE_DIR)) {
    if (name === "events.jsonl" || name.endsWith(".lock") || name === "session.json" || name.startsWith(".fixture-source")) continue;
    cpSync(join(FIXTURE_DIR, name), join(destination, name), { recursive: true });
  }
}
async function withTwoSessions(fn) {
  const root = mkdtempSync(join(tmpdir(), "read-to-me-routing-"));
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  const firstPort = freePort();
  const first = await startServer(firstPort, {}, { projectRoot: project });
  const secondDir = join(project, ".read-to-me", "sessions", "second recording.v2");
  copySession(secondDir);
  const secondPort = freePort();
  const second = await startServer(secondPort, {}, { projectRoot: project, sessionDir: secondDir });
  try {
    const base = `http://127.0.0.1:${firstPort}`;
    const firstId = (await (await fetch(`${base}/session`)).text()).trim();
    const secondId = (await (await fetch(`${base}/session/${encodeURIComponent("second recording.v2")}/session`)).text()).trim();
    await fn(base, first, firstId, secondId, secondDir);
  } finally {
    first.kill(); second.kill();
    rmSync(root, { recursive: true, force: true });
  }
}

async function json(base, path) {
  const response = await fetch(base + path);
  expect(response.ok, `${path}: ${response.status}`).toBe(true);
  return response.json();
}
test("durable session identity survives relocation independently of its directory name", async () => {
  const root = mkdtempSync(join(tmpdir(), "read-to-me-relocated-session-"));
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  const initialPort = freePort();
  const first = await startServer(initialPort, {}, { projectRoot: project });
  const initialBase = `http://127.0.0.1:${initialPort}`;
  const persistedId = (await (await fetch(`${initialBase}/session`)).text()).trim();
  const relocated = join(project, ".read-to-me", "sessions", "directory-name-is-not-the-id");
  cpSync(first.sessionDir, relocated, { recursive: true });
  first.kill();
  const port = freePort();
  const server = await startServer(port, {}, { projectRoot: project, sessionDir: relocated });
  try {
    const base = `http://127.0.0.1:${port}`;
    expect((await (await fetch(`${base}/session`)).text()).trim()).toBe(persistedId);
    expect((await (await fetch(`${base}/session/${encodeURIComponent(persistedId)}/session`)).text()).trim()).toBe(persistedId);
    expect((await json(base, `/session/${encodeURIComponent(persistedId)}/text.json`)).units.length).toBeGreaterThan(0);
  } finally {
    server.kill();
    rmSync(root, { recursive: true, force: true });
  }
});


test("registered sessions route every resource to its own data and preserve audio Range responses", async () => {
  await withTwoSessions(async (base, _server, firstId, secondId) => {
    expect(firstId).not.toBe(secondId);
    for (const id of [firstId, secondId]) {
      const prefix = `/session/${encodeURIComponent(id)}`;
      expect((await (await fetch(`${base}${prefix}/session`)).text()).trim()).toBe(id);
      expect((await (await fetch(`${base}${prefix}/title`)).text()).length).toBeGreaterThan(0);
      expect((await json(base, `${prefix}/manifest.json`)).chunks.length).toBeGreaterThan(0);
      expect((await json(base, `${prefix}/text.json`)).units.length).toBeGreaterThan(0);
      const projectState = await json(base, `${prefix}/project.json`);
      expect(projectState.sessions.map(item => item.id)).toContain(firstId);
      expect(projectState.sessions.map(item => item.id)).toContain(secondId);
      expect(projectState.currentSessionId).toBe(id);
      expect(Array.isArray(await json(base, `${prefix}/events`))).toBe(true);
      expect((await json(base, `${prefix}/voices.json`)).voices).toBeDefined();
      const manifest = await json(base, `${prefix}/manifest.json`);
      expect((await fetch(`${base}${prefix}/subs/${manifest.full.subs}`)).ok).toBe(true);
      const audioPath = `${prefix}/audio/${manifest.full.file}`;
      const ranged = await fetch(base + audioPath, { headers: { Range: "bytes=0-31" } });
      expect(ranged.status).toBe(206);
      expect(ranged.headers.get("content-range")).toMatch(/^bytes 0-31/);
      expect((await ranged.arrayBuffer()).byteLength).toBe(32);
    }

    const mark = await fetch(`${base}/session/${encodeURIComponent(firstId)}/marks`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ units: [1, 1] }),
    });
    expect(mark.ok).toBe(true);
    const created = (await mark.json()).mark;
    expect(created.sessionId).toBe(firstId);
    let projectState = await json(base, `/session/${encodeURIComponent(firstId)}/project.json`);
    expect(projectState.currentSessionId).toBe(firstId);
    expect(projectState.marks.filter(item => item.sessionId === firstId)).toHaveLength(1);
    projectState = await json(base, `/session/${encodeURIComponent(secondId)}/project.json`);
    expect(projectState.currentSessionId).toBe(secondId);
    expect(projectState.marks.filter(item => item.sessionId === secondId)).toHaveLength(0);

    const comment = await fetch(`${base}/session/${encodeURIComponent(secondId)}/comments`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ units: [2, 2], text: "Second recording only" }),
    });
    expect(comment.ok).toBe(true);
    const { comment: createdComment } = await comment.json();
    expect(createdComment.sessionId).toBe(secondId);
    const crossSessionPatch = await fetch(`${base}/session/${encodeURIComponent(firstId)}/comments/${encodeURIComponent(createdComment.id)}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Cross-session update must be denied" }),
    });
    expect(crossSessionPatch.status).toBeGreaterThanOrEqual(400);
    projectState = await json(base, `/session/${encodeURIComponent(secondId)}/project.json`);
    expect(projectState.currentSessionId).toBe(secondId);
    expect(projectState.comments.filter(item => item.sessionId === secondId)).toEqual([createdComment]);
    const updated = await fetch(`${base}/session/${encodeURIComponent(secondId)}/comments/${encodeURIComponent(createdComment.id)}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Updated in second recording" }),
    });
    expect(updated.ok).toBe(true);
    expect((await updated.json()).comment.text).toBe("Updated in second recording");
    const event = await fetch(`${base}/session/${encodeURIComponent(firstId)}/events`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "playback.finished" }),
    });
    expect(event.ok).toBe(true);
    expect((await event.json()).event.sessionId).toBe(firstId);
    projectState = await json(base, `/session/${encodeURIComponent(firstId)}/project.json`);
    expect(projectState.currentSessionId).toBe(firstId);
    expect(projectState.comments.filter(item => item.sessionId === firstId)).toHaveLength(0);
    projectState = await json(base, `/session/${encodeURIComponent(secondId)}/project.json`);
    expect(projectState.currentSessionId).toBe(secondId);
    expect(projectState.comments.filter(item => item.sessionId === secondId)).toHaveLength(1);
    const deletedMark = await fetch(`${base}/session/${encodeURIComponent(firstId)}/marks/${encodeURIComponent(created.id)}`, {
      method: "DELETE",
    });
    expect(deletedMark.ok).toBe(true);
    const crossSessionDelete = await fetch(`${base}/session/${encodeURIComponent(firstId)}/comments/${encodeURIComponent(createdComment.id)}`, {
      method: "DELETE",
    });
    expect(crossSessionDelete.status).toBeGreaterThanOrEqual(400);
    projectState = await json(base, `/session/${encodeURIComponent(secondId)}/project.json`);
    expect(projectState.currentSessionId).toBe(secondId);
    expect(projectState.comments.filter(item => item.sessionId === secondId).map(item => item.text)).toEqual(["Updated in second recording"]);
    const deletedComment = await fetch(`${base}/session/${encodeURIComponent(secondId)}/comments/${encodeURIComponent(createdComment.id)}`, {
      method: "DELETE",
    });
    expect(deletedComment.ok).toBe(true);
    projectState = await json(base, `/session/${encodeURIComponent(firstId)}/project.json`);
    expect(projectState.currentSessionId).toBe(firstId);
    expect(projectState.marks.filter(item => item.sessionId === firstId)).toHaveLength(0);
  });
});

test("unregistered, deleted, traversal, and foreign-origin session paths fail closed", async () => {
  await withTwoSessions(async (base, _server, firstId, secondId, secondDir) => {
    for (const path of ["/session/not-registered/manifest.json", "/session/%2e%2e%2f..%2fetc/passwd/manifest.json"]) {
      const response = await fetch(base + path);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
      expect(response.headers.get("content-type")).toMatch(/json/i);
    }
    rmSync(secondDir, { recursive: true, force: true });
    const deleted = await fetch(`${base}/session/${encodeURIComponent(secondId)}/manifest.json`);
    expect(deleted.status).toBeGreaterThanOrEqual(400);
    expect(deleted.headers.get("content-type")).toMatch(/json/i);
    const projectState = async () => json(base, `/session/${encodeURIComponent(firstId)}/project.json`);
    const marksBefore = (await projectState()).marks.filter(item => item.sessionId === firstId);
    expect(marksBefore).toEqual([]);
    const hostileOrigin = await fetch(`${base}/session/${encodeURIComponent(firstId)}/marks`, {
      method: "POST", headers: { "Content-Type": "application/json", Origin: "https://attacker.invalid" },
      body: JSON.stringify({ units: [1, 1] }),
    });
    expect(hostileOrigin.status).toBe(403);
    expect((await projectState()).marks.filter(item => item.sessionId === firstId)).toEqual(marksBefore);

    const port = new URL(base).port;
    const postWithHeaders = (host, origin) => new Promise((resolve, reject) => {
      const body = JSON.stringify({ units: [1, 1] });
      const response = httpRequest(`${base}/session/${encodeURIComponent(firstId)}/marks`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          Host: host,
          Origin: origin,
        },
      }, response => {
        response.resume();
        response.on("end", () => resolve(response.statusCode));
      });
      response.on("error", reject);
      response.end(body);
    });
    expect(await postWithHeaders(
      `attacker.invalid:${port}`,
      `http://attacker.invalid:${port}`,
    )).toBe(403);
    expect((await projectState()).marks.filter(item => item.sessionId === firstId)).toEqual(marksBefore);
    expect(await postWithHeaders(
      `attacker.invalid:${port}`,
      `http://127.0.0.1:${port}`,
    )).toBe(403);
    expect((await projectState()).marks.filter(item => item.sessionId === firstId)).toEqual(marksBefore);
  });
});
