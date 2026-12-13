// Voice-switch settings slice: the delete_voice_audio_on_switch toggle
// (inverted retention opt-in; at-flip-time deletion only), the voices/clear
// endpoint (single + all, with active/pending guards), the voices.json
// storage field, and the reprocess_replies opt-in
// (background reply-audio regeneration on activate). Exercises the real
// server via tests/voice-switch-settings-serve.py (worker adapter + fake
// reply synthesizer logging to RTT_TEST_REPLY_SYNTH_LOG) and the real player
// against that server. No real synthesis.
import { test, expect } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureFixture, startServer, freePort } from "./helpers.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = ROOT.endsWith("tests") ? resolve(ROOT, "..") : ROOT;
const SERVE_ENTRY = join(REPO, "tests", "voice-switch-settings-serve.py");
const DOC = join(REPO, "tests", ".fixture-doc.md");

test.beforeAll(async () => { await ensureFixture(); });

async function waitFor(predicate, timeoutMs = 15000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`timed out waiting (last: ${JSON.stringify(last)})`);
}

/** Copy the active voice dir to seed a second, fully-saved voice. */
function seedVoice(sessionDir, from, to) {
  const src = join(sessionDir, "voices", from);
  const dst = join(sessionDir, "voices", to);
  cpSync(src, dst, { recursive: true });
  const mf = join(dst, "manifest.json");
  const m = JSON.parse(readFileSync(mf, "utf8"));
  m.voice = to;
  const reprefix = (p) => typeof p === "string"
    ? p.split(`voices/${from}/`).join(`voices/${to}/`) : p;
  for (const c of m.chunks || []) {
    if (c && typeof c === "object") {
      c.file = reprefix(c.file);
      c.subs = reprefix(c.subs);
    }
  }
  if (m.full && typeof m.full === "object") m.full.file = reprefix(m.full.file);
  writeFileSync(mf, JSON.stringify(m));
}

async function post(base, prefix, path, body) {
  return fetch(base + prefix + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/* ---- settings keys: defaults, persistence, validation ---- */

test("settings expose the voice-switch keys with approved defaults and persist booleans", async () => {
  const port = freePort();
  const server = await startServer(port, { voice: "af_heart" });
  try {
    const base = `http://127.0.0.1:${port}`;
    const sid = (await (await fetch(`${base}/session`)).text()).trim();
    const prefix = `/session/${encodeURIComponent(sid)}`;

    const defaults = await (await fetch(`${base}/settings`)).json();
    expect(defaults.delete_voice_audio_on_switch).toBe(false);
    expect(defaults.reprocess_replies).toBe(false);

    const saved = await (await post(base, "", "/settings",
      { delete_voice_audio_on_switch: true, reprocess_replies: true })).json();
    expect(saved.delete_voice_audio_on_switch).toBe(true);
    expect(saved.reprocess_replies).toBe(true);
    const reread = await (await fetch(`${base}/settings`)).json();
    expect(reread.delete_voice_audio_on_switch).toBe(true);
    expect(reread.reprocess_replies).toBe(true);

    const rejected = await post(base, "", "/settings",
      { delete_voice_audio_on_switch: "yes" });
    expect(rejected.status).toBe(200);  // route style: {error} payload
    expect((await rejected.json()).error).toMatch(/true or false/);

    // scoped session routes stay responsive with the new keys persisted
    const vjson = await (await fetch(`${base}${prefix}/voices.json`)).json();
    expect(vjson.current).toBe("af_heart");
  } finally {
    server.kill();
    server.cleanup?.();
  }
});

/* ---- storage field ---- */

test("voices.json storage field reports per-voice bytes and completeness", async () => {
  const port = freePort();
  const server = await startServer(port, { voice: "af_heart" });
  try {
    const base = `http://127.0.0.1:${port}`;
    const sid = (await (await fetch(`${base}/session`)).text()).trim();
    const prefix = `/session/${encodeURIComponent(sid)}`;
    seedVoice(server.sessionDir, "af_heart", "bf_emma");

    const vjson = await (await fetch(`${base}${prefix}/voices.json`)).json();
    expect(vjson.storage.bytes_total).toBeGreaterThan(0);
    const byVoice = Object.fromEntries(
      vjson.storage.voices.map((v) => [v.voice, v]));
    expect(byVoice.af_heart.complete).toBe(true);
    expect(byVoice.af_heart.bytes).toBeGreaterThan(0);
    expect(byVoice.bf_emma.complete).toBe(true);
    expect(byVoice.bf_emma.bytes).toBeGreaterThan(0);
    // existing fields intact
    expect(vjson.current).toBe("af_heart");
    expect(Array.isArray(vjson.voices)).toBe(true);
    expect(vjson.pending).toBeNull();
  } finally {
    server.kill();
    server.cleanup?.();
  }
});

/* ---- clear endpoint ---- */

test("voices/clear deletes one saved voice but refuses the active voice (409) and unknown voices (400)", async () => {
  const port = freePort();
  const server = await startServer(port, { voice: "af_heart" });
  try {
    const base = `http://127.0.0.1:${port}`;
    const sid = (await (await fetch(`${base}/session`)).text()).trim();
    const prefix = `/session/${encodeURIComponent(sid)}`;
    seedVoice(server.sessionDir, "af_heart", "bf_emma");

    const active = await post(base, prefix, "/voices/clear", { voice: "af_heart" });
    expect(active.status).toBe(409);
    expect(existsSync(join(server.sessionDir, "voices", "af_heart"))).toBe(true);

    const unknown = await post(base, prefix, "/voices/clear", { voice: "nope" });
    expect(unknown.status).toBe(400);

    const ok = await post(base, prefix, "/voices/clear", { voice: "bf_emma" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ cleared: ["bf_emma"] });
    expect(existsSync(join(server.sessionDir, "voices", "bf_emma"))).toBe(false);
    expect(existsSync(join(server.sessionDir, "voices", "af_heart"))).toBe(true);

    // idempotent: clearing a voice with nothing saved succeeds empty
    const again = await post(base, prefix, "/voices/clear", { voice: "bf_emma" });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ cleared: [] });

    // voices.json saved marks follow the deletion
    const vjson = await (await fetch(`${base}${prefix}/voices.json`)).json();
    expect(vjson.voices.find((v) => v.id === "bf_emma").saved).toBe(false);
    expect(vjson.voices.find((v) => v.id === "af_heart").saved).toBe(true);
  } finally {
    server.kill();
    server.cleanup?.();
  }
});

test("voices/clear all:true clears every saved voice except the active and the pending one", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "read-to-me-clear-all-"));
  const releaseFile = join(tempRoot, "release");
  const port = freePort();
  const server = await startServer(port, { voice: "af_heart" },
    { serveEntry: SERVE_ENTRY,
      env: { RTT_TEST_SYNTH_RELEASE_FILE: releaseFile } });
  try {
    const base = `http://127.0.0.1:${port}`;
    const sid = (await (await fetch(`${base}/session`)).text()).trim();
    const prefix = `/session/${encodeURIComponent(sid)}`;
    seedVoice(server.sessionDir, "af_heart", "bf_emma");
    seedVoice(server.sessionDir, "af_heart", "af_bella");

    // Hold the worker mid-generation so af_bella is genuinely pending.
    const ack = await post(base, prefix, "/reprocess", { voice: "af_bella" });
    expect(ack.status).toBe(200);
    await waitFor(async () => {
      const v = await (await fetch(`${base}${prefix}/voices.json`)).json();
      return v.pending === "af_bella" ? v : null;
    });

    const all = await post(base, prefix, "/voices/clear", { all: true });
    expect(all.status).toBe(200);
    const body = await all.json();
    expect(body.cleared).toEqual(["bf_emma"]);  // af_heart active, af_bella pending
    expect(existsSync(join(server.sessionDir, "voices", "af_heart"))).toBe(true);
    expect(existsSync(join(server.sessionDir, "voices", "af_bella"))).toBe(true);
    expect(existsSync(join(server.sessionDir, "voices", "bf_emma"))).toBe(false);

    // Single-voice clear of the pending voice is refused too.
    const pending = await post(base, prefix, "/voices/clear", { voice: "af_bella" });
    expect(pending.status).toBe(409);
  } finally {
    server.kill();
    server.cleanup?.();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

/* ---- delete_voice_audio_on_switch: deletion only after the swap lands ---- */

test("config migration: preserve_voice_audio is inverted into delete_voice_audio_on_switch and dropped", () => {
  const rtt = join(REPO, "scripts", "rtt.py");
  for (const [oldValue, expected] of [[false, true], [true, false]]) {
    const dir = mkdtempSync(join(tmpdir(), "read-to-me-cfg-migrate-"));
    try {
      const cfgPath = join(dir, "config.json");
      writeFileSync(cfgPath, JSON.stringify({ preserve_voice_audio: oldValue }));
      const got = spawnSync("python3", [rtt, "config", "get",
        "delete_voice_audio_on_switch"], {
        encoding: "utf8",
        env: { ...process.env, RTT_CONFIG: cfgPath },
      });
      expect(got.status, got.stderr).toBe(0);
      expect(JSON.parse(got.stdout.trim())).toBe(expected);
      // the file itself is rewritten: old key gone, new key seeded inverted
      const migrated = JSON.parse(readFileSync(cfgPath, "utf8"));
      expect(migrated).not.toHaveProperty("preserve_voice_audio");
      expect(migrated.delete_voice_audio_on_switch).toBe(expected);
      // ... and a second read is stable (migration is one-time)
      const again = spawnSync("python3", [rtt, "config", "get",
        "delete_voice_audio_on_switch"], {
        encoding: "utf8",
        env: { ...process.env, RTT_CONFIG: cfgPath },
      });
      expect(JSON.parse(again.stdout.trim())).toBe(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("activate never deletes the outgoing voice (the player clears it after its swap lands); clear refuses the active voice", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "read-to-me-preserve-"));
  const releaseFile = join(tempRoot, "release");
  const port = freePort();
  const server = await startServer(port,
    { voice: "af_heart", delete_voice_audio_on_switch: true },
    { serveEntry: SERVE_ENTRY,
      env: { RTT_TEST_SYNTH_RELEASE_FILE: releaseFile } });
  try {
    const base = `http://127.0.0.1:${port}`;
    const sid = (await (await fetch(`${base}/session`)).text()).trim();
    const prefix = `/session/${encodeURIComponent(sid)}`;
    const voicesDir = join(server.sessionDir, "voices");

    // A held reprocess request must NOT delete the outgoing voice: the old
    // audio is still playing until the swap.
    const ack = await post(base, prefix, "/reprocess", { voice: "af_bella" });
    expect(ack.status).toBe(200);
    await waitFor(async () => {
      const v = await (await fetch(`${base}${prefix}/voices.json`)).json();
      return v.pending === "af_bella" ? v : null;
    });
    expect(existsSync(join(voicesDir, "af_heart"))).toBe(true);

    // Cancel (the player's Revert) keeps everything as well.
    const cancel = await post(base, prefix, "/reprocess/cancel", {});
    expect((await cancel.json()).cancelled).toBe(true);
    expect(existsSync(join(voicesDir, "af_heart"))).toBe(true);

    // Failed flips delete nothing either (no audio yet for af_bella).
    const refused = await post(base, prefix, "/activate", { voice: "af_bella" });
    expect(refused.status).toBe(409);
    expect(existsSync(join(voicesDir, "af_heart"))).toBe(true);

    // A successful flip keeps the outgoing dir: its chunk may still be
    // playing until the player's swap lands.
    seedVoice(server.sessionDir, "af_heart", "bf_emma");
    const act = await post(base, prefix, "/activate", { voice: "bf_emma" });
    expect(act.status).toBe(200);
    expect(await act.json()).toEqual({ active: "bf_emma" });
    expect(existsSync(join(voicesDir, "af_heart"))).toBe(true);
    expect(existsSync(join(voicesDir, "bf_emma"))).toBe(true);
    // activation is what makes a voice the global default
    expect(JSON.parse(readFileSync(server.configPath, "utf8")).voice).toBe("bf_emma");

    // after the swap landed the player clears the outgoing voice; the
    // active voice itself can never be cleared
    const active = await post(base, prefix, "/voices/clear", { voice: "bf_emma" });
    expect(active.status).toBe(409);
    const gone = await post(base, prefix, "/voices/clear", { voice: "af_heart" });
    expect((await gone.json()).cleared).toEqual(["af_heart"]);
    expect(existsSync(join(voicesDir, "af_heart"))).toBe(false);
    const vjson = await (await fetch(`${base}${prefix}/voices.json`)).json();
    expect(vjson.current).toBe("bf_emma");
    expect(vjson.voices.find((v) => v.id === "af_heart").saved).toBe(false);
  } finally {
    server.kill();
    server.cleanup?.();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("delete opt-in off (default) keeps the outgoing voice dir when the flip lands", async () => {
  const port = freePort();
  const server = await startServer(port, { voice: "af_heart" });
  try {
    const base = `http://127.0.0.1:${port}`;
    const sid = (await (await fetch(`${base}/session`)).text()).trim();
    const prefix = `/session/${encodeURIComponent(sid)}`;
    seedVoice(server.sessionDir, "af_heart", "bf_emma");

    const act = await post(base, prefix, "/activate", { voice: "bf_emma" });
    expect(act.status).toBe(200);
    expect(existsSync(join(server.sessionDir, "voices", "af_heart"))).toBe(true);
    expect(existsSync(join(server.sessionDir, "voices", "bf_emma"))).toBe(true);
  } finally {
    server.kill();
    server.cleanup?.();
  }
});

/* ---- reprocess_replies: background reply regeneration on activate ---- */

function addReply(projectRoot, commentId, text) {
  const dir = mkdtempSync(join(tmpdir(), "read-to-me-settings-reply-"));
  const file = join(dir, "reply.md");
  writeFileSync(file, text, "utf8");
  try {
    const result = spawnSync("python3", [
      join(REPO, "scripts", "rtt.py"), "reply", commentId,
      "--file", file, "--project", projectRoot,
    ], { encoding: "utf8" });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const payload = JSON.parse(result.stdout);
    return payload.comment.replies[payload.comment.replies.length - 1];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("reprocess_replies regenerates missing reply audio in the new voice on activate (and does nothing when off)", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "read-to-me-replies-flip-"));
  const logFile = join(tempRoot, "reply-synth.log");
  const port = freePort();
  const server = await startServer(port,
    { voice: "af_heart", reprocess_replies: true },
    { serveEntry: SERVE_ENTRY,
      env: { RTT_TEST_REPLY_SYNTH_LOG: logFile } });
  let logOff;
  try {
    const base = `http://127.0.0.1:${port}`;
    const sid = (await (await fetch(`${base}/session`)).text()).trim();
    const prefix = `/session/${encodeURIComponent(sid)}`;

    // A comment with one reply in this session.
    const comment = await (await post(base, prefix, "/comments",
      { units: [1, 2], text: "Remember this passage" })).json()
      .then((b) => b.comment ?? b);
    const replyText = "The harbor passage answers it directly.";
    addReply(server.projectRoot, comment.id, replyText);

    // Flip to a fully-saved second voice: the opt-in must regenerate the
    // reply audio for the new voice in the background, without blocking
    // the activate ACK.
    seedVoice(server.sessionDir, "af_heart", "bf_emma");
    const act = await post(base, prefix, "/activate", { voice: "bf_emma" });
    expect(act.status).toBe(200);

    const synth = await waitFor(() => {
      if (!existsSync(logFile)) return null;
      const lines = readFileSync(logFile, "utf8").trim().split("\n")
        .filter(Boolean).map((l) => JSON.parse(l));
      return lines.find((l) => l.voice === "bf_emma") || null;
    }, 20000);
    expect(synth.text).toBe(replyText);

    // The regenerated artifact is retained (reply_audio_save default on)
    // and counted in the project's reply-audio usage.
    const usage = await (await fetch(`${base}${prefix}/reply-audio-usage`)).json();
    expect(usage.bytes).toBeGreaterThan(0);
  } finally {
    server.kill();
    server.cleanup?.();
  }

  // Same flip with the flag OFF: no regeneration at all.
  const tempRoot2 = mkdtempSync(join(tmpdir(), "read-to-me-replies-off-"));
  const logOffFile = join(tempRoot2, "reply-synth.log");
  const port2 = freePort();
  const server2 = await startServer(port2, { voice: "af_heart" },
    { serveEntry: SERVE_ENTRY,
      env: { RTT_TEST_REPLY_SYNTH_LOG: logOffFile } });
  try {
    const base = `http://127.0.0.1:${port2}`;
    const sid = (await (await fetch(`${base}/session`)).text()).trim();
    const prefix = `/session/${encodeURIComponent(sid)}`;
    const comment = await (await post(base, prefix, "/comments",
      { units: [1, 2], text: "Remember this passage" })).json()
      .then((b) => b.comment ?? b);
    addReply(server2.projectRoot, comment.id, "The harbor passage answers it directly.");
    seedVoice(server2.sessionDir, "af_heart", "bf_emma");
    const act = await post(base, prefix, "/activate", { voice: "bf_emma" });
    expect(act.status).toBe(200);
    await new Promise((r) => setTimeout(r, 2500));
    logOff = existsSync(logOffFile) ? readFileSync(logOffFile, "utf8").trim() : "";
    expect(logOff).toBe("");
  } finally {
    server2.kill();
    server2.cleanup?.();
    rmSync(tempRoot, { recursive: true, force: true });
    rmSync(tempRoot2, { recursive: true, force: true });
  }
});

/* ---- player: settings rows render and persist ---- */

async function openSettings(page, base, sid) {
  await page.goto(`${base}/session/${encodeURIComponent(sid)}/`);
  // the complete fixture auto-dismisses the start overlay once the
  // manifest loads; wait it out so the cog click isn't intercepted
  await page.locator("#startOverlay").waitFor({ state: "hidden", timeout: 15000 });
  await page.locator("#cogBtn").click();
  await expect(page.locator("#menuMain")).toBeVisible();
}

test("player settings rows render and persist; the reply-reprocess warning gates activation", async ({ page }) => {
  const port = freePort();
  const server = await startServer(port, { voice: "af_heart" });
  try {
    const base = `http://127.0.0.1:${port}`;
    const sid = (await (await fetch(`${base}/session`)).text()).trim();

    await openSettings(page, base, sid);
    // defaults render: deletion opt-in off (preserve everything)
    await expect(page.locator("#mPreserveVoice")).toHaveText("off");
    await expect(page.locator("#mReplyReprocess")).toHaveText("off");
    await expect(page.locator("#voiceUsage")).toContainText("1 voice saved");

    // toggle the delete opt-in on: warning note, persisted server-side
    await page.locator("#mPreserveVoice").click();
    await expect(page.locator("#mPreserveVoice")).toHaveText("on");
    await expect(page.locator("#preserveVoiceNote")).toBeVisible();
    await waitFor(async () => {
      const s = await (await fetch(`${base}/settings`)).json();
      return s.delete_voice_audio_on_switch === true ? s : null;
    });
    // toggle back off persists too
    await page.locator("#mPreserveVoice").click();
    await expect(page.locator("#mPreserveVoice")).toHaveText("off");
    await waitFor(async () => {
      const s = await (await fetch(`${base}/settings`)).json();
      return s.delete_voice_audio_on_switch === false ? s : null;
    });

    // off→on of reply reprocess shows the warning; Cancel keeps it off
    await page.locator("#mReplyReprocess").click();
    await expect(page.locator("#confirmDialogWrap")).toBeVisible();
    await expect(page.locator("#confirmDialog")).toContainText("second set of reply audio");
    await page.locator("#cDlgCancel").click();
    await expect(page.locator("#confirmDialogWrap")).toBeHidden();
    await expect(page.locator("#mReplyReprocess")).toHaveText("off");

    // …and Enable turns it on and persists
    await page.locator("#mReplyReprocess").click();
    await page.locator("#cDlgGo").click();
    await expect(page.locator("#mReplyReprocess")).toHaveText("on");
    await waitFor(async () => {
      const s = await (await fetch(`${base}/settings`)).json();
      return s.reprocess_replies === true ? s : null;
    });
  } finally {
    server.kill();
    server.cleanup?.();
  }
});

test("player preserved-voices section lists saved non-active voices and clears them", async ({ page }) => {
  page.on("dialog", (d) => d.accept());
  const port = freePort();
  const server = await startServer(port, { voice: "af_heart" });
  try {
    const base = `http://127.0.0.1:${port}`;
    const sid = (await (await fetch(`${base}/session`)).text()).trim();
    seedVoice(server.sessionDir, "af_heart", "bf_emma");

    await openSettings(page, base, sid);
    // the active voice lists as a reference row with deletion disabled;
    // the saved count matches the list
    const activeRow = page.locator("#preservedVoices .mrow", { hasText: "Heart" });
    await expect(activeRow).toBeVisible();
    await expect(activeRow).toContainText("(current)");
    await expect(activeRow.locator(".pvclear")).toBeDisabled();
    const row = page.locator("#preservedVoices .mrow", { hasText: "Emma" });
    await expect(row).toBeVisible();
    await expect(row.locator(".pvclear")).toHaveText("Clear");
    await expect(page.locator("#mVoiceClearAllRow")).toBeVisible();
    await expect(page.locator("#preservedVoices .mrow")).toHaveCount(2);
    await expect(page.locator("#voiceUsage")).toContainText("2 voices saved");

    // the disabled active row's button never fires a clear
    await activeRow.locator(".pvclear").click({ force: true });
    await expect(page.locator("#preservedVoices .mrow")).toHaveCount(2);

    // clear the preserved voice: only the active row remains, picker
    // saved mark clears
    await row.locator(".pvclear").click();
    await expect(page.locator("#preservedVoices .mrow")).toHaveCount(1);
    await expect(page.locator("#preservedVoices .mrow", { hasText: "Heart" }))
      .toBeVisible();
    await expect(page.locator("#mVoiceClearAllRow")).toBeHidden();
    await waitFor(async () => {
      const v = await (await fetch(
        `${base}/session/${encodeURIComponent(sid)}/voices.json`)).json();
      return v.voices.find((x) => x.id === "bf_emma").saved === false ? v : null;
    });
    await expect(page.locator("#voiceUsage")).toContainText("1 voice saved");

    // clear-all row only acts when something preserved exists; with
    // nothing left it stays hidden and the active voice is untouched
    expect(existsSync(join(server.sessionDir, "voices", "af_heart"))).toBe(true);
  } finally {
    server.kill();
    server.cleanup?.();
  }
});

test("player storage label refreshes after clear-all across a reload", async ({ page }) => {
  page.on("dialog", (d) => d.accept());
  const port = freePort();
  const server = await startServer(port, { voice: "af_heart" });
  try {
    const base = `http://127.0.0.1:${port}`;
    const sid = (await (await fetch(`${base}/session`)).text()).trim();
    seedVoice(server.sessionDir, "af_heart", "bf_emma");

    await openSettings(page, base, sid);
    await expect(page.locator("#voiceUsage")).toContainText("2 voices saved");
    await page.locator("#mVoiceClearAllRow").scrollIntoViewIfNeeded();
    await page.locator("#mVoiceClearAllRow").click();
    // label refreshes immediately: only the active voice remains
    await expect(page.locator("#voiceUsage")).toContainText("1 voice saved");
    await expect(page.locator("#preservedVoices .mrow")).toHaveCount(1);

    // ... and stays fresh across a full page reload
    await page.reload();
    await page.locator("#cogBtn").click();
    await expect(page.locator("#voiceUsage")).toContainText("1 voice saved");
    await expect(page.locator("#preservedVoices .mrow")).toHaveCount(1);
    await expect(page.locator("#preservedVoices .mrow", { hasText: "Heart" })
      .locator(".pvclear")).toBeDisabled();
    await expect(page.locator("#mVoiceClearAllRow")).toBeHidden();
  } finally {
    server.kill();
    server.cleanup?.();
  }
});
