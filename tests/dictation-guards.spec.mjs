// Dictation edge cases found by review: double-clicking the mic, a failed mic
// start, manual Send while a phrase is still transcribing, and the
// "nothing to send" note staying visible.
import { test, expect } from "@playwright/test";
import { ensureFixture } from "./helpers.mjs";
import { dictate } from "./dictate.mjs";

test.beforeAll(async () => { await ensureFixture(); });

const trackGetUserMedia = () => {
  const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  window.__streams = [];
  navigator.mediaDevices.getUserMedia = async (c) => { const s = await gum(c); window.__streams.push(s); return s; };
};

test("a double-click starts one dictation session, and one click stops it", async () => {
  const { browser, page, proc } = await dictate({}, { init: trackGetUserMedia, start: false });
  try {
    const mic = page.locator("#commentMic");
    await mic.dblclick();
    await expect(mic).toHaveAttribute("aria-pressed", "true");
    expect(await page.evaluate(() => window.__streams.length)).toBe(1);
    await mic.click();
    await expect(mic).toHaveAttribute("aria-pressed", "false");
    expect(await page.evaluate(() => window.__streams.every((s) => s.getTracks().every((t) => t.readyState === "ended")))).toBe(true);
  } finally { await browser.close(); proc.kill(); proc.cleanup?.(); }
});

test("a mic start that fails partway releases the microphone", async () => {
  const init = () => {
    const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.__streams = [];
    navigator.mediaDevices.getUserMedia = async (c) => { const s = await gum(c); window.__streams.push(s); return s; };
    AudioWorklet.prototype.addModule = () => Promise.reject(new Error("worklet blocked"));
  };
  const { browser, page, proc } = await dictate({}, { init, start: false });
  try {
    await page.locator("#commentMic").click();
    await expect(page.locator("#commentStatus")).toContainText("Microphone unavailable");
    expect(await page.evaluate(() => window.__streams.length)).toBe(1);
    expect(await page.evaluate(() => window.__streams.every((s) => s.getTracks().every((t) => t.readyState === "ended")))).toBe(true);
  } finally { await browser.close(); proc.kill(); proc.cleanup?.(); }
});

test("Send while dictating waits for the phrase still being transcribed", async () => {
  const { browser, page, proc } = await dictate({ STT_FAKE_DELAY: "2" });
  try {
    const posted = page.waitForRequest((r) => r.method() === "POST" && new URL(r.url()).pathname.endsWith("/comments"));
    await page.waitForTimeout(2300);                    // phrase 1 cut at ~1.7 s, Whisper (fake) answers at ~3.7 s
    await page.locator("#commentSend").click();
    expect(JSON.parse((await posted).postData()).text).toMatch(/^draft fake transcript \(\d+ bytes\)$/);
    await expect(page.locator("#commentMic")).toHaveAttribute("aria-pressed", "false");
  } finally { await browser.close(); proc.kill(); proc.cleanup?.(); }
});

test("saying the send phrase with an empty draft keeps its note visible", async () => {
  const { browser, page, proc } = await dictate({ STT_FAKE_TEXT: "Okay, send." }, { start: false });
  try {
    await page.locator("#commentText").fill("");
    await page.locator("#commentMic").click();
    await expect(page.locator("#commentStatus")).toHaveText("Nothing to send yet.", { timeout: 10000 });
    await page.waitForTimeout(600);                     // used to be replaced by "Listening…" at once
    await expect(page.locator("#commentStatus")).toHaveText("Nothing to send yet.");
    await expect(page.locator("#commentMic")).toHaveAttribute("aria-pressed", "true");
  } finally { await browser.close(); proc.kill(); proc.cleanup?.(); }
});

const commentPosts = (page) => {
  const posts = [];
  page.on("request", (r) => { if (r.method() === "POST" && new URL(r.url()).pathname.endsWith("/comments")) posts.push(r.postData()); });
  return posts;
};

test("stopping the mic then pressing Send twice posts once, with the phrase still transcribing", async () => {
  const { browser, page, proc } = await dictate({ STT_FAKE_DELAY: "2" });
  try {
    const posts = commentPosts(page);
    await page.waitForTimeout(2300);                    // phrase 1 is in Whisper until ~3.7 s
    await page.locator("#commentMic").click();
    await page.locator("#commentSend").click();
    await page.locator("#commentComposer").evaluate((f) => { f.requestSubmit(); f.requestSubmit(); });
    await expect.poll(() => posts.length, { timeout: 10000 }).toBe(1);
    await page.waitForTimeout(500);
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0]).text).toMatch(/^draft fake transcript \(\d+ bytes\)$/);
  } finally { await browser.close(); proc.kill(); proc.cleanup?.(); }
});

test("Send does not post when the last phrase failed to transcribe", async () => {
  const { browser, page, proc } = await dictate({ STT_FAKE_FAIL: "1" });
  try {
    const posts = commentPosts(page);
    await page.waitForTimeout(2300);
    await page.locator("#commentSend").click();
    await expect(page.locator("#commentStatus")).toContainText("Dictation failed: engine boom");
    await page.waitForTimeout(500);
    expect(posts).toHaveLength(0);
    await expect(page.locator("#commentText")).toHaveValue("draft");
    await expect(page.locator("#commentStatus")).toContainText("Dictation failed");
    await expect(page.locator("#commentSend")).toBeEnabled();
    await page.locator("#commentSend").click();                         // acknowledged: the second Send posts the draft
    await expect.poll(() => posts.length).toBe(1);
    expect(JSON.parse(posts[0]).text).toBe("draft");
  } finally { await browser.close(); proc.kill(); proc.cleanup?.(); }
});

test("closing the dialog while the mic is still starting releases the microphone", async () => {
  const init = () => {
    const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.__streams = [];
    navigator.mediaDevices.getUserMedia = async (c) => {
      const s = await gum(c); window.__streams.push(s);
      await new Promise((r) => setTimeout(r, 1500));    // the first-use permission prompt
      return s;
    };
  };
  const { browser, page, proc } = await dictate({}, { init, start: false });
  try {
    await page.locator("#commentMic").click();
    await page.locator("#commentClose").click();
    await expect(page.locator("#commentDialog")).not.toHaveClass(/open/);
    await expect.poll(() => page.evaluate(() => window.__streams.length > 0 &&
      window.__streams.every((s) => s.getTracks().every((t) => t.readyState === "ended"))), { timeout: 8000 }).toBe(true);
    await expect(page.locator("#commentMic")).toHaveAttribute("aria-pressed", "false");
  } finally { await browser.close(); proc.kill(); proc.cleanup?.(); }
});

const otherThread = (page) => page.evaluate(() => openCommentThread(threadIdFor(sessionId, [2, 2]), [2, 2]));

test("switching threads while Send waits for a phrase does not post to the new thread", async () => {
  const { browser, page, proc } = await dictate({ STT_FAKE_DELAY: "2" });
  try {
    const posts = commentPosts(page);
    await page.waitForTimeout(2300);                    // phrase 1 is in Whisper until ~3.7 s
    await page.locator("#commentSend").click();         // waits for it
    await expect(page.locator("#commentMic")).toBeDisabled();   // no new session while a Send is in flight
    await otherThread(page);
    await expect(page.locator("#commentSend")).toBeEnabled({ timeout: 500 });  // not held until the old answer lands
    await expect(page.locator("#commentMic")).toBeEnabled({ timeout: 500 });
    await page.waitForTimeout(3500);
    expect(posts).toHaveLength(0);
    await expect(page.locator("#commentSend")).toBeEnabled();
  } finally { await browser.close(); proc.kill(); proc.cleanup?.(); }
});

test("an earlier failed phrase still blocks the first Send after its error scrolled away", async () => {
  const { browser, page, proc } = await dictate({ STT_FAKE_FAIL_FIRST: "1" });
  try {
    const posts = commentPosts(page);
    await page.waitForTimeout(5500);                    // phrase 2 transcribed; its status replaced the error
    await expect(page.locator("#commentText")).toHaveValue(/^draft fake transcript/);
    await page.locator("#commentSend").click();
    await expect(page.locator("#commentStatus")).toContainText("Dictation failed: engine boom. Press Send again");
    expect(posts).toHaveLength(0);
    await page.locator("#commentSend").click();
    await expect.poll(() => posts.length).toBe(1);
  } finally { await browser.close(); proc.kill(); proc.cleanup?.(); }
});

test("Send waits for every draining session, not only the latest one", async () => {
  const { browser, page, proc } = await dictate({ STT_FAKE_DELAY: "2" });
  try {
    const posts = commentPosts(page);
    const mic = page.locator("#commentMic");
    await page.waitForTimeout(2300);
    await mic.click();                                  // session A stops, its phrase is still in Whisper
    await mic.click();                                  // session B starts...
    await expect(mic).toHaveAttribute("aria-pressed", "true");
    await mic.click();                                  // ...and stops with nothing to transcribe
    await expect(mic).toHaveAttribute("aria-pressed", "false");
    await page.locator("#commentSend").click();
    await expect.poll(() => posts.length, { timeout: 10000 }).toBe(1);
    expect(JSON.parse(posts[0]).text).toMatch(/^draft fake transcript/);
  } finally { await browser.close(); proc.kill(); proc.cleanup?.(); }
});

test("switching threads cancels a stopped session still draining", async () => {
  const { browser, page, proc } = await dictate({ STT_FAKE_DELAY: "2", STT_FAKE_FAIL: "1" });
  try {
    await page.waitForTimeout(2300);
    await page.locator("#commentMic").click();          // stopped, phrase still in Whisper (fails at ~3.7 s)
    await otherThread(page);
    await page.waitForTimeout(3000);
    await expect(page.locator("#commentStatus")).not.toContainText("Dictation failed");
  } finally { await browser.close(); proc.kill(); proc.cleanup?.(); }
});

test("a voice send phrase heard while a Send is in flight is ignored, not marked sent", async () => {
  const { browser, page, proc } = await dictate({}, { start: false });
  try {
    const sent = await page.evaluate(() => {
      threadPending = true;
      const session = {};
      voiceSend(session);
      threadPending = false;
      return session.sent ?? null;
    });
    expect(sent).toBeNull();
  } finally { await browser.close(); proc.kill(); proc.cleanup?.(); }
});
