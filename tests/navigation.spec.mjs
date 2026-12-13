import { test, expect } from "@playwright/test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureFixture, startServer, freePort, FIXTURE_DIR } from "./helpers.mjs";

test.beforeAll(async () => { await ensureFixture(); });

async function withServer(fn, settings = {}) {
  const port = freePort();
  const server = await startServer(port, settings);
  try { await fn(`http://127.0.0.1:${port}`, server); }
  finally { server.kill(); }
}

async function ready(page) {
  await expect(page.locator("#book .sentence").first()).toBeVisible();
  await expect.poll(() => page.locator("video").evaluate(video => video.readyState)).toBeGreaterThanOrEqual(1);
}

async function videoTime(page) {
  return page.locator("video").evaluate(video => video.currentTime);
}
test("direct scoped session URL redirects to that recording and serves its media", async ({ browser }) => {
  const root = mkdtempSync(join(tmpdir(), "read-to-me-session-navigation-"));
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  const firstPort = freePort();
  const first = await startServer(firstPort, {}, { projectRoot: project });
  const secondDir = join(project, ".read-to-me", "sessions", "second recording.v2");
  mkdirSync(secondDir, { recursive: true });
  for (const name of readdirSync(FIXTURE_DIR)) {
    if (name === "events.jsonl" || name.endsWith(".lock") || name === "session.json" || name.startsWith(".fixture-source")) continue;
    cpSync(join(FIXTURE_DIR, name), join(secondDir, name), { recursive: true });
  }
  const secondPort = freePort();
  const second = await startServer(secondPort, {}, { projectRoot: project, sessionDir: secondDir });
  const context = await browser.newContext();
  try {
    const base = `http://127.0.0.1:${firstPort}`;
    const defaultSession = (await (await fetch(`${base}/session`)).text()).trim();
    const selectedSession = (await (await fetch(`${base}/session/${encodeURIComponent("second recording.v2")}/session`)).text()).trim();
    expect(selectedSession).not.toBe(defaultSession);
    const selectedPrefix = `/session/${encodeURIComponent(selectedSession)}`;
    const requests = [];
    const page = await context.newPage();
    page.on("request", request => requests.push(new URL(request.url()).pathname));
    await page.goto(`${base}${selectedPrefix}/?play=0&follow=0&menu=voices&vs=0`);
    await ready(page);
    // language-first picker: language rows at top level (8 languages); en-US has 9 voices, en-GB 3
    await expect(page.locator("#voiceList .v")).toHaveCount(8);
    await page.locator('#voiceList .langrow[data-lang="en-us"]').click();
    await expect(page.locator("#voiceList .v")).toHaveCount(9);
    await page.locator("#voiceList .langback").click();
    await page.locator('#voiceList .langrow[data-lang="en-gb"]').click();
    await expect(page.locator("#voiceList .v")).toHaveCount(3);
    await page.locator("#voiceList .langback").click();

    const canonical = new URL(page.url());
    expect(canonical.pathname).toBe("/");
    expect(canonical.searchParams.get("session")).toBe(selectedSession);
    expect(canonical.searchParams.has("t")).toBe(false);
    expect(canonical.searchParams.get("play")).toBe("0");
    expect(canonical.searchParams.get("menu")).toBe("voices");
    const mediaPath = new URL(await page.locator("#video").getAttribute("src"), page.url()).pathname;
    expect(mediaPath.startsWith(`${selectedPrefix}/audio/`)).toBe(true);
    expect(requests).toContain(`${selectedPrefix}/manifest.json`);
    expect(requests).toContain(`${selectedPrefix}/text.json`);
    expect(requests).toContain(`${selectedPrefix}/voices.json`);
    expect(requests).toContain(mediaPath);
    expect(requests.some(path => path.startsWith(`/session/${encodeURIComponent(defaultSession)}/`))).toBe(false);
  } finally {
    await context.close();
    first.kill();
    second.kill();
    rmSync(root, { recursive: true, force: true });
  }
});


test("explicit full-view URL restores saved conversation, scrolled panels, and private drafts across reload and direct load", async ({ browser }) => {
  await withServer(async base => {
    const session = (await (await fetch(`${base}/session`)).text()).trim();
    const comments = [];
    for (let index = 0; index < 10; index++) {
      const response = await fetch(`${base}/comments`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ units: [1, 1], text: `Saved conversation ${index} ${"discussion details ".repeat(8)}` }),
      });
      expect(response.status).toBe(201);
      comments.push((await response.json()).comment);
    }
    const thread = comments[0].threadId;
    for (const unit of [1, 2, 3, 4, 5, 6, 7]) {
      const response = await fetch(`${base}/marks`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ units: [unit, unit] }),
      });
      expect(response.ok).toBe(true);
    }
    const projectBefore = await (await fetch(`${base}/project.json`)).json();
    const context = await browser.newContext({ viewport: { width: 1280, height: 500 } });
    await context.addInitScript(({ session }) => {
      sessionStorage.setItem(`rtt-progress-${session}`, "18.4");
      document.cookie = `rtt-progress-${session}=4; path=/; SameSite=Lax`;
    }, { session });
    const stale = await context.newPage();
    await stale.goto(`${base}/?session=${encodeURIComponent(session)}&v=1&play=0&y=240&follow=0&marks=1&filter=project&ms=80&thread=${encodeURIComponent(thread)}&view=expanded&split=0.4&ts=140&menu=voices&vs=0`);
    await ready(stale);
    await expect.poll(() => videoTime(stale)).toBeCloseTo(18.4, 0);
    await expect(stale.locator("#video")).toHaveJSProperty("paused", true);
    await expect(stale.locator("#marksPanel")).toHaveClass(/open/);
    await expect(stale.locator("#marksFilter")).toHaveValue("project");
    await expect(stale.locator("#marksList .mark-jump")).toHaveCount(7);
    await expect(stale.locator("#menu")).toHaveClass(/open/);
    await expect(stale.locator("#menuVoicePage")).toHaveClass(/in/);
    // language-first picker: en-US row renders 9 voices with previews, en-GB 3
    await stale.locator('#voiceList .langrow[data-lang="en-us"]').click();
    await expect(stale.locator("#voiceList .v")).toHaveCount(9);
    await expect(stale.locator("#voiceList .prev")).toHaveCount(9);
    await stale.locator("#voiceList .langback").click();
    await stale.locator('#voiceList .langrow[data-lang="en-gb"]').click();
    await expect(stale.locator("#voiceList .v")).toHaveCount(3);
    await expect(stale.locator("#voiceList .prev")).toHaveCount(3);
    await stale.locator("#voiceList .langback").click();
    await expect(stale.locator("#commentDialog")).toContainText("Saved conversation 9");
    await expect(stale.locator("#commentComposer")).toBeVisible();
    await expect(stale.locator("#commentMaximize")).toHaveAttribute("aria-pressed", "true");
    await expect(stale.getByRole("separator", { name: "Resize comment composer" })).toHaveAttribute("aria-valuenow", "40");
    await expect.poll(() => stale.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await expect.poll(() => stale.locator("#marksList").evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    await expect.poll(() => stale.locator("#commentThread").evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    const url = new URL(stale.url());
    expect(url.searchParams.get("follow")).toBe("0");
    expect(url.searchParams.get("thread")).toBe(thread);
    expect(url.searchParams.has("t")).toBe(false);

    await stale.locator("#commentText").fill("Unsent private draft");
    await stale.reload();
    await ready(stale);
    await expect.poll(() => videoTime(stale)).toBeCloseTo(18.4, 0);
    await expect(stale.locator("#commentThread")).toContainText("Saved conversation 9");
    await expect(stale.locator("#commentText")).toHaveValue("Unsent private draft");
    await expect(stale.locator("#marksFilter")).toHaveValue("project");
    await expect(stale.locator("#marksList .mark-jump")).toHaveCount(7);
    await expect(stale.locator("#menu")).toHaveClass(/open/);
    await expect(stale.locator("#menuVoicePage")).toHaveClass(/in/);
    // language-first picker: en-US row renders 9 voices with previews, en-GB 3
    await stale.locator('#voiceList .langrow[data-lang="en-us"]').click();
    await expect(stale.locator("#voiceList .v")).toHaveCount(9);
    await expect(stale.locator("#voiceList .prev")).toHaveCount(9);
    await stale.locator("#voiceList .langback").click();
    await stale.locator('#voiceList .langrow[data-lang="en-gb"]').click();
    await expect(stale.locator("#voiceList .v")).toHaveCount(3);
    await expect(stale.locator("#voiceList .prev")).toHaveCount(3);
    await stale.locator("#voiceList .langback").click();
    await expect(stale.locator("#commentMaximize")).toHaveAttribute("aria-pressed", "true");
    await expect(stale.getByRole("separator", { name: "Resize comment composer" })).toHaveAttribute("aria-valuenow", "40");
    await expect.poll(() => stale.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await expect.poll(() => stale.locator("#marksList").evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    await expect.poll(() => stale.locator("#commentThread").evaluate(element => element.scrollTop)).toBeGreaterThan(0);

    const clean = await browser.newContext({ viewport: { width: 1280, height: 500 } });
    const direct = await clean.newPage();
    await direct.goto(stale.url());
    await ready(direct);
    await expect.poll(() => videoTime(direct)).toBeCloseTo(0, 1);
    expect(new URL(direct.url()).searchParams.has("t")).toBe(false);
    await expect(direct.locator("#video")).toHaveJSProperty("paused", true);
    await expect(direct.locator("#marksPanel")).toHaveClass(/open/);
    await expect(direct.locator("#marksList .mark-jump")).toHaveCount(7);
    await expect(direct.locator("#menu")).toHaveClass(/open/);
    await expect(direct.locator("#menuVoicePage")).toHaveClass(/in/);
    // language-first picker: en-US row renders 9 voices with previews, en-GB 3
    await direct.locator('#voiceList .langrow[data-lang="en-us"]').click();
    await expect(direct.locator("#voiceList .v")).toHaveCount(9);
    await expect(direct.locator("#voiceList .prev")).toHaveCount(9);
    await direct.locator("#voiceList .langback").click();
    await direct.locator('#voiceList .langrow[data-lang="en-gb"]').click();
    await expect(direct.locator("#voiceList .v")).toHaveCount(3);
    await expect(direct.locator("#voiceList .prev")).toHaveCount(3);
    await direct.locator("#voiceList .langback").click();
    await expect(direct.locator("#commentThread")).toContainText("Saved conversation 9");
    await expect(direct.locator("#commentText")).toHaveValue("");
    await expect(direct.locator("#commentMaximize")).toHaveAttribute("aria-pressed", "true");
    await expect(direct.getByRole("separator", { name: "Resize comment composer" })).toHaveAttribute("aria-valuenow", "40");
    await expect.poll(() => direct.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await expect.poll(() => direct.locator("#marksList").evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    await expect.poll(() => direct.locator("#commentThread").evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    const projectAfter = await (await fetch(`${base}/project.json`)).json();
    expect(projectAfter.comments).toEqual(projectBefore.comments);
    expect(projectAfter.marks).toEqual(projectBefore.marks);
    await clean.close();
    await context.close();
  });
});
test("playing and seeking never put playback time in the URL or copied links", async ({ browser }) => {
  await withServer(async base => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${base}/?play=0`);
    await ready(page);
    const initialEntries = await page.evaluate(() => history.length);
    const initialTime = await videoTime(page);
    await page.getByRole("button", { name: /play/i }).click();
    await expect.poll(() => page.locator("#video").evaluate(video => video.paused)).toBe(false);
    await expect.poll(() => videoTime(page)).toBeGreaterThan(initialTime + 1);
    expect(await page.evaluate(() => history.length)).toBe(initialEntries);
    expect(new URL(page.url()).searchParams.has("t")).toBe(false);
    await page.getByRole("button", { name: /play/i }).click();
    await expect(page.locator("#video")).toHaveJSProperty("paused", true);
    await page.locator("#book .sentence").nth(8).click();
    await expect.poll(() => videoTime(page)).toBeGreaterThan(0);
    const copiedURL = page.url();
    expect(new URL(copiedURL).searchParams.has("t")).toBe(false);
    await page.reload();
    await ready(page);
    await expect.poll(() => videoTime(page)).toBeGreaterThan(0);
    expect(new URL(page.url()).searchParams.has("t")).toBe(false);

    const clean = await browser.newContext();
    try {
      const recipient = await clean.newPage();
      await recipient.goto(copiedURL);
      await ready(recipient);
      await expect.poll(() => videoTime(recipient)).toBeCloseTo(0, 1);
      expect(new URL(recipient.url()).searchParams.has("t")).toBe(false);
    } finally {
      await clean.close();
      await context.close();
    }
  });
});

test("legacy t links are scrubbed and never override private progress", async ({ browser }) => {
  await withServer(async base => {
    const session = (await (await fetch(`${base}/session`)).text()).trim();
    const context = await browser.newContext();
    await context.addInitScript(({ session }) => {
      sessionStorage.setItem(`rtt-progress-${session}`, "3.25");
    }, { session });
    try {
      const page = await context.newPage();
      await page.goto(`${base}/?session=${encodeURIComponent(session)}&t=18.4&play=0`);
      await ready(page);
      await expect.poll(() => videoTime(page)).toBeCloseTo(3.25, 1);
      await expect.poll(() => new URL(page.url()).searchParams.has("t")).toBe(false);
    } finally {
      await context.close();
    }
  });
});

 

test("Back and Forward restore deliberate time and panel navigation from history state", async ({ page }) => {
  await withServer(async base => {
    await page.goto(`${base}/?play=0&follow=0&marks=0&menu=closed`);
    await ready(page);
    const initialEntries = await page.evaluate(() => history.length);
    await page.locator("#book .sentence").nth(4).click();
    await expect.poll(() => videoTime(page)).toBeGreaterThan(0);
    await expect.poll(() => page.evaluate(() => history.length)).toBe(initialEntries + 1);
    const earlierTime = await videoTime(page);
    const earlierURL = page.url();
    await page.locator("#book .sentence").nth(8).click();
    await expect.poll(() => videoTime(page)).toBeGreaterThan(earlierTime);
    await expect.poll(() => page.evaluate(() => history.length)).toBe(initialEntries + 2);
    const markTime = await videoTime(page);
    expect(new URL(page.url()).searchParams.has("t")).toBe(false);
    const timeURL = page.url();

    await page.getByRole("button", { name: "Marks" }).click();
    await expect(page.locator("#marksPanel")).toHaveClass(/open/);
    await expect.poll(() => new URL(page.url()).searchParams.get("marks")).toBe("1");
    const panelURL = page.url();

    await page.getByRole("button", { name: "Close marks" }).click();
    await expect(page.locator("#marksPanel")).not.toHaveClass(/open/);
    await expect.poll(() => new URL(page.url()).searchParams.get("marks")).toBe("0");
    const closedURL = page.url();

    await page.goBack();
    await expect(page.locator("#marksPanel")).toHaveClass(/open/);
    expect(page.url()).toBe(panelURL);
    await expect.poll(() => videoTime(page)).toBeCloseTo(markTime, 1);
    await page.goBack();
    await expect(page.locator("#marksPanel")).not.toHaveClass(/open/);
    await expect.poll(() => videoTime(page)).toBeCloseTo(markTime, 1);
    expect(page.url()).toBe(timeURL);
    await page.goBack();
    await expect.poll(() => videoTime(page)).toBeCloseTo(earlierTime, 1);
    expect(page.url()).toBe(earlierURL);
    await page.goForward();
    await expect.poll(() => videoTime(page)).toBeCloseTo(markTime, 1);
    await page.goForward();
    await expect(page.locator("#marksPanel")).toHaveClass(/open/);
    await page.goForward();
    await expect(page.locator("#marksPanel")).not.toHaveClass(/open/);
    expect(page.url()).toBe(closedURL);
    expect(new URL(page.url()).searchParams.has("t")).toBe(false);
  });
});
test("mark jumps preserve fractional API start time through same-browser refresh, not copied URLs", async ({ browser }) => {
  await withServer(async base => {
    const response = await fetch(`${base}/marks`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ units: [8, 8] }),
    });
    expect(response.ok).toBe(true);
    const { mark } = await response.json();
    const text = await (await fetch(`${base}/text.json`)).json();
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(`${base}/?campaign=demo&play=0#intro`);
      await ready(page);
      await page.locator("#marksBtn").click();
      const markButton = page.locator(`#marksList [data-mark-id="${mark.id}"]`);
      await expect(markButton).toBeVisible();
      await markButton.click();
      await expect(page.locator("#video")).toHaveJSProperty("paused", true);
      await expect.poll(() => videoTime(page)).toBeCloseTo(mark.times[0], 2);
      await expect(page.locator("#book .sentence.active")).toHaveText(text.units[8]);
      await expect.poll(() => new URL(page.url()).searchParams.has("t")).toBe(false);
      const targetURL = new URL(page.url());
      expect(targetURL.searchParams.get("campaign")).toBe("demo");
      expect(targetURL.hash).toBe("#intro");

      await page.reload();
      await ready(page);
      await expect(page.locator("#video")).toHaveJSProperty("paused", true);
      await expect.poll(() => videoTime(page)).toBeCloseTo(mark.times[0], 2);
      await expect(page.locator("#book .sentence.active")).toHaveText(text.units[8]);
      expect(new URL(page.url()).searchParams.has("t")).toBe(false);

      const clean = await browser.newContext();
      try {
        const direct = await clean.newPage();
        await direct.goto(targetURL.toString());
        await ready(direct);
        await expect(direct.locator("#video")).toHaveJSProperty("paused", true);
        await expect.poll(() => videoTime(direct)).toBeCloseTo(0, 1);
        expect(new URL(direct.url()).searchParams.has("t")).toBe(false);
        expect(new URL(direct.url()).searchParams.get("campaign")).toBe("demo");
        expect(new URL(direct.url()).hash).toBe("#intro");
      } finally {
        await clean.close();
      }
    } finally {
      await context.close();
    }
  });
});


test("a valid deep-linked thread restores read-only without creating comments or replies", async ({ page }) => {
  await withServer(async base => {
    const sessionId = (await (await fetch(`${base}/session`)).text()).trim();
    const created = await fetch(`${base}/comments`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ units: [1, 1], text: "Existing saved thread" }),
    });
    expect(created.status).toBe(201);
    const { comment } = await created.json();
    const before = await (await fetch(`${base}/project.json`)).json();
    const eventsBefore = await (await fetch(`${base}/events`)).json();
    await page.goto(`${base}/?session=${encodeURIComponent(sessionId)}&thread=${encodeURIComponent(comment.threadId)}&play=0`);
    await ready(page);
    await expect(page.locator("#commentDialog")).toHaveClass(/open/);
    await expect(page.locator("#commentThread")).toContainText("Existing saved thread");
    await expect(page.locator("#commentText")).toHaveValue("");
    await expect(page.locator("#video")).toHaveJSProperty("paused", true);
    await page.getByRole("button", { name: "Close comments" }).click();
    await expect(page.locator("#commentDialog")).not.toHaveClass(/open/);
    await expect.poll(() => new URL(page.url()).searchParams.get("thread")).toBe("");
    await page.goBack();
    await expect(page.locator("#commentDialog")).toHaveClass(/open/);
    await page.goForward();
    await expect(page.locator("#commentDialog")).not.toHaveClass(/open/);
    const after = await (await fetch(`${base}/project.json`)).json();
    expect(await (await fetch(`${base}/events`)).json()).toEqual(eventsBefore);
    expect(after.comments).toEqual(before.comments);
    expect(after.sessions).toEqual(before.sessions);
  });
});
test("an empty valid anchor deep-link opens its composer and preserves a private draft on reload", async ({ page }) => {
  await withServer(async base => {
    const sessionId = (await (await fetch(`${base}/session`)).text()).trim();
    const threadId = `${sessionId}:4:4`;
    const before = await (await fetch(`${base}/project.json`)).json();
    const eventsBefore = await (await fetch(`${base}/events`)).json();
    expect(before.comments.filter(comment => comment.threadId === threadId)).toEqual([]);

    await page.goto(`${base}/?session=${encodeURIComponent(sessionId)}&thread=${encodeURIComponent(threadId)}&play=0`);
    await ready(page);
    await expect(page.locator("#commentDialog")).toHaveClass(/open/);
    await expect(page.locator("#commentComposer")).toBeVisible();
    await expect(page.locator("#commentText")).toHaveValue("");
    await expect(page.locator("#commentStatus")).not.toContainText(/unavailable/i);
    await page.locator("#commentText").fill("Unsent note on a valid empty anchor");
    await page.reload();
    await ready(page);
    await expect(page.locator("#commentDialog")).toHaveClass(/open/);
    await expect(page.locator("#commentComposer")).toBeVisible();
    await expect(page.locator("#commentText")).toHaveValue("Unsent note on a valid empty anchor");
    const after = await (await fetch(`${base}/project.json`)).json();
    expect(after.comments).toEqual(before.comments);
    expect(await (await fetch(`${base}/events`)).json()).toEqual(eventsBefore);
  });
});


test("a private progress time seeks through delayed streaming availability and follows the full-audio transition", async ({ browser }) => {
  const root = mkdtempSync(join(tmpdir(), "read-to-me-delayed-stream-"));
  const project = join(root, "project");
  const sessionDir = join(project, ".read-to-me", "sessions", "delayed-stream");
  mkdirSync(sessionDir, { recursive: true });
  const original = JSON.parse(readFileSync(join(FIXTURE_DIR, "manifest.json"), "utf8"));
  for (const name of readdirSync(FIXTURE_DIR)) {
    if (name === "events.jsonl" || name.endsWith(".lock") || name === "session.json" || name.startsWith(".fixture-source")) continue;
    cpSync(join(FIXTURE_DIR, name), join(sessionDir, name), { recursive: true });
  }
  const manifestPath = join(sessionDir, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify({ ...original, chunks: [], full: null, complete: false }));
  const port = freePort();
  const server = await startServer(port, {}, { projectRoot: project, sessionDir });
  const context = await browser.newContext();
  try {
    const session = (await (await fetch(`http://127.0.0.1:${port}/session`)).text()).trim();
    await context.addInitScript(({ session }) => {
      sessionStorage.setItem(`rtt-progress-${session}`, "12");
    }, { session });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/?play=0&follow=0`);
    const globalChunkTime = async () => {
      const media = await page.locator("#video").evaluate(video => ({
        file: decodeURIComponent(new URL(video.currentSrc).pathname.split("/").at(-1)),
        time: video.currentTime,
      }));
      const index = original.chunks.findIndex(chunk => chunk.file === media.file);
      if (index < 0) return Number.NaN;
      return original.chunks.slice(0, index).reduce((total, chunk) => total + chunk.duration, 0) + media.time;
    };
    await expect(page.locator("#book .sentence").first()).toBeVisible();
    await expect(page.locator("#video")).toHaveJSProperty("paused", true);
    writeFileSync(manifestPath, JSON.stringify({ ...original, full: null, complete: false }));
    await expect.poll(() => page.locator("#video").getAttribute("src")).toContain("/audio/chunk_");
    await expect(page.locator("#video")).toHaveJSProperty("paused", true);
    await expect.poll(globalChunkTime).toBeGreaterThan(11.9);
    await expect.poll(globalChunkTime).toBeLessThan(12.1);
    expect(new URL(page.url()).searchParams.has("t")).toBe(false);

    writeFileSync(manifestPath, JSON.stringify(original));
    await expect.poll(() => page.locator("#video").getAttribute("src")).toContain(original.full.file);
    await expect.poll(() => videoTime(page)).toBeCloseTo(12, 1);
    await expect(page.locator("#video")).toHaveJSProperty("paused", true);

  } finally {
    await context.close();
    server.kill();
    rmSync(root, { recursive: true, force: true });
  }
});

test("playback intent remains audible and the browser autoplay outcome matches playback controls", async ({ page }) => {
  await withServer(async (base) => {
    const before = await (await fetch(`${base}/project.json`)).json();
    await page.goto(`${base}/?y=-10&split=9&play=1&marks=0&thread=missing&menu=voices&filter=project`);
    await ready(page);
    const video = page.locator("#video");
    await expect(video).toHaveJSProperty("muted", false);
    await expect.poll(() => new URL(page.url()).searchParams.get("play")).toBe("1");
    await expect(page.locator("#commentComposer")).toBeHidden();
    await expect(page.locator("#commentText")).toHaveValue("");
    await page.getByRole("button", { name: "Close comments" }).click();
    await expect(page.locator("#commentDialog")).not.toHaveClass(/open/);
    await expect(page.locator("#playBtn")).toBeVisible();
    const wasPaused = await video.evaluate(element => element.paused);
    await page.locator("#playBtn").click();
    await expect.poll(() => video.evaluate(element => element.paused)).toBe(!wasPaused);
    await expect(video).toHaveJSProperty("muted", false);
    const after = await (await fetch(`${base}/project.json`)).json();
    expect(after.marks).toEqual(before.marks);
    expect(after.comments).toEqual(before.comments);
    expect(after.sessions).toEqual(before.sessions);

    await page.goto(`${base}/?session=not-registered`);
    await expect(page.locator("#status")).toContainText(/unavailable|HTTP 404|initialization failed/i);
    await expect(page.locator("#book .sentence")).toHaveCount(0);
  });
});
test("blocked audible autoplay retains play intent until the reader controls playback", async ({ browser }) => {
  const policyBrowser = await browser.browserType().launch({
    headless: true,
    args: ["--autoplay-policy=document-user-activation-required"],
  });
  try {
    await withServer(async base => {
      const page = await policyBrowser.newPage();
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Runtime.enable");
      const observe = async expression => {
        const { result } = await cdp.send("Runtime.evaluate", {
          expression,
          returnByValue: true,
          userGesture: false,
        });
        return result.value;
      };
      await page.goto(`${base}/?play=1`);
      await expect.poll(() => observe(
        "document.readyState === 'complete' && document.querySelector('#book .sentence') && document.querySelector('#video')?.readyState >= 1",
      )).toBeTruthy();
      await expect.poll(() => observe("document.querySelector('#video').paused")).toBe(true);
      await expect.poll(() => observe("document.querySelector('#video').muted")).toBe(false);
      await expect.poll(() => observe("new URL(location.href).searchParams.get('play')")).toBe("1");
      await expect.poll(() => observe("Boolean(document.querySelector('#playBtn')?.getClientRects().length)")).toBe(true);

      await page.locator("#playBtn").click();
      await expect.poll(() => observe("document.querySelector('#video').paused")).toBe(false);
      await expect.poll(() => observe("document.querySelector('#video').muted")).toBe(false);
      await page.locator("#playBtn").click();
      await expect.poll(() => observe("document.querySelector('#video').paused")).toBe(true);
      await expect.poll(() => observe("new URL(location.href).searchParams.get('play')")).toBe("0");
    });
  } finally {
    await policyBrowser.close();
  }
});
