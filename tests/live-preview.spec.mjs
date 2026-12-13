// Live preview while dictating: audio streams to POST /transcribe/stream and
// its provisional text shows in #commentLive until Whisper's final lands in
// the draft. The streaming model and Whisper are fakes (tests/stt_serve.py);
// the page, VAD, chunking and server route are real.
import { test, expect } from "@playwright/test";
import { ensureFixture } from "./helpers.mjs";
import { dictate } from "./dictate.mjs";

test.beforeAll(async () => { await ensureFixture(); });

test("shows provisional text while speaking, then Whisper's final replaces it", async () => {
  const { browser, page, proc, streamPosts } = await dictate({ STT_FAKE_DELAY: "2" });
  try {
    const live = page.locator("#commentLive");
    await expect(live).toBeVisible({ timeout: 10000 });
    await expect(live).toHaveText(/^… live \d+ bytes @48000 auto$/);        // whitespace normalized, rate sent
    await expect(page.locator("#commentText")).toHaveValue(/^draft fake transcript \(\d+ bytes\) fake transcript \(\d+ bytes\)$/, { timeout: 20000 });
    await expect(live).toBeHidden();
    expect(streamPosts.length).toBeGreaterThan(4);                          // ~200 ms chunks plus two end calls
    expect(streamPosts.filter(u => u.includes("end=1"))).toHaveLength(2);   // one per phrase
  } finally {
    await browser.close(); proc.kill(); proc.cleanup?.();
  }
});

test("dictation still works when the live model is not installed", async () => {
  const { browser, page, proc, streamPosts } = await dictate({ STT_LIVE_OFF: "1" });
  try {
    await expect(page.locator("#commentText")).toHaveValue(/^draft fake transcript \(\d+ bytes\) fake transcript \(\d+ bytes\)$/, { timeout: 15000 });
    await expect(page.locator("#commentLive")).toBeHidden();
    expect(streamPosts.length).toBe(0);                                     // /dictation said no live model: never tried
  } finally {
    await browser.close(); proc.kill(); proc.cleanup?.();
  }
});

test("before speech-to-text is installed, the mic explains how to get it and never opens the microphone", async () => {
  const init = () => {                                      // count microphone requests
    window.__micRequests = 0;
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (...a) => { window.__micRequests++; return real(...a); };
  };
  const { browser, page: p, proc, base } = await dictate({ STT_OFF: "1" }, { init, start: false });
  try {
    expect(await (await fetch(`${base}/dictation`)).json()).toEqual({ available: false, live: true });
    await expect(p.locator("#commentMic")).toBeVisible();
    await expect(p.locator("#commentTranslate")).toBeHidden();
    await p.locator("#commentMic").click();
    await expect(p.locator("#commentStatus")).toHaveText(/Ask your agent to install dictation/);
    await expect(p.locator("#commentMic")).toHaveAttribute("aria-pressed", "false");
    expect(await p.evaluate(() => window.__micRequests)).toBe(0);
  } finally {
    await browser.close(); proc.kill(); proc.cleanup?.();
  }
});
