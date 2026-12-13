// POST /transcribe: raw 16 kHz mono WAV in, {text, language} out. The
// transcriber is replaced by a deterministic fake via tests/stt_serve.py;
// the HTTP server, route, origin guard and validation are real.
import { test, expect } from "@playwright/test";
import { join } from "node:path";
import { ensureFixture, startServer, freePort, REPO } from "./helpers.mjs";
import { launchWithFakeMic } from "./fake-mic.mjs";

test.beforeAll(async () => { await ensureFixture(); });


function wav(frames = 1600) {
  const data = Buffer.alloc(frames * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVE", 8);
  h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

test.describe("POST /transcribe", () => {
  let proc, base;
  test.beforeAll(async () => {
    const port = await freePort();
    proc = await startServer(port, {}, {
      serveEntry: join(REPO, "tests", "stt_serve.py"),
    });
    base = `http://127.0.0.1:${port}`;
  });
  test.afterAll(() => { proc?.kill(); });

  const post = (body, headers = {}, query = "") => fetch(`${base}/transcribe${query}`, {
    method: "POST", body, headers: { "Content-Type": "audio/wav", ...headers },
  });

  test("returns the transcript and detected language", async () => {
    const res = await post(wav());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "fake transcript (3244 bytes)", language: "en" });
  });

  test("passes an explicit language through", async () => {
    const res = await post(wav(), {}, "?language=es");
    expect((await res.json()).language).toBe("es");
  });

  test("passes task=translate through and rejects unknown tasks", async () => {
    const res = await post(wav(), {}, "?task=translate");
    expect((await res.json()).text).toBe("fake translation (3244 bytes)");
    expect((await post(wav(), {}, "?task=summarize")).status).toBe(400);
  });

  test("rejects a cross-origin request", async () => {
    const res = await post(wav(), { Origin: "http://evil.example" });
    expect(res.status).toBe(403);
  });

  test("rejects a body that is not a WAV", async () => {
    const res = await post(Buffer.from("not audio at all"));
    expect(res.status).toBe(400);
  });

  test("accepts a 25 s phrase at 384 kHz", async () => {
    const big = wav(384000 * 25);                       // ~19 MB: the page sends WAV at the device rate
    expect((await post(big)).status).toBe(200);
  });

  test("rejects an empty body", async () => {
    expect((await post(Buffer.alloc(0))).status).toBe(400);
  });
});

test.describe("POST /transcribe/stream", () => {
  let proc, base;
  test.beforeAll(async () => {
    const port = await freePort();
    proc = await startServer(port, {}, { serveEntry: join(REPO, "tests", "stt_serve.py") });
    base = `http://127.0.0.1:${port}`;
  });
  test.afterAll(() => { proc?.kill(); });

  const post = (query, body = Buffer.alloc(0), headers = {}) => fetch(`${base}/transcribe/stream?${query}`, {
    method: "POST", body: body.length ? body : undefined, headers: { "Content-Type": "application/octet-stream", ...headers } });
  const pcm = (n) => Buffer.alloc(n * 2);

  test("accumulates audio per sid, passes rate and language, end resets", async () => {
    expect(await (await post("sid=a1&rate=48000", pcm(100))).json()).toEqual({ partial: "live  200 bytes @48000 auto" });
    expect((await (await post("sid=a1&rate=48000&language=es", pcm(50))).json()).partial).toBe("live  300 bytes @48000 es");
    expect((await (await post("sid=b2", pcm(10))).json()).partial).toBe("live  20 bytes @16000 auto");
    expect(await (await post("sid=a1&end=1")).json()).toEqual({ ok: true });
    expect((await (await post("sid=a1", pcm(5))).json()).partial).toBe("live  10 bytes @16000 auto");
  });

  test("validates sid, rate, language, sample alignment and origin", async () => {
    expect((await post("sid=bad/sid", pcm(4))).status).toBe(400);
    expect((await post("rate=16000", pcm(4))).status).toBe(400);
    expect((await post("sid=a&rate=5", pcm(4))).status).toBe(400);
    expect((await post("sid=a&rate=500000", pcm(4))).status).toBe(400);
    expect((await post("sid=hi1&rate=192000", pcm(4))).status).toBe(200);   // 192 kHz audio devices exist
    expect((await post("sid=a&language=ESP", pcm(4))).status).toBe(400);
    expect((await post("sid=a", Buffer.alloc(3))).status).toBe(400);
    expect((await post("sid=a")).status).toBe(400);                         // end=1 is the only end-of-phrase signal
    expect((await post("sid=a", pcm(4), { Origin: "http://evil.example" })).status).toBe(403);
  });
});

test.describe("live dictation", () => {
  for (const translate of [false, true])
  test(`appends each phrase as you pause, auto-detecting every phrase, skipping sound annotations (translate ${translate ? "on" : "off"})`, async () => {
    const { browser, page: live } = await launchWithFakeMic();
    const port = await freePort();
    const proc = await startServer(port, {}, {
      serveEntry: join(REPO, "tests", "stt_serve.py"), env: { STT_FAKE_FIRST: "(bell dings" } });
    const base = `http://127.0.0.1:${port}`;
    try {
      const { comment } = await (await fetch(`${base}/comments`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ units: [1, 1], text: "first" }),
      })).json();
      const urls = [];
      live.on("request", r => { if (new URL(r.url()).pathname.endsWith("/transcribe")) urls.push(r.url()); });
      await live.goto(base);
      await live.waitForSelector(".sentence");
      await live.locator("#marksBtn").click();
      await live.locator(`#marksList .comment-badge[data-thread-id="${comment.threadId}"]`).click();
      await expect(live.locator("#commentDialog")).toBeVisible();
      await live.locator("#marksClose").click();
      await live.locator("#commentText").fill("draft");

      if (translate) {
        const toggle = live.locator("#commentTranslate");
        await toggle.click();
        await expect(toggle).toHaveAttribute("aria-pressed", "true");
      }
      const mic = live.locator("#commentMic");
      await mic.click();
      // phrase 1 is a sound annotation (skipped); phrase 2 arrives while still recording
      await expect(live.locator("#commentText")).toHaveValue(
        new RegExp(`^draft fake ${translate ? "translation" : "transcript"} \\(\\d+ bytes\\)$`), { timeout: 15000 });
      await expect(mic).toHaveAttribute("aria-pressed", "true");
      expect(urls.length).toBe(2);
      // every phrase auto-detects: a forced language would translate other speech into it
      for (const u of urls) expect(u).not.toContain("language=");
      // translating is an explicit, visible opt-in, never implicit
      for (const u of urls) translate ? expect(u).toContain("task=translate") : expect(u).not.toContain("task=");
      await mic.click();
      await expect(mic).toHaveAttribute("aria-pressed", "false");
      await expect(live.locator("#commentThread")).not.toContainText("fake t");
    } finally {
      await browser.close(); proc.kill(); proc.cleanup?.();
    }
  });
});
