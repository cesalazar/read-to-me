// Library page: links that open a recording where the listener stopped,
// positions shared through the page's db, and the widget settings.
import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let server, base;

const cue = (a, b, t) => [a, b, t];
const track = (id, title, extra = {}) => ({
  id, title, group: id, kind: "read", created: "2026-12-01T10:00:00+00:00",
  speed: 1, duration: 6, audio: `audio/${id}.mp3`, voice: "af_heart",
  voiceName: "Heart", voiceLabel: "Heart", lang: "en-us",
  cues: [cue(0, 3, "First sentence."), cue(3, 6, "Second sentence.")],
  narration: "First sentence. Second sentence.", ...extra,
});
const TRACKS = [
  track("p1", "Book, part 1", { group: "gh", created: "2026-12-01T10:00:00+00:00" }),
  track("p2", "Book, part 2", { group: "gh", created: "2026-12-01T10:05:00+00:00" }),
  track("p3", "Book, part 3", { group: "gh", created: "2026-12-01T10:10:00+00:00" }),
  track("solo", "Solo article", { created: "2026-12-02T10:00:00+00:00" }),
  track("solo2", "Solo article", { group: "solo", variantOf: "solo", voice: "af_nicole", voiceName: "Nicole", created: "2026-12-02T11:00:00+00:00" }),
];

test.beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "rtt-lib-test-"));
  mkdirSync(join(dir, "audio"));
  const mp3 = join(dir, "audio", "silence.mp3");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=24000:cl=mono",
    "-t", "6", "-b:a", "32k", mp3]);
  TRACKS.forEach(t => copyFileSync(mp3, join(dir, t.audio)));
  copyFileSync(join(REPO, "scripts", "library.html"), join(dir, "index.html"));
  writeFileSync(join(dir, "tracks.json"), JSON.stringify({ version: 1, tracks: TRACKS }));
  const types = { ".html": "text/html", ".json": "application/json", ".mp3": "audio/mpeg" };
  server = createServer((req, res) => {
    let path = join(dir, decodeURIComponent(new URL(req.url, "http://x").pathname));
    if (path.endsWith("/")) path = join(path, "index.html");
    try {
      const body = readFileSync(path);
      const head = { "content-type": types[extname(path)] || "application/octet-stream", "accept-ranges": "bytes" };
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "");
      if (!m) { res.writeHead(200, head); res.end(body); return; }
      const a = +m[1], b = m[2] ? +m[2] : body.length - 1;  // audio seeks need ranges
      res.writeHead(206, { ...head, "content-range": `bytes ${a}-${b}/${body.length}` });
      res.end(body.subarray(a, b + 1));
    } catch { res.writeHead(404); res.end(); }
  });
  return new Promise(ok => server.listen(0, "127.0.0.1", () => {
    base = `http://127.0.0.1:${server.address().port}/`; ok();
  }));
});
test.afterAll(() => server.close());

// An in-memory stand-in for the page's db capability. Writes are recorded
// in window.__writes; window.__push(path, data) plays a remote change.
function withDb(page, docs = {}) {
  return page.addInitScript(initial => {
    const docs = initial, subs = {};
    window.__writes = [];
    const snap = path => ({ exists: path in docs, metadata: {}, data: () => docs[path] });
    const doc = path => ({
      set: async data => { docs[path] = data; window.__writes.push([path, data]); },
      onSnapshot: fn => { (subs[path] ||= []).push(fn); setTimeout(() => fn(snap(path)), 0); },
    });
    window.__push = (path, data) => { docs[path] = data; (subs[path] || []).forEach(fn => fn(snap(path))); };
    const db = { doc, collection: () => ({ onSnapshot: fn => setTimeout(() => fn({ docs: [] }), 0) }) };
    window.claude = { use: async name => (name === "db" ? db : null) };
  }, docs);
}

test("a group link opens the first part the listener has not finished", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("rtt:pos", JSON.stringify({ p1: 6 })));
  await page.goto(base + "#g-gh");
  await expect(page.locator("#title")).toHaveText("Book, part 2");
  await expect(page).toHaveURL(/#p2$/);
});

test("a group link opens the version picked on the page", async ({ page }) => {
  await withDb(page, { "state/playlist": { order: [], skip: [], pick: { solo: "solo2" } } });
  await page.goto(base + "#g-solo");
  await expect(page).toHaveURL(/#solo2$/);
  await expect(page.locator("#vers [aria-pressed=true]")).toHaveText("Nicole");
});

test("a newer position from another device moves the paused player", async ({ page }) => {
  await withDb(page);
  await page.goto(base + "#p1");
  await expect(page.locator("#title")).toHaveText("Book, part 1");
  await page.waitForFunction(() => document.getElementById("audio").readyState >= 1);
  await page.evaluate(() => window.__push("state/positions", { p: { p1: [3.5, Date.now() + 1000] } }));
  await expect.poll(() => page.evaluate(() => Math.round(document.getElementById("audio").currentTime * 10) / 10)).toBe(3.5);
});

test("an older position from another device is ignored", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("rtt:pos", JSON.stringify({ p1: 2 }));
    localStorage.setItem("rtt:posAt", JSON.stringify({ p1: Date.now() }));
  });
  await withDb(page, { "state/positions": { p: { p1: [4, 1] } } });
  await page.goto(base + "#p1");
  await page.waitForFunction(() => document.getElementById("audio").readyState >= 1);
  await expect.poll(() => page.evaluate(() => Math.round(document.getElementById("audio").currentTime))).toBe(2);
});

test("widget settings are saved to the db", async ({ page }) => {
  await withDb(page, { "state/widget": { showWaiting: false, color: "violet" } });
  await page.goto(base);
  await page.locator("#wsec summary").click();
  await page.getByLabel("Show waiting requests").check();
  await page.locator("#wcolor label", { hasText: "Teal" }).click();
  await expect.poll(() => page.evaluate(() => window.__writes.filter(w => w[0] === "state/widget").at(-1)?.[1]))
    .toMatchObject({ showWaiting: true, color: "teal" });
});

test("widget settings are disabled without a db", async ({ page }) => {
  await page.goto(base);
  await page.locator("#wsec summary").click();
  await expect(page.getByLabel("Show waiting requests")).toBeDisabled();
  await expect(page.locator("#wnote")).toContainText("not available");
});
