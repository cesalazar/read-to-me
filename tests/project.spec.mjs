import { test, expect } from "@playwright/test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { ensureFixture, startServer, freePort, FIXTURE_DIR, DOC, REPO } from "./helpers.mjs";

test.beforeAll(async () => { await ensureFixture(); });

async function withServer(projectRoot, fn, sessionDir, sourcePath = DOC, options = {}) {
  const port = freePort();
  const server = await startServer(port, {}, {
    projectRoot, ...(sessionDir ? { sessionDir } : {}), sourcePath, ...options,
  });
  try {
    await fn(`http://127.0.0.1:${port}`, server);
  } finally {
    server.kill();
  }
}

test("project session provenance and event JSONL are retained with each session", async () => {
  const root = mkdtempSync(join(tmpdir(), "read-to-me-project-test-"));
  const project = join(root, "project");
  try {
    await withServer(project, async (base, server) => {
      const state = await (await fetch(base + "/project.json")).json();
      expect(state.sessions).toHaveLength(1);
      expect(state.sessions[0]).toMatchObject({ id: state.currentSessionId, source: DOC });
      expect(state.sessions[0].title).toBeTruthy();
      const response = await fetch(base + "/events", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "playback.finished" }),
      });
      expect(response.ok).toBe(true);
      const { event } = await response.json();
      expect(event).toMatchObject({ type: "playback.finished", sessionId: state.currentSessionId });
      const log = join(server.sessionDir, "events.jsonl");
      expect(existsSync(log)).toBe(true);
      const events = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(events.map(item => item.type)).toEqual(["session.created", "playback.finished"]);
      expect(events.every(item => item.sessionId === state.currentSessionId && item.id && item.createdAt)).toBe(true);
      expect(new Set(events.map(item => item.id)).size).toBe(events.length);
      expect(events[1].id).toBe(event.id);
    });
    await withServer(project, async (base, server) => {
      const state = await (await fetch(base + "/project.json")).json();
      const log = join(server.sessionDir, "events.jsonl");
      const events = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(events.filter(item => item.type === "session.created")).toHaveLength(1);
      expect(events.filter(item => item.type === "playback.finished")).toHaveLength(1);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("durable session audio and narration snapshot can replay after the source narration disappears", async () => {
  const root = mkdtempSync(join(tmpdir(), "read-to-me-replay-test-"));
  const project = join(root, "project");
  const sessionDir = join(project, ".read-to-me", "sessions", "fixture-replay");
  const missingSource = join(root, "removed-original.md");
  expect(existsSync(missingSource)).toBe(false);
  try {
    cpSync(FIXTURE_DIR, sessionDir, { recursive: true });
    rmSync(join(sessionDir, "events.jsonl"), { force: true });
    rmSync(join(sessionDir, ".events.lock"), { force: true });
    writeFileSync(join(sessionDir, "narration.txt"), readFileSync(DOC, "utf8"));
    writeFileSync(join(sessionDir, "blocks.json"), JSON.stringify({
      units: [
        "Fixture book",
        "The first paragraph mentions the harbor so alignment has anchors.",
        "The lighthouse keeps time.", "Every sentence ends with a period.",
        "Instruments", "The second section talks about compasses and charts.",
        "Sailors read them at dusk.", "The tide turns twice a day.",
        "The final paragraph returns to the harbor.", "The lighthouse blinks.",
        "The book ends here.",
      ],
      breaksAfter: [0, 3, 4, 7], headings: [0, 4],
    }));
    mkdirSync(join(project, ".read-to-me"), { recursive: true });
    writeFileSync(join(project, ".read-to-me", "read-to-me.json"), JSON.stringify({
      version: 1,
      sessions: [{
        id: "fixture-replay", source: missingSource, title: "Removed original",
        createdAt: "2026-11-08T00:00:00Z", duration: null, voice: "af_heart",
      }],
      marks: [], comments: [],
    }));
    await withServer(project, async base => {
      const [manifest, text] = await Promise.all([
        fetch(base + "/manifest.json").then(response => response.json()),
        fetch(base + "/text.json").then(response => response.json()),
      ]);
      expect(manifest.complete).toBe(true);
      expect(text.units.join(" ")).toContain("harbor");
      const audioName = manifest.chunks.find(chunk => chunk.file)?.file;
      expect(audioName).toBeTruthy();
      expect((await fetch(`${base}/audio/${audioName}`)).ok).toBe(true);
      const state = await (await fetch(base + "/project.json")).json();
      expect(state.sessions[0]).toMatchObject({
        id: "fixture-replay", source: missingSource, title: "Removed original",
      });
    }, sessionDir, missingSource, { omitSource: true, omitProject: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unfinished final available chunk does not report playback finished", async ({ page }) => {
  const root = mkdtempSync(join(tmpdir(), "read-to-me-stream-test-"));
  const project = join(root, "project");
  const sessionDir = join(project, ".read-to-me", "sessions", "partial-session");
  cpSync(FIXTURE_DIR, sessionDir, { recursive: true });
  rmSync(join(sessionDir, "events.jsonl"), { force: true });
  rmSync(join(sessionDir, ".events.lock"), { force: true });
  const manifestPath = join(sessionDir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.complete = false;
  manifest.full = null;
  manifest.chunks = manifest.chunks.slice(0, 4);
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const port = freePort();
  const server = await startServer(port, {}, { projectRoot: project, sessionDir, sourcePath: DOC });
  try {
    await page.goto(`http://127.0.0.1:${port}`);
    await page.locator("#ovStart").click();
    await page.waitForFunction(() => video.readyState >= 1 && video.duration > 0, null, { timeout: 15000 });
    for (let i = 0; i <= manifest.chunks.length; i++) {
      await page.keyboard.press("ArrowRight");
      await page.waitForFunction(() => video.readyState >= 1 && video.duration > 0, null, { timeout: 15000 });
    }
    await expect.poll(() => page.evaluate(() => video.currentSrc)).toContain(manifest.chunks.at(-1).file);
    await page.evaluate(async () => {
      video.muted = true;
      video.currentTime = Math.max(0, video.duration - 0.15);
      await video.play();
    });
    await page.waitForFunction(() => video.ended, null, { timeout: 20000 });
    await page.waitForTimeout(300);
    const log = readFileSync(
      join(server.sessionDir, "events.jsonl"),
      "utf8",
    ).trim().split("\n").map(line => JSON.parse(line));
    expect(log.some(event => event.type === "playback.finished")).toBe(false);
  } finally {
    server.kill();
    rmSync(root, { recursive: true, force: true });
  }
});

test("failed completion stays visible after refresh, retries once, and replay records one more event", async ({ page }) => {
  const root = mkdtempSync(join(tmpdir(), "read-to-me-complete-test-"));
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  const port = freePort();
  const server = await startServer(port, {}, { projectRoot: project });
  let failedCompletion = false;
  try {
    const base = `http://127.0.0.1:${port}`;
    await page.route("**/events", async route => {
      if (!failedCompletion && route.request().method() === "POST") {
        failedCompletion = true;
        await route.abort("failed");
        return;
      }
      await route.continue();
    });
    await page.goto(base);
    await page.waitForFunction(() => video.readyState >= 1 && video.duration > 0, null, { timeout: 15000 });
    await expect(page.locator("#startOverlay")).toBeHidden();
    await expect(page.locator("#playBtn")).toBeVisible();
    const state = await (await fetch(base + "/project.json")).json();
    await page.evaluate(() => {
      video.currentTime = Math.max(0, video.duration - 0.15);
      video.muted = true;
    });
    await page.locator("#playBtn").click();
    await expect.poll(() => failedCompletion).toBe(true);
    await expect.poll(async () => {
      const projectResponse = await fetch(base + "/project.json");
      return projectResponse.ok;
    }).toBe(true);
    const completionWarning = page.locator("#marksList [role=alert]");
    await expect(completionWarning).toContainText(/could not|failed|network/i);
    await expect(page.locator("[data-retry-completion]")).toBeVisible();

    await page.locator("#marksBtn").click();
    await page.locator("#marksBtn").click();
    await expect(page.locator("#marksPanel")).toBeVisible();
    await expect(completionWarning).toContainText(/could not|failed|network/i);
    await page.locator("[data-retry-completion]").click();
    await expect.poll(() => {
      const events = readFileSync(join(server.sessionDir, "events.jsonl"), "utf8")
        .trim().split("\n").map(line => JSON.parse(line));
      return events.filter(event => event.type === "playback.finished"
        && event.sessionId === state.currentSessionId).length;
    }, { timeout: 15000 }).toBe(1);
    await expect(completionWarning).toHaveCount(0);
    await expect(page.locator("#marksList")).not.toContainText(/could not|failed|network/i);

    await page.evaluate(() => { video.currentTime = 0; });
    await expect(page.locator("#startOverlay")).toBeHidden();
    await expect(page.locator("#playBtn")).toBeVisible();
    await page.locator("#playBtn").click();
    await page.waitForFunction(() => !video.paused);
    await page.locator("#playBtn").click();
    await page.waitForFunction(() => video.paused);
    const countDuringPause = readFileSync(join(server.sessionDir, "events.jsonl"), "utf8")
      .trim().split("\n").map(line => JSON.parse(line))
      .filter(event => event.type === "playback.finished" && event.sessionId === state.currentSessionId).length;
    expect(countDuringPause).toBe(1);
    await page.locator("#playBtn").click();
    await page.waitForFunction(() => !video.paused);
    await page.evaluate(() => { video.currentTime = Math.max(0, video.duration - 0.15); });
    await page.waitForFunction(() => video.ended);
    await expect.poll(() => {
      const events = readFileSync(join(server.sessionDir, "events.jsonl"), "utf8")
        .trim().split("\n").map(line => JSON.parse(line));
      return events.filter(event => event.type === "playback.finished"
        && event.sessionId === state.currentSessionId).length;
    }, { timeout: 15000 }).toBe(2);
    const events = readFileSync(join(server.sessionDir, "events.jsonl"), "utf8")
      .trim().split("\n").map(line => JSON.parse(line));
    expect(events.filter(event => event.type === "playback.finished"
      && event.sessionId === state.currentSessionId)).toHaveLength(2);
  } finally {
    server.kill();
    rmSync(root, { recursive: true, force: true });
  }
});

test("separate project roots retain independent project state", async () => {
  const root = mkdtempSync(join(tmpdir(), "read-to-me-isolation-test-"));
  const a = join(root, "a");
  const b = join(root, "b");
  try {
    await withServer(a, async (baseA) => {
      const stateA = await (await fetch(baseA + "/project.json")).json();
      const response = await fetch(baseA + "/marks", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ units: [1, 1] }),
      });
      expect(response.ok).toBe(true);
      await withServer(b, async baseB => {
        const stateB = await (await fetch(baseB + "/project.json")).json();
        expect(stateB.marks).toEqual([]);
        const responseB = await fetch(baseB + "/marks", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ units: [1, 1] }),
        });
        expect(responseB.ok).toBe(true);
        const markB = (await responseB.json()).mark;
        expect(markB.sessionId).toBe(stateB.currentSessionId);
        const stateAAfter = await (await fetch(baseA + "/project.json")).json();
        expect(stateAAfter.marks).toHaveLength(1);
        expect(stateAAfter.marks[0].sessionId).toBe(stateA.currentSessionId);
        expect(stateAAfter.marks[0].units).toEqual([1, 1]);
      });
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a URL source is kept as provenance; the recording lands beside the narration", async () => {
  const { spawn } = await import("node:child_process");
  // resolved, because rtt.py prints real paths (macOS temp folders are symlinks)
  const work = realpathSync(mkdtempSync(join(tmpdir(), "rtt-url-")));
  const project = join(work, "project");
  mkdirSync(project);
  const narration = join(project, "Example page.md");
  writeFileSync(narration, "# Example page\n\nA short page read from the web.\n");
  // no --project: the project must come from the narration, not from <cwd>/https:/...
  // detached: listen and its synthesis worker share a process group, killed together
  const proc = spawn("python3", [join(REPO, "scripts", "rtt.py"), "listen", narration,
    "--source", "https://example.com/docs/page"], {
    cwd: work, detached: true, env: { ...process.env, BROWSER: "true", RTT_CONFIG: join(work, "c.json") } });
  const exited = new Promise((resolve) => proc.once("exit", resolve));
  try {
    let out = "";
    proc.stdout.on("data", (d) => { out += d; });
    await expect.poll(() => out, { timeout: 20000 }).toContain("player:");
    const sessionDir = out.match(/session: (\S+)/)[1];
    expect(sessionDir.startsWith(join(project, ".read-to-me", "sessions") + sep)).toBe(true);
    const meta = JSON.parse(readFileSync(join(sessionDir, "session.json"), "utf8"));
    expect(meta.source).toBe("https://example.com/docs/page");
    expect(meta.title).toBe("Example page");
    expect(existsSync(join(work, "https:"))).toBe(false);
  } finally {
    try { process.kill(-proc.pid, "SIGTERM"); } catch { /* already gone */ }
    await exited;
    rmSync(work, { recursive: true, force: true });
  }
});
