// Voice-switch player regression: switching voice must not reload the page.
// The player POSTs reprocess {voice, start_chunk} (start_chunk from the
// playhead), keeps playing the current voice, shows a switching pill driven
// by manifest.pending, and soft-swaps at the first sentence boundary that is
// ready in the new voice (POST activate + seek in the new timeline, never
// pausing, never rewinding). Saved voices switch instantly via activate with
// the position mapped by unitIndex. Runs against a self-contained mock
// (tests/voice-switch-serve.py) implementing the pinned server contract;
// no real synthesis, no rtt.py.
import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort } from "./helpers.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = ROOT.endsWith("tests") ? resolve(ROOT, "..") : ROOT;
const SERVE = join(REPO, "tests", "voice-switch-serve.py");
const SID = "voice-switch-fixture";

async function startMock() {
  const port = freePort();
  const proc = spawn("python3", [SERVE, "--port", String(port)],
    { stdio: ["ignore", "pipe", "pipe"] });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${base}/session`);
      if (r.ok) return { proc, base };
    } catch (_) { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  proc.kill();
  throw new Error("voice-switch mock did not start");
}

async function control(base, patch) {
  const r = await fetch(`${base}/_control`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  expect(r.ok).toBe(true);
}

async function requests(base) {
  return (await fetch(`${base}/_requests`)).json();
}

async function openPlayer(page, base) {
  await page.goto(`${base}/session/${SID}/`);
  await expect(page.locator("#startOverlay")).toBeVisible();
}

async function startPlayback(page) {
  await page.locator("#startOverlay").click();
  await expect.poll(() =>
    page.locator("#video").evaluate(v => v.currentSrc)).toContain("chunk_1.wav");
}

async function openLanguage(page, label) {
  await page.locator("#cogBtn").click();
  await page.locator("#mVoice").click();
  const row = page.locator("#voiceList .langrow", { hasText: label });
  await expect(row).toBeVisible();
  await row.click();
}

// The swap lands when the old chunk ends. A test that froze the playhead
// (paused, intent cleared) drives that boundary itself, once the manifest
// has flipped to the new voice.
async function finishOldChunk(page, voiceId) {
  await page.waitForFunction(v => manifest && manifest.voice === v, voiceId);
  await page.evaluate(() => { video.currentTime = video.duration; });
}

async function pickVoice(page, voiceId) {
  const row = page.locator(`#voiceList .v[data-id="${voiceId}"]`);
  await expect(row).toBeVisible();
  await row.click();
  return row;
}

test("confirm dialog tells the truth: existing audio is kept", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    await openLanguage(page, "English (US)");
    await pickVoice(page, "af_bella");
    await expect(page.locator("#dialogWrap")).toBeVisible();
    const body = await page.locator("#dlgBody").textContent();
    expect(body).toContain("keeps the audio");
    expect(body).toContain("sentence boundary");
    expect(body).not.toContain("from scratch");
    expect(body).not.toContain("discarded");
  } finally {
    proc.kill();
  }
});

test("switching pill renders pending progress and Revert posts cancel", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    await openLanguage(page, "English (US)");
    await pickVoice(page, "af_bella");
    await page.locator("#dlgGo").click();

    const pill = page.locator("#switchPill");
    await expect(pill).toBeVisible();
    await expect(page.locator("#switchLabel"))
      .toContainText("Switching to Bella");
    const reprocess = (await requests(base))
      .find(r => r.path.endsWith("/reprocess"));
    expect(reprocess.body.voice).toBe("af_bella");
    expect(reprocess.body.start_chunk).toBe(1);

    // refillable progress bar driven by pending.done/pending.total (4 chunks)
    await control(base, { done: 1 });
    await expect(page.locator("#switchProgressBar"))
      .toHaveCSS("width", /\d+px/);
    await expect.poll(() =>
      page.locator("#switchProgressBar").evaluate(el => el.style.width))
      .toBe("25%");

    await page.locator("#switchRevert").click();
    await expect(pill).toBeHidden();
    const cancel = (await requests(base))
      .find(r => r.path.endsWith("/reprocess/cancel"));
    expect(cancel).toBeTruthy();
    const manifest = await (await fetch(`${base}/session/${SID}/manifest.json`)).json();
    expect(manifest.pending).toBeNull();
  } finally {
    proc.kill();
  }
});

test("pending error surfaces Retry; Retry re-posts the same reprocess", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    await openLanguage(page, "English (US)");
    await pickVoice(page, "af_bella");
    await page.locator("#dlgGo").click();
    await expect(page.locator("#switchPill")).toBeVisible();

    await control(base, { error: "synth exploded" });
    await expect(page.locator("#switchLabel"))
      .toContainText("Voice switch failed: synth exploded");
    await expect(page.locator("#switchRetry")).toBeVisible();
    await expect(page.locator("#switchRevert")).toBeVisible();

    await page.locator("#switchRetry").click();
    await expect(page.locator("#switchLabel"))
      .toContainText("Switching to Bella");
    const reprocesses = (await requests(base))
      .filter(r => r.path.endsWith("/reprocess"));
    expect(reprocesses.length).toBe(2);
    expect(reprocesses[1].body).toEqual(reprocesses[0].body);
  } finally {
    proc.kill();
  }
});

test("soft swap at the first ready boundary: no reload, forward-only time, no pause", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    // hold the playhead early in chunk 1: the boundary swap (chunk 2 at 5s)
    // then has a wide margin before the old chunk could advance past it,
    // however slow the flip is under load
    await page.evaluate(() => seekGlobal(1));
    await page.waitForFunction(() =>
      (video.currentSrc || "").includes("chunk_1.wav") && !video.seeking);
    // survives only if the page never reloads; the sampler runs in-page on
    // a timer, so it records every 100ms even when Playwright's evaluate
    // queue is backed up under parallel load
    await page.evaluate(() => {
      window.__sw = { samples: [] };
      window.__sw.timer = setInterval(() => {
        window.__sw.samples.push({
          t: globalTime(), paused: video.paused,
          src: (video.currentSrc || "").split("/audio/").pop(),
        });
      }, 100);
    });

    await openLanguage(page, "English (US)");
    await pickVoice(page, "af_bella");
    await page.locator("#dlgGo").click();
    await expect(page.locator("#switchPill")).toBeVisible();

    // chunk 2 not ready yet (cov = 1 + 1 - 1 = 1 < bt 2): no swap
    await control(base, { done: 1 });
    await page.waitForTimeout(1200);
    expect(await page.locator("#video").evaluate(v => v.currentSrc))
      .toContain("chunk_1.wav");

    // chunk 2 ready but only 5s of audio past the boundary: the look-ahead
    // gate keeps the old voice playing (15s required, or completion)
    await control(base, { done: 2 });
    await page.waitForTimeout(1200);
    expect(await page.locator("#video").evaluate(v => v.currentSrc))
      .toContain("chunk_1.wav");
    expect((await requests(base)).filter(r => r.path.endsWith("/activate")))
      .toHaveLength(0);

    // window complete (done 4/4): gate passes, swap lands at the chunk-2
    // boundary in the new voice
    await control(base, { done: 4 });
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc),
      { timeout: 15000 }).toContain("voices/af_bella/chunk_2.wav");
    await expect(page.locator("#switchPill")).toBeHidden();

    // no reload happened (a reload would wipe window.__sw)
    const samples = await page.evaluate(() => {
      clearInterval(window.__sw.timer);
      return window.__sw.samples;
    });
    expect(samples.length).toBeGreaterThan(5);
    // forward-only continuity: the mapped position never moves backward
    // within a voice. (At the swap itself the clock moves onto the new
    // voice's own timeline: its chunk 2 starts at 5s, the old voice's at 6s.)
    for (let i = 1; i < samples.length; i++)
      if (samples[i].src === samples[i - 1].src)
        expect(samples[i].t).toBeGreaterThanOrEqual(samples[i - 1].t - 0.05);
    // the swap landed at the new voice's chunk-2 boundary (offset 5s):
    // judge the FIRST sample that observed the new src (<=100ms after the
    // seek applied, regardless of how backed-up the test's evaluates are),
    // not a later one — the clock keeps running after the swap
    const firstNew = samples.findIndex(s => (s.src || "").includes("af_bella"));
    expect(firstNew).toBeGreaterThan(0);
    expect(samples[firstNew].t).toBeGreaterThanOrEqual(4.5);
    expect(samples[firstNew].t).toBeLessThan(6.5);
    // playback never intentionally paused: it is playing after the swap
    await expect.poll(() =>
      page.locator("#video").evaluate(v => !v.paused), { timeout: 15000 })
      .toBe(true);
  } finally {
    proc.kill();
  }
});

test("archive hit: saved voice activates instantly and maps position by unitIndex", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    // land inside unit 0 (cue 0..3s of chunk 1) and freeze the clock, so
    // the expected mapping is exact: unit 0 frac = t0/3, and in bf_emma
    // unit 0 spans 0..1s -> mapped == t0/3. Clear playbackIntent too, so
    // nothing (remap autoplay, preview resume) can restart the clock
    // between the freeze and the remap.
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentTime)).toBeGreaterThan(0.9);
    await page.evaluate(() => { playbackIntent = false; video.pause(); });
    const t0 = await page.evaluate(() => video.currentTime);
    expect(t0).toBeLessThan(3);  // still inside unit 0

    await openLanguage(page, "English (GB)");
    const row = page.locator('#voiceList .v[data-id="bf_emma"]');
    await expect(row).toBeVisible();
    await expect(row.locator(".vsaved")).toBeVisible();  // saved mark renders
    await row.click();
    // no confirmation for saved voices; activate fires immediately
    await expect(page.locator("#dialogWrap")).toBeHidden();
    // the only seek after this point is the remap's unit-mapped seek —
    // playback may briefly start from 0 before loadedmetadata applies it,
    // so wait for the seeked event rather than a raw clock threshold
    await page.evaluate(() => {
      window.__seeked = 0;
      video.addEventListener("seeked", () => window.__seeked++);
    });

    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc),
      { timeout: 10000 }).toContain("voices/bf_emma/chunk_1.wav");
    await expect.poll(() => page.evaluate(() => window.__seeked))
      .toBeGreaterThan(0);
    const activate = (await requests(base))
      .find(r => r.path.endsWith("/activate"));
    expect(activate.body.voice).toBe("bf_emma");
    // unitIndex mapping: cue start + the proportional offset (never raw
    // seconds across voices) — freeze and read in ONE evaluate (pausing in
    // a separate evaluate lets the resumed clock drift between the two)
    const probe = await page.evaluate(() => {
      video.pause();
      return { ct: video.currentTime, gt: globalTime() };
    });
    expect(Math.abs(probe.gt - t0 / 3),
      JSON.stringify({ t0, probe })).toBeLessThan(0.05);
    // per-language memory persisted
    await expect.poll(async () =>
      (await (await fetch(`${base}/settings`)).json()).voice_prefs["en-GB"]
    ).toBe("bf_emma");
  } finally {
    proc.kill();
  }
});

test("language layer lists voices and remembers the pick per language", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    await page.locator("#cogBtn").click();
    await page.locator("#mVoice").click();
    // language rows, no voice rows before drilling in
    await expect(page.locator("#voiceList .langrow", { hasText: "English (US)" })).toBeVisible();
    await expect(page.locator("#voiceList .langrow", { hasText: "English (GB)" })).toBeVisible();
    await expect(page.locator("#voiceList .v[data-id]")).toHaveCount(0);

    await page.locator("#voiceList .langrow", { hasText: "English (US)" }).click();
    const heart = page.locator('#voiceList .v[data-id="af_heart"]');
    await expect(heart).toBeVisible();
    await expect(heart).toHaveClass(/current/);
    const bella = page.locator('#voiceList .v[data-id="af_bella"]');
    await expect(bella).toBeVisible();
    await expect(bella.locator(".vsaved")).toHaveCount(0);

    await bella.click();
    await page.locator("#dlgGo").click();
    await expect(page.locator("#switchPill")).toBeVisible();
    await expect.poll(async () =>
      (await (await fetch(`${base}/settings`)).json()).voice_prefs["en-US"]
    ).toBe("af_bella");

    // reopening the language highlights the remembered voice
    await page.locator("#switchRevert").click();
    await expect(page.locator("#switchPill")).toBeHidden();
    await page.locator("#cogBtn").click();
    await page.locator("#mVoice").click();
    await page.locator("#voiceList .langrow", { hasText: "English (US)" }).click();
    await expect(page.locator('#voiceList .v[data-id="af_bella"]'))
      .toHaveClass(/pref/);
  } finally {
    proc.kill();
  }
});

// Fix A regression: after the flip, the server backfills the chunks BEFORE
// the priority window as positional inserts into the root manifest (rtt.py
// watch() mirrors the per-voice manifest every 250ms). Each insert shifts
// the raw chunkOffsets of the playing chunk; globalTime must hold steady
// (never jump backward) and the highlighted unit must stay the one whose
// cue contains the media time.
test("backfill churn: globalTime stays monotonic across positional inserts", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    // land inside chunk 3 (10..14s) so the switch's priority window is
    // chunks 3..4 and the first ready boundary ahead is chunk 4's
    await page.evaluate(() => seekGlobal(10.5));
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc)).toContain("chunk_3.wav");

    await openLanguage(page, "English (US)");
    await pickVoice(page, "af_bella");
    await page.locator("#dlgGo").click();
    await expect(page.locator("#switchPill")).toBeVisible();

    // whole priority window ready (start_chunk 3, done 2 -> cov 4): the
    // boundary-ahead rule fires (14s boundary is the first ahead of the
    // 10.5s playhead) and the flip lands on chunk 4 of the new voice; the
    // served manifest is then only the window [3, 4]
    await control(base, { done: 2 });
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc),
      { timeout: 10000 }).toContain("voices/af_bella/chunk_4.wav");
    await expect(page.locator("#switchPill")).toBeHidden();

    // sample only AFTER the swap: the swap seek itself repositions by
    // design; the regression is what happens DURING backfill inserts
    await page.evaluate(() => {
      window.__churn = { samples: [], timer: setInterval(() => {
        const loaded = (video.currentSrc || "").split("/audio/").pop();
        const cur = manifest && manifest.chunks[currentIndex];
        const cue = cues.find(c => c.unitIndex ===
          (sentenceEls.findIndex(el => el.classList.contains("active"))));
        window.__churn.samples.push({
          g: globalTime(),
          // the active cue must belong to the actually-playing chunk
          unitInChunk: !cue || !cur ? true
            : cur.file === loaded && cue.start >= (anchorStart ?? 0) - 0.01
              && cue.start < (anchorStart ?? 0) + video.duration + 0.01,
        });
      }, 50) };
    });

    // backfill inserts land one at a time BEFORE the playing chunk
    await page.waitForTimeout(1200);
    await control(base, { backfill: 1 });
    await page.waitForTimeout(1500);
    await control(base, { backfill: 2 });
    await page.waitForTimeout(1500);

    const samples = await page.evaluate(() => {
      clearInterval(window.__churn.timer);
      return window.__churn.samples;
    });
    expect(samples.length).toBeGreaterThan(20);
    for (let i = 1; i < samples.length; i++)
      expect(samples[i].g).toBeGreaterThanOrEqual(samples[i - 1].g - 0.05);
    // while playing the new voice, the highlight never regresses to a unit
    // of an inserted (not playing) chunk
    for (const s of samples) expect(s.unitInChunk).toBe(true);
  } finally {
    proc.kill();
  }
});

// Fix D regression (real-server shape): chunk files are zero-padded
// (chunk_0007.wav) and a mid-document switch serves ONLY the priority
// window [start_chunk..N] after the flip, whose raw offsets start at 0.
// The boundary swap must resolve the chunk by its numeric index (not the
// old "chunk_" + bt + "." substring, which never matched padded names) and
// anchor the clock at the pre-flip timeline's offset of the same text
// boundary — landing at the playhead equivalent, never a whole window
// (≈ the page-load resume position) behind it.
test("windowed swap lands at the playhead equivalent with real-server chunk naming", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    // zero-padded file names, exactly like rtt.py writes them; wait for
    // the re-polled manifest to carry them before seeking by file name
    await control(base, { padded: true });
    await page.waitForFunction(() => manifest && manifest.chunks.length &&
      manifest.chunks[0].file.includes("chunk_0001.wav"));
    // freeze the playhead inside chunk 3 (10..14s of af_heart): the swap
    // then races neither the trailing window nor a running clock
    await page.evaluate(() => { seekGlobal(10.5); video.pause(); });
    await page.waitForFunction(() =>
      (video.currentSrc || "").includes("chunk_0003.wav") && !video.seeking);

    await openLanguage(page, "English (US)");
    await pickVoice(page, "af_bella");
    await page.locator("#dlgGo").click();
    const reprocess = (await requests(base))
      .find(r => r.path.endsWith("/reprocess"));
    expect(reprocess.body.start_chunk).toBe(3);

    // cov = 3 + 2 - 1 = 4: the chunk-4 boundary is the first ready
    // boundary ahead of the 10.5s playhead — activate fires and the served
    // manifest flips to the window [chunk_0003, chunk_0004] whose raw
    // offsets are [0, 5]
    await control(base, { done: 2 });
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc),
      { timeout: 15000 }).toContain("voices/af_bella/chunk_0004.wav");
    await expect(page.locator("#switchPill")).toBeHidden();

    // the swap deterministically RESUMED playback (single tryPlay can be
    // silently rejected while the chunk loads)
    await expect.poll(() =>
      page.locator("#video").evaluate(v => !v.paused), { timeout: 5000 })
      .toBe(true);

    // position: freeze + read in ONE evaluate. gt - ct is exactly the
    // held anchor: it must sit at the pre-flip chunk-4 boundary (14s on
    // the old timeline), never the window-raw offset (5s — a whole window,
    // ≈ the resume position, behind the playhead)
    const probe = await page.evaluate(() => {
      video.pause();
      return { gt: globalTime(), ct: video.currentTime };
    });
    expect(Math.abs(probe.gt - probe.ct - 14)).toBeLessThan(2);
    expect(probe.gt - probe.ct).toBeGreaterThan(10.5);

    // highlight/audio agreement: the active unit's cue belongs to the
    // actually-playing chunk on the anchored timeline
    const unitCheck = await page.evaluate(() => {
      const loaded = (video.currentSrc || "").split("/audio/").pop();
      const cur = manifest && manifest.chunks[currentIndex];
      const cue = cues.find(c => c.unitIndex ===
        sentenceEls.findIndex(el => el.classList.contains("active")));
      return !cue || !cur ? true
        : cur.file === loaded && cue.start >= (anchorStart ?? 0) - 0.01
          && cue.start < (anchorStart ?? 0) + video.duration + 0.01;
    });
    expect(unitCheck).toBe(true);
  } finally {
    proc.kill();
  }
});

// Round-3 regression, shape 1 — look-ahead gate: the flip must not fire at
// the first ready chunk with no runway; the old voice keeps playing until
// the new voice has >= 15s of ready audio from the swap boundary on (or is
// complete), so post-flip playback never starves between chunks.
test("lookahead gate: old voice keeps playing until 15s past the boundary is ready", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    // early in chunk 1 of af_heart (0..6s); freeze the playhead once the
    // manifest settles (loadedmetadata re-asserts playback, and the resume
    // timers don't consult playbackIntent — clearing it keeps the clock
    // frozen). The old voice only has chunks 1..4 to estimate the gate
    // from, so the boundary at bt 2 keeps [2..cov] fully estimable.
    await page.evaluate(() => seekGlobal(1));
    await page.waitForFunction(() =>
      (video.currentSrc || "").includes("chunk_1.wav") && !video.seeking);
    await page.waitForTimeout(400);
    await page.evaluate(() => { playbackIntent = false; video.pause(); });

    await openLanguage(page, "English (US)");
    await pickVoice(page, "af_nicole");
    await page.locator("#dlgGo").click();
    const reprocess = (await requests(base))
      .find(r => r.path.endsWith("/reprocess"));
    expect(reprocess.body.start_chunk).toBe(1);

    // boundary bt = 2 (loaded chunk 1 + 1). Not-ready and short-runway
    // steps keep the old voice playing; no activate before the gate opens
    await control(base, { done: 1 });   // cov 1 < bt: not even ready
    await page.waitForTimeout(1200);
    expect(await page.locator("#video").evaluate(v => v.currentSrc))
      .toContain("chunk_1.wav");
    await control(base, { done: 2 });   // cov 2: [2..2] = 1 chunk
    await page.waitForTimeout(1200);
    expect(await page.locator("#video").evaluate(v => v.currentSrc))
      .toContain("chunk_1.wav");
    await control(base, { done: 3 });   // cov 3: [2..3] = 2 chunks < 3
    await page.waitForTimeout(1200);
    expect(await page.locator("#video").evaluate(v => v.currentSrc))
      .toContain("chunk_1.wav");
    expect((await requests(base))
      .filter(r => r.path.endsWith("/activate") && r.body.voice === "af_nicole"))
      .toHaveLength(0);

    // three ready chunks past the boundary (and 12s < 15s — fired by the
    // whole-chunk-count gate), NOT complete (done 4 < total 6): one clean
    // swap at chunk 2
    await control(base, { done: 4 });   // cov 4: [2..4] = 3 chunks
    await finishOldChunk(page, "af_nicole");
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc),
      { timeout: 15000 }).toContain("voices/af_nicole/chunk_2.wav");
    await expect(page.locator("#switchPill")).toBeHidden();
    await expect.poll(() =>
      page.locator("#video").evaluate(v => !v.paused), { timeout: 5000 })
      .toBe(true);
  } finally {
    proc.kill();
  }
});

// Round-3 regression, shape 2 — rapid re-switch mid-backfill: the boundary
// must come from INDEX space (the loaded media file's chunk number + 1),
// never from a time/offset search over the previous voice's windowed
// served manifest, and the gate still applies. Pre-fix the time-based
// search either resolved a boundary far ahead of the playhead or never
// fired at all, and the flip happened at the first ready chunk.
test("rapid re-switch mid-backfill lands at loaded chunk + 1", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    // real-server file naming; wait for the re-polled padded manifest
    await control(base, { padded: true });
    await page.waitForFunction(() => manifest && manifest.chunks.length &&
      manifest.chunks[0].file.includes("chunk_0001.wav"));
    await page.evaluate(() => seekGlobal(10.5));
    await page.waitForFunction(() =>
      (video.currentSrc || "").includes("chunk_0003.wav") && !video.seeking);
    await page.waitForTimeout(400);
    await page.evaluate(() => { playbackIntent = false; video.pause(); });

    // switch A (af_bella from chunk 3): its window completes fast
    await openLanguage(page, "English (US)");
    await pickVoice(page, "af_bella");
    await page.locator("#dlgGo").click();
    await control(base, { done: 2 });  // complete (2/2)
    await finishOldChunk(page, "af_bella");
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc),
      { timeout: 15000 }).toContain("voices/af_bella/chunk_0004.wav");
    // let the swap's resume timers fire, THEN freeze (they ignore
    // playbackIntent and would restart a plain pause)
    await page.waitForTimeout(1400);
    await page.evaluate(() => { playbackIntent = false; video.pause(); });

    // A's backfill streams in — the served manifest is now A's window
    // grown by positional inserts, exactly the mixed-basis hazard
    await control(base, { backfill: 1 });
    await control(base, { backfill: 2 });
    const pre = await page.evaluate(() => {
      const loaded = (video.currentSrc || "").split("/audio/").pop() || "";
      const m = /chunk_(\d+)\./.exec(loaded);
      return { loaded: m ? Number(m[1]) : null, gt: globalTime() };
    });
    expect(pre.loaded).toBe(4);

    // immediately re-switch to B (af_nicole)
    await openLanguage(page, "English (US)");
    await pickVoice(page, "af_nicole");
    await page.locator("#dlgGo").click();
    const reprocesses = (await requests(base))
      .filter(r => r.path.endsWith("/reprocess"));
    expect(reprocesses[1].body.voice).toBe("af_nicole");
    // index space: synthesis starts at the loaded chunk, not at a
    // window-skewed time position
    expect(reprocesses[1].body.start_chunk).toBe(4);

    // the gate holds the old voice even once the first B chunk is ready
    await control(base, { done: 1 });   // cov 4 < bt 5
    await page.waitForTimeout(1200);
    expect(await page.locator("#video").evaluate(v => v.currentSrc))
      .toContain("chunk_0004.wav");
    await control(base, { done: 2 });   // cov 5: [5..5] = 1 chunk < 3
    await page.waitForTimeout(1200);
    expect(await page.locator("#video").evaluate(v => v.currentSrc))
      .toContain("chunk_0004.wav");
    expect((await requests(base))
      .filter(r => r.path.endsWith("/activate") && r.body.voice === "af_nicole"))
      .toHaveLength(0);

    // B's worker finishes pre-flip: the pending block disappears and the
    // player must retain the delivered coverage (the old voice's windowed
    // manifest is no absolute coverage) — one clean swap at loaded + 1
    await control(base, { complete: true });  // all chunks, pending cleared
    await finishOldChunk(page, "af_nicole");
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc),
      { timeout: 15000 }).toContain("voices/af_nicole/chunk_0005.wav");
    await expect(page.locator("#switchPill")).toBeHidden();

    // the clock carries the playhead over (never the window-raw offset,
    // which here would be ~5s), and the highlight belongs to the chunk
    const probe = await page.evaluate(() => {
      video.pause();
      return { gt: globalTime(), ct: video.currentTime };
    });
    expect(probe.gt - probe.ct).toBeGreaterThan(9);  // raw offset would be 5
    const unitCheck = await page.evaluate(() => {
      const loaded = (video.currentSrc || "").split("/audio/").pop();
      const cur = manifest && manifest.chunks[currentIndex];
      const cue = cues.find(c => c.unitIndex ===
        sentenceEls.findIndex(el => el.classList.contains("active")));
      return !cue || !cur ? true
        : cur.file === loaded && cue.start >= (anchorStart ?? 0) - 0.01
          && cue.start < (anchorStart ?? 0) + video.duration + 0.01;
    });
    expect(unitCheck).toBe(true);
  } finally {
    proc.kill();
  }
});

// Fix B regression: the priority window trails the playhead (per-chunk
// synthesis never gets ahead of playback), no chunk boundary ahead is ever
// ready, and the old audio dead-ends. The player must not starve on the
// pill: it activates and continues in the new voice at the unit equivalent
// to the playhead (forward-only), and the pill dismisses.
test("trailing window: unit-mapped swap when the old audio dead-ends", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    // near the end of the old audio (chunk 4 = 14..18s) so the window
    // (start_chunk 4) trails the playhead immediately
    await page.evaluate(() => seekGlobal(15));
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc)).toContain("chunk_4.wav");
    // record 'playing' events from now on: the dead-end path clears
    // playback intent, so the fallback swap must deterministically RESUME
    // (a 'playing' event) rather than just changing src. Baseline now —
    // the swap's own 'playing' must land after it.
    await page.evaluate(() => {
      window.__played = 0;
      video.addEventListener("playing", () => window.__played++);
    });

    await openLanguage(page, "English (US)");
    await pickVoice(page, "af_bella");
    await page.locator("#dlgGo").click();
    await expect(page.locator("#switchPill")).toBeVisible();

    // the window's only chunk becomes ready, but the ready boundary
    // (chunk-4 start at 14s) is BEHIND the playhead: no boundary-ahead swap
    await control(base, { done: 1 });
    await page.waitForTimeout(1000);
    expect(await page.locator("#video").evaluate(v => v.currentSrc))
      .toContain("chunk_4.wav");
    expect(await page.locator("#switchPill").isVisible()).toBe(true);
    expect((await requests(base)).filter(r => r.path.endsWith("/activate")))
      .toHaveLength(0);

    // the old audio dead-ends at 18s: the fallback must fire (activate +
    // unit-mapped continuation in the new voice), not stall on the pill
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc),
      { timeout: 15000 }).toContain("voices/af_bella/chunk_4.wav");
    await expect(page.locator("#switchPill")).toBeHidden();

    const activates = (await requests(base))
      .filter(r => r.path.endsWith("/activate"));
    expect(activates.length).toBe(1);
    expect(activates[0].body.voice).toBe("af_bella");

    // position: at the equivalent (last) unit, near its end, forward-only;
    // the media never seeks backward and plays (briefly) in the new voice
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentTime)).toBeGreaterThan(4.5);
    // no backward media jumps: the new-voice clock starts inside chunk 4
    // and never decreases
    await page.waitForTimeout(700);
    const ct = await page.locator("#video").evaluate(v => v.currentTime);
    expect(ct).toBeGreaterThan(4.5);
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentTime)).toBeGreaterThan(ct - 0.01);

    // gt is on the NEW voice's timeline: within its total duration and
    // equal to the swapped-to chunk's offset + local time (no cross-swap
    // anchor leak from the old voice's dead-end position)
    const gt = await page.evaluate(() => globalTime());
    const total = await page.evaluate(() => totalDuration());
    expect(gt).toBeLessThanOrEqual(total + 0.01);
    const anchor = await page.evaluate(() => ({
      chunk: chunkOffsets[currentIndex], ct: video.currentTime }));
    expect(Math.abs(gt - (anchor.chunk + anchor.ct))).toBeLessThan(0.05);

    // the fallback deterministically RESUMED playback, not just swapped src
    // (any 'playing' after the baseline comes from the swap: the old chunk
    // was already playing, so it emits no new events before it ends)
    await expect.poll(() => page.evaluate(() => window.__played),
      { timeout: 5000 }).toBeGreaterThan(0);
  } finally {
    proc.kill();
  }
});

// Review regressions (voice-switch position fixes).

// The flip must not cut the current chunk: the old voice finishes it, then
// the swap lands at the boundary.
test("the swap waits for the old chunk to end instead of skipping its tail", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    await page.evaluate(() => seekGlobal(1));
    await page.waitForFunction(() =>
      (video.currentSrc || "").includes("chunk_1.wav") && !video.seeking);
    await openLanguage(page, "English (US)");
    await pickVoice(page, "af_bella");
    await page.locator("#dlgGo").click();
    await control(base, { done: 4 });
    await page.waitForFunction(() => manifest && manifest.voice === "af_bella");
    await page.waitForTimeout(1000);
    // flipped, but the 6s chunk 1 is still playing (it is ~3s in)
    const mid = await page.locator("#video").evaluate(v =>
      ({ src: v.currentSrc, t: v.currentTime, d: v.duration }));
    expect(mid.src).toContain("/audio/chunk_1.wav");
    expect(mid.src).not.toContain("af_bella");
    expect(mid.t).toBeLessThan(mid.d - 0.5);
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc),
      { timeout: 15000 }).toContain("voices/af_bella/chunk_2.wav");
  } finally {
    proc.kill();
  }
});

// A boundary below start_chunk is not ready in the new voice (chunks before
// the window are backfilled last): a backward seek must not trigger the flip.
test("a backward seek below start_chunk does not activate the new voice", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    await page.evaluate(() => seekGlobal(10.5));
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc)).toContain("chunk_3.wav");
    await openLanguage(page, "English (US)");
    await pickVoice(page, "af_bella");
    await page.locator("#dlgGo").click();
    expect((await requests(base)).find(r => r.path.endsWith("/reprocess"))
      .body.start_chunk).toBe(3);

    await page.evaluate(() => seekGlobal(1));
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc)).toContain("chunk_1.wav");
    await control(base, { done: 2 });   // window 3..4 complete (cov 4)
    await page.waitForTimeout(2500);
    expect((await requests(base)).filter(r => r.path.endsWith("/activate")))
      .toHaveLength(0);

    // back inside the ready range the switch proceeds
    await page.evaluate(() => seekGlobal(10.5));
    await expect.poll(async () =>
      (await requests(base)).filter(r => r.path.endsWith("/activate")).length,
      { timeout: 10000 }).toBe(1);
  } finally {
    proc.kill();
  }
});

// After a mid-document swap the served manifest is [bella 3, bella 4] with
// the clock anchored at the old voice's offset (14s). Seeks and unit
// numbering must use that anchored timeline, and a closed gap must give the
// true offset back (even when the new voice is faster).
async function landOnWindow(page, base, voiceId) {
  await openPlayer(page, base);
  await startPlayback(page);
  await page.evaluate(() => seekGlobal(10.5));
  await expect.poll(() =>
    page.locator("#video").evaluate(v => v.currentSrc)).toContain("chunk_3.wav");
  await openLanguage(page, "English (US)");
  await pickVoice(page, voiceId);
  await page.locator("#dlgGo").click();
  await control(base, { done: 2 });
  await expect.poll(() =>
    page.locator("#video").evaluate(v => v.currentSrc),
    { timeout: 15000 }).toContain(`voices/${voiceId}/chunk_4.wav`);
}

test("unit numbering counts a mid-manifest gap while backfill lands", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await landOnWindow(page, base, "af_bella");
    await control(base, { backfill: 1 });   // manifest [1, 3, 4]: chunk 2 missing
    await expect.poll(() => page.evaluate(() => manifest.chunks.length)).toBe(3);
    await expect.poll(() => page.evaluate(() => cues.map(c => c.unitIndex)))
      .toEqual([0, 1, 4, 5, 6, 7]);
  } finally {
    proc.kill();
  }
});

test("seeks after a mid-document swap map through the anchored timeline", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await landOnWindow(page, base, "af_bella");
    // -10s scrub from ~14s: the window is only 10s long, but its chunk 3
    // starts at the anchored ~9s — land there, not at a raw window offset
    await page.evaluate(() => seekGlobal(globalTime() - 10));
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc)).toContain("af_bella/chunk_3.wav");
    const back = await page.evaluate(() => globalTime());
    expect(back).toBeGreaterThan(8.5);
    expect(back).toBeLessThan(11);
    // forward into the second window chunk (anchored 14s): ~1.5s into it
    await page.evaluate(() => seekGlobal(15.5));
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc)).toContain("af_bella/chunk_4.wav");
    const ct = await page.locator("#video").evaluate(v => v.currentTime);
    expect(ct).toBeGreaterThan(1);
    expect(ct).toBeLessThan(3);
  } finally {
    proc.kill();
  }
});

test("a faster new voice re-anchors DOWN to the true offset once the gap closes", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await landOnWindow(page, base, "am_adam");
    // anchored at the old voice's boundary offset while chunks 1..2 are missing
    expect(await page.evaluate(() => anchorStart)).toBeGreaterThan(13.5);
    await control(base, { backfill: 1 });
    await control(base, { backfill: 2 });
    // true offset of adam's chunk 4 = 3 chunks x 3s = 9s, below the held 14s
    await expect.poll(() => page.evaluate(() => anchorStart)).toBeLessThan(9.5);
    expect(await page.evaluate(() => anchorStart)).toBeGreaterThan(8.5);
  } finally {
    proc.kill();
  }
});

test("picking a saved voice abandons a running generation switch", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    await openLanguage(page, "English (US)");
    await pickVoice(page, "af_bella");
    await page.locator("#dlgGo").click();
    await expect(page.locator("#switchPill")).toBeVisible();

    await openLanguage(page, "English (GB)");
    await page.locator('#voiceList .v[data-id="bf_emma"]').click();
    await expect(page.locator("#switchPill")).toBeHidden();
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc),
      { timeout: 10000 }).toContain("voices/bf_emma/chunk_1.wav");
    const sent = await requests(base);
    expect(sent.some(r => r.path.endsWith("/reprocess/cancel"))).toBe(true);

    // the abandoned switch must never activate bella later
    await control(base, { done: 4 });
    await page.waitForTimeout(2500);
    expect((await requests(base)).filter(r => r.path.endsWith("/activate"))
      .map(r => r.body.voice)).toEqual(["bf_emma"]);
  } finally {
    proc.kill();
  }
});

test("a refused activate (409) is retried instead of leaving the pill stuck", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    await page.evaluate(() => seekGlobal(1));
    await openLanguage(page, "English (US)");
    await pickVoice(page, "af_bella");
    await page.locator("#dlgGo").click();
    await control(base, { failActivate: true });
    await control(base, { done: 4 });
    await expect.poll(async () =>
      (await requests(base)).filter(r => r.path.endsWith("/activate")).length,
      { timeout: 10000 }).toBeGreaterThanOrEqual(2);
    await expect(page.locator("#switchPill")).toBeVisible();
    await control(base, { failActivate: false });
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc),
      { timeout: 15000 }).toContain("voices/af_bella/chunk_2.wav");
    await expect(page.locator("#switchPill")).toBeHidden();
  } finally {
    proc.kill();
  }
});

test("cookie pre-apply honors the 'true' value pushSettings writes", async ({ page, context }) => {
  const { proc, base } = await startMock();
  try {
    await context.addCookies([
      { name: "rtt-delete_voice_audio_on_switch", value: "true", url: base },
      { name: "rtt-reprocess_replies", value: "true", url: base },
    ]);
    await openPlayer(page, base);
    expect(await page.evaluate(() =>
      [deleteVoiceAudioOnSwitch, reprocessReplies])).toEqual([true, true]);
  } finally {
    proc.kill();
  }
});

test("a refused activate on the dead-end (unit) path is retried too", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    await page.evaluate(() => seekGlobal(15));
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc)).toContain("chunk_4.wav");
    await openLanguage(page, "English (US)");
    await pickVoice(page, "af_bella");
    await page.locator("#dlgGo").click();
    await control(base, { failActivate: true });
    await control(base, { done: 1 });   // window trails the playhead
    // the old audio dead-ends at 18s: the fallback fires, is refused, retries
    await expect.poll(async () =>
      (await requests(base)).filter(r => r.path.endsWith("/activate")).length,
      { timeout: 15000 }).toBeGreaterThanOrEqual(2);
    await expect(page.locator("#switchPill")).toBeVisible();
    await control(base, { failActivate: false });
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc),
      { timeout: 15000 }).toContain("voices/af_bella/chunk_4.wav");
    await expect(page.locator("#switchPill")).toBeHidden();
  } finally {
    proc.kill();
  }
});

// Second review round.

test("preserved-voice Clear targets the session on screen, not the launch session", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    page.on("dialog", d => d.accept());
    // the real entry: the document is /?session=SID, so an unscoped URL
    // would hit the launch session
    await page.goto(`${base}/?session=${SID}`);
    await page.waitForFunction(() => typeof loadVoices === "function" && sessionId);
    await page.evaluate(async () => { await loadVoices(); });
    await expect.poll(() => page.evaluate(() => !$("mVoiceClearAllRow").hidden)).toBe(true);
    await page.evaluate(() => $("mVoiceClearAllRow").click());
    await page.evaluate(() => document.querySelector(".pvclear:not([disabled])")?.click());
    await expect.poll(async () =>
      (await requests(base)).filter(r => r.path.endsWith("voices/clear")).length)
      .toBeGreaterThanOrEqual(1);
    const paths = (await requests(base)).filter(r => r.path.endsWith("voices/clear"))
      .map(r => r.path);
    expect(paths.every(p => p === `/session/${SID}/voices/clear`), paths.join()).toBe(true);
  } finally {
    proc.kill();
  }
});

test("language rows use the server catalog's labels when voices.json carries them", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await control(base, { catalogLabels: true });
    await openPlayer(page, base);
    await startPlayback(page);
    await page.locator("#cogBtn").click();
    await page.locator("#mVoice").click();
    await expect(page.locator("#voiceList .langrow", { hasText: "British English" })).toBeVisible();
  } finally {
    proc.kill();
  }
});

test("a worker that finishes between polls still lets the swap fire (pending cleared = complete)", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    await page.evaluate(() => seekGlobal(1));
    await openLanguage(page, "English (US)");
    await pickVoice(page, "af_bella");
    await page.locator("#dlgGo").click();
    await control(base, { done: 1 });   // the player observes cov = 1
    await page.waitForTimeout(1200);
    // playhead moves past the observed coverage, then the worker finishes
    // in one step (pending disappears with no further progress observed)
    await page.evaluate(() => seekGlobal(10.5));
    await control(base, { complete: true });
    await expect.poll(async () =>
      (await requests(base)).filter(r => r.path.endsWith("/activate")).length,
      // well before the old audio dead-ends (~8s), which would also fire
      // the swap by another route
      { timeout: 4000 }).toBe(1);
  } finally {
    proc.kill();
  }
});

test("a switch started after the old audio already ended still lands (dead-end latch)", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    await page.evaluate(() => seekGlobal(17.5));
    await page.waitForFunction(() => video.ended, null, { timeout: 15000 });
    await openLanguage(page, "English (US)");
    await pickVoice(page, "af_bella");
    await page.locator("#dlgGo").click();
    await control(base, { done: 1 });
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc),
      { timeout: 15000 }).toContain("voices/af_bella/chunk_4.wav");
    await expect(page.locator("#switchPill")).toBeHidden();
  } finally {
    proc.kill();
  }
});

test("delete opt-in: the outgoing voice is cleared after the swap lands, not when activate is sent", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await openPlayer(page, base);
    await startPlayback(page);
    await page.evaluate(() => { deleteVoiceAudioOnSwitch = true; seekGlobal(1); });
    await openLanguage(page, "English (US)");
    await pickVoice(page, "af_bella");
    await page.locator("#dlgGo").click();
    await control(base, { done: 4 });
    await page.waitForFunction(() => manifest && manifest.voice === "af_bella");
    await page.waitForTimeout(800);
    // flipped on the server, old chunk still playing: nothing cleared yet
    expect(await page.locator("#video").evaluate(v => v.currentSrc))
      .not.toContain("af_bella");
    expect((await requests(base)).filter(r => r.path.endsWith("/voices/clear")))
      .toHaveLength(0);
    await expect.poll(async () =>
      (await requests(base)).filter(r => r.path.endsWith("/voices/clear")),
      { timeout: 15000 }).toHaveLength(1);
    expect((await requests(base)).find(r => r.path.endsWith("/voices/clear")).body)
      .toEqual({ voice: "af_heart" });
    expect(await page.locator("#video").evaluate(v => v.currentSrc))
      .toContain("voices/af_bella/");
  } finally {
    proc.kill();
  }
});

test("picking a saved voice after a mid-document swap lands at the unit, not a shifted time", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await landOnWindow(page, base, "af_bella");
    // let the swap's resume timers fire, then freeze (they ignore intent)
    await page.waitForTimeout(1500);
    await page.evaluate(() => { playbackIntent = false; video.pause(); });
    await openLanguage(page, "English (GB)");
    await page.locator('#voiceList .v[data-id="bf_emma"]').click();
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc),
      { timeout: 10000 }).toContain("voices/bf_emma/chunk_4.wav");
    await page.waitForTimeout(500);
    // emma's chunk 4 is 2s long: the unit sits in its first second, not at
    // the clamped end that an anchor-shifted cue list produces
    const t = await page.locator("#video").evaluate(v => v.currentTime);
    expect(t).toBeLessThan(1.3);
  } finally {
    proc.kill();
  }
});

test("a reload after a mid-document swap resumes inside the saved chunk", async ({ page }) => {
  const { proc, base } = await startMock();
  try {
    await landOnWindow(page, base, "af_bella");
    await page.waitForTimeout(1500);
    await page.evaluate(() => { playbackIntent = false; video.pause(); saveProgress(); });
    const before = await page.evaluate(() => video.currentTime);
    await page.reload();
    await expect.poll(() =>
      page.locator("#video").evaluate(v => v.currentSrc),
      { timeout: 10000 }).toContain("voices/af_bella/chunk_4.wav");
    await page.waitForTimeout(500);
    const after = await page.locator("#video").evaluate(v => v.currentTime);
    // the saved time (~15s on the held timeline) is not a window offset:
    // the saved chunk + local time put us back near where we were
    expect(Math.abs(after - before)).toBeLessThan(1.5);
  } finally {
    proc.kill();
  }
});
