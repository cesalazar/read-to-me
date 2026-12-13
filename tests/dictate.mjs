// Opens a comment dialog on a real server with the fake STT engines and a
// scripted microphone, then (by default) starts dictating. Callers close with
// `await browser.close(); proc.kill(); proc.cleanup?.()`.
import { expect } from "@playwright/test";
import { join } from "node:path";
import { startServer, freePort, REPO } from "./helpers.mjs";
import { launchWithFakeMic } from "./fake-mic.mjs";

export async function dictate(env = {}, { init, start = true } = {}) {
  const { browser, page } = await launchWithFakeMic();
  const port = await freePort();
  const proc = await startServer(port, {}, { serveEntry: join(REPO, "tests", "stt_serve.py"), env });
  const base = `http://127.0.0.1:${port}`;
  const { comment } = await (await fetch(`${base}/comments`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ units: [1, 1], text: "first" }) })).json();
  const streamPosts = [];
  page.on("request", r => { if (new URL(r.url()).pathname.endsWith("/transcribe/stream")) streamPosts.push(r.url()); });
  if (init) await page.addInitScript(init);
  await page.goto(base);
  await page.waitForSelector(".sentence");
  await page.locator("#marksBtn").click();
  await page.locator(`#marksList .comment-badge[data-thread-id="${comment.threadId}"]`).click();
  await expect(page.locator("#commentDialog")).toBeVisible();
  await page.locator("#marksClose").click();
  await page.locator("#commentText").fill("draft");
  if (start) await page.locator("#commentMic").click();
  return { browser, page, proc, streamPosts, base };
}
