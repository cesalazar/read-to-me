// Voice send: a configurable phrase (default "okay, send") at the END of a
// dictated phrase submits the draft, minus the phrase. Matching is fuzzy
// because Whisper spells spoken phrases variably ("okey dokey", "okay sent").
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureFixture, startServer, freePort, REPO } from "./helpers.mjs";
import { launchWithFakeMic } from "./fake-mic.mjs";

test.beforeAll(async () => { await ensureFixture(); });

const CASES = [
  ["Looks good. Okay, send.", "okay, send", "Looks good"],
  ["OK send", "okay, send", ""],
  ["okay sent", "okay, send", ""],
  ["Fine. Okey dokey!", "oki-doki", "Fine"],
  ["Bitte senden. Okay, send.", "okay, send", "Bitte senden"],
  ["Listo. Vale, envía.", "vale, envía", "Listo"],
  ["I would say okay", "okay, send", null],
  ["okay, send it to them", "okay, send", null],
  ["Please sand", "okay, send", null],
  ["okay send", "", null],
  ["Which file do I send", "okay, send", null],
  ["hey send", "okay, send", null],
  ["Fine. Okeydokey!", "oki-doki", "Fine"],           // Whisper merging the phrase into one word
  ["then click on send", "okay, send", null],
  ["on send", "okay, send", null],
  ["or send", "okay, send", null],
  ["only send", "okay, send", null],
  ["one send", "okay, send", null],
  ["Okay, sound", "okay, send", null],
];

test("voiceSendMatch returns the text before a trailing send phrase, else null", async ({ page }) => {
  const port = await freePort();
  const proc = await startServer(port);
  try {
    await page.goto(`http://127.0.0.1:${port}`);
    await page.waitForSelector(".sentence");
    for (const [text, phrase, expected] of CASES)
      expect(await page.evaluate(([t, p]) => voiceSendMatch(t, p), [text, phrase]), `${text} | ${phrase}`).toBe(expected);
  } finally { proc.kill(); proc.cleanup?.(); }
});

test("dictation_send_phrase: default, update, empty disables, bad values rejected", async () => {
  const port = await freePort();
  const proc = await startServer(port);
  const base = `http://127.0.0.1:${port}`;
  const post = body => fetch(`${base}/settings`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(r => r.json());
  try {
    expect((await (await fetch(`${base}/settings`)).json()).dictation_send_phrase).toBe("okay, send");
    expect((await post({ dictation_send_phrase: "oki-doki" })).dictation_send_phrase).toBe("oki-doki");
    expect((await post({ dictation_send_phrase: "" })).dictation_send_phrase).toBe("");
    expect((await post({ dictation_send_phrase: 5 })).error).toBeTruthy();
    expect((await post({ dictation_send_phrase: "x".repeat(61) })).error).toBeTruthy();
  } finally { proc.kill(); proc.cleanup?.(); }
});

for (const [phrase, said, translate] of [
  [undefined, "Looks good. Okay, send."], ["oki-doki", "Looks good. Okey dokey."],
  [undefined, "(bell dings) Looks good. Okay, send."],   // a leading annotation must not swallow the speech
  ["vale, envía", "Looks good. Okay, send.", true]])     // →EN hands back English: the default phrase still sends
  test(`saying ${phrase ? `the custom phrase (${phrase})` : "the default phrase"}${translate ? " in translate mode" : ""}${said.startsWith("(") ? " after an annotation" : ""} sends the draft and releases the microphone`, async () => {
    const { browser, page } = await launchWithFakeMic();
    const port = await freePort();
    const proc = await startServer(port, phrase ? { dictation_send_phrase: phrase } : {}, {
      serveEntry: join(REPO, "tests", "stt_serve.py"), env: { STT_FAKE_TEXT: said } });
    const base = `http://127.0.0.1:${port}`;
    try {
      const { comment } = await (await fetch(`${base}/comments`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ units: [1, 1], text: "first" }) })).json();
      await page.goto(base);
      await page.waitForSelector(".sentence");
      await page.locator("#marksBtn").click();
      await page.locator(`#marksList .comment-badge[data-thread-id="${comment.threadId}"]`).click();
      await expect(page.locator("#commentDialog")).toBeVisible();
      await page.locator("#marksClose").click();

      if (translate) await page.locator("#commentTranslate").click();
      await page.locator("#commentMic").click();
      await expect(page.locator("#commentThread")).toContainText("Looks good", { timeout: 15000 });
      await expect(page.locator("#commentThread")).not.toContainText(/okay|okey/i);
      await expect(page.locator("#commentText")).toHaveValue("");
      await expect(page.locator("#commentMic")).toHaveAttribute("aria-pressed", "false");
    } finally { await browser.close(); proc.kill(); proc.cleanup?.(); }
  });

test("config set keeps dictation_send_phrase as text; none turns it off", () => {
  const env = { ...process.env, RTT_CONFIG: join(mkdtempSync(join(tmpdir(), "rtt-cfg-")), "c.json") };
  const rtt = (...a) => execFileSync("python3", [join(REPO, "scripts", "rtt.py"), "config", ...a], { env, encoding: "utf8" }).trim();
  rtt("set", "dictation_send_phrase", "false");
  expect(rtt("get", "dictation_send_phrase")).toBe('"false"');            // not coerced to a boolean
  rtt("set", "dictation_send_phrase", "none");
  expect(rtt("get", "dictation_send_phrase")).toBe('""');                 // disabled, not "reset to default"
  rtt("set", "dictation_send_phrase", "oki-doki");
  expect(rtt("get", "dictation_send_phrase")).toBe('"oki-doki"');
  expect(() => execFileSync("python3", [join(REPO, "scripts", "rtt.py"), "config", "set", "dictation_send_phrase", "x".repeat(61)],
    { env, stdio: "pipe" })).toThrow();
});
