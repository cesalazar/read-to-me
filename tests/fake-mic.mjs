// Scripted microphone for Chromium: a WAV (tone, 1.5 s silence, tone, silence)
// fed through --use-file-for-fake-audio-capture, so dictation sees two phrases.
import { chromium } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function launchWithFakeMic() {
  const rate = 48000, tone = n => Array.from({ length: n }, (_, i) => Math.round(9000 * Math.sin(2 * Math.PI * 440 * i / rate)));
  const samples = [...tone(rate), ...new Array(rate * 1.5).fill(0), ...tone(rate), ...new Array(rate * 3).fill(0)];
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => data.writeInt16LE(v, i * 2));
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + data.length, 4); header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34); header.write("data", 36); header.writeUInt32LE(data.length, 40);
  const dir = mkdtempSync(join(tmpdir(), "rtt-fakemic-")), micFile = join(dir, "mic.wav");
  writeFileSync(micFile, Buffer.concat([header, data]));
  const browser = await chromium.launch({ args: [
    "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
    `--use-file-for-fake-audio-capture=${micFile}%noloop`] });
  const close = browser.close.bind(browser);          // closing the browser also removes the temp WAV
  browser.close = async () => { await close(); rmSync(dir, { recursive: true, force: true }); };
  const context = await browser.newContext({ permissions: ["microphone"] });
  return { browser, page: await context.newPage() };
}
