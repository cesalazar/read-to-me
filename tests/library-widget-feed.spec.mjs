// `library begin` and `library widget`: the Android widget's data.json.
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RTT = join(REPO, "scripts", "rtt.py");
const URL = "https://claude.ai/artifact/example";
const rtt = (...args) => execFileSync("python3", [RTT, ...args], { encoding: "utf8" });

const track = (id, title, extra = {}) => ({
  id, title, group: id, kind: "read", created: "2026-12-01T10:00:00+00:00",
  speed: 1, duration: 60, audio: `audio/${id}.mp3`, voice: "af_heart",
  voiceName: "Heart", lang: "en-us", cues: [], narration: "x".repeat(1670), ...extra,
});

function library() {
  const dir = mkdtempSync(join(tmpdir(), "rtt-feed-"));
  const tracks = [
    track("p1", "Book, part 1", { group: "book" }),
    track("p2", "Book, part 2", { group: "book", created: "2026-12-01T10:05:00+00:00" }),
    track("solo", "Solo", { created: "2026-12-03T10:00:00+00:00" }),
    track("solo2", "Solo", { variantOf: "solo", voice: "af_nicole", voiceName: "Nicole", created: "2026-12-03T11:00:00+00:00", duration: 90 }),
    track("solo3", "Solo", { variantOf: "solo", voice: "am_puck", voiceName: "Puck", created: "2026-12-03T12:00:00+00:00" }),
  ];
  const lib = join(dir, "lib");
  writeFileSync(join(dir, "tracks.json"), JSON.stringify({ version: 1, tracks }));
  rtt("library", "init", lib, "--from", join(dir, "tracks.json"));
  return { dir, lib };
}
const feed = (lib, dir, more = []) => {
  rtt("library", "widget", lib, "--url", URL, "--out", join(dir, "data.json"), ...more);
  return JSON.parse(readFileSync(join(dir, "data.json"), "utf8"));
};

test("ready recordings: newest first, parts joined, picked voice first", () => {
  const { dir, lib } = library();
  writeFileSync(join(dir, "playlist.json"), JSON.stringify({ pick: { solo: "solo2" } }));
  const d = feed(lib, dir, ["--playlist", join(dir, "playlist.json")]);
  expect(d.library).toBe(URL);
  expect(d.color).toBe("violet");
  expect(d.items.map(i => i.title)).toEqual(["Solo", "Book"]);
  expect(d.items[0]).toMatchObject({ state: "ready", voices: ["Nicole", "Heart", "Puck"], dur: 90, link: "g-solo" });
  expect(d.items[1]).toMatchObject({ parts: 2, dur: 120, link: "g-book" });
  expect(d.log.length).toBe(5);
});

test("a recording in progress leads, and each add moves it a part on", () => {
  const { dir, lib } = library();
  const parts = [1, 2].map(n => { const p = join(dir, `n${n}.md`); writeFileSync(p, "word ".repeat(800)); return p; });
  const begun = JSON.parse(rtt("library", "begin", lib, ...parts, "--title", "Long read", "--voice", "af_nicole"));
  expect(begun.parts).toBe(2);
  let d = feed(lib, dir);
  expect(d.items[0]).toMatchObject({ state: "recording", title: "Long read", voices: ["Nicole"], part: 1, parts: 2 });
  expect(d.items[0].end).toBeGreaterThan(d.items[0].partEnd);
  const progress = JSON.parse(readFileSync(join(lib, "progress.json"), "utf8"));
  progress.recordings[0].done = 1;   // as `library add --group` does after part 1
  writeFileSync(join(lib, "progress.json"), JSON.stringify(progress));
  d = feed(lib, dir);
  expect(d.items[0]).toMatchObject({ part: 2, parts: 2 });
});

test("waiting requests show only when the page's setting asks", () => {
  const { dir, lib } = library();
  writeFileSync(join(dir, "req.json"), JSON.stringify([{ data: { track: "p1", voice: "bf_emma", status: "pending" } }, { track: "solo", voice: "am_puck", status: "done" }]));
  writeFileSync(join(dir, "off.json"), JSON.stringify({ showWaiting: false, color: "teal" }));
  writeFileSync(join(dir, "on.json"), JSON.stringify({ data: { showWaiting: true, color: "nope" } }));
  let d = feed(lib, dir, ["--requests", join(dir, "req.json"), "--settings", join(dir, "off.json")]);
  expect(d.items.some(i => i.state === "waiting")).toBe(false);
  expect(d.color).toBe("teal");
  d = feed(lib, dir, ["--requests", join(dir, "req.json"), "--settings", join(dir, "on.json")]);
  expect(d.items.filter(i => i.state === "waiting")).toEqual([{ state: "waiting", title: "Book, part 1", voices: ["Emma"], variant: true }]);
  expect(d.color).toBe("violet");
});
