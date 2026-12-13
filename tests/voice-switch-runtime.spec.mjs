// Session-runtime lifecycle for voice switching (rtt.py make_session_runtime):
// worker ownership across reprocess / Revert / activate, the progress
// "total" semantics and the activate copy-before-flip order.
// Real server and filesystem; only synthesis is the controlled adapter
// (tests/reprocess_serve.py), whose HOLD/PID env keeps a chosen voice's
// worker alive after its first chunk so liveness is observable.
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureFixture, startServer, freePort, REPO } from "./helpers.mjs";

const SERVE_ENTRY = join(REPO, "tests", "reprocess_serve.py");

test.beforeAll(async () => { await ensureFixture(); });

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitFor(predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await sleep(100);
  }
  throw new Error(`timed out waiting (last: ${JSON.stringify(last)})`);
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch (_) { return null; }
}

function pidAlive(pidDir, voice) {
  const pid = Number(readFileSync(join(pidDir, voice + ".pid"), "utf8"));
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}

async function boot(options = {}, settings = {}) {
  const tempRoot = mkdtempSync(join(tmpdir(), "read-to-me-runtime-"));
  const pidDir = join(tempRoot, "pids");
  mkdirSync(pidDir);
  const holdFile = join(tempRoot, "hold");
  const port = freePort();
  const server = await startServer(port, { voice: "af_heart", ...settings }, {
    serveEntry: SERVE_ENTRY,
    env: {
      RTT_TEST_SYNTH_PID_DIR: pidDir,
      RTT_TEST_SYNTH_HOLD_FILE: holdFile,
      RTT_TEST_SYNTH_HOLD_VOICES: options.hold || "",
    },
  });
  const base = `http://127.0.0.1:${port}`;
  const sid = (await (await fetch(`${base}/session`)).text()).trim();
  const prefix = `/session/${encodeURIComponent(sid)}`;
  const post = async (path, body = {}) => {
    const res = await fetch(`${base}${prefix}/${path}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const manifest = async () => (await fetch(`${base}${prefix}/manifest.json`)).json();
  const voiceManifest = voice =>
    readJson(join(server.sessionDir, "voices", voice, "manifest.json"));
  const firstChunk = voice => waitFor(() => {
    const m = voiceManifest(voice);
    return m && m.chunks.length >= 1 ? m : null;
  });
  const cleanup = () => {
    server.kill();
    rmSync(tempRoot, { recursive: true, force: true });
  };
  return { server, pidDir, holdFile, post, manifest, voiceManifest, firstChunk,
           cleanup, base, prefix };
}

test("Revert and a newer reprocess never kill the active voice's own backfill worker", async () => {
  const t = await boot({ hold: "af_bella,af_nicole" });
  try {
    const sessionDir = t.server.sessionDir;
    await t.post("reprocess", { voice: "af_bella" });
    await t.firstChunk("af_bella");
    expect((await t.post("activate", { voice: "af_bella" })).status).toBe(200);
    expect((await t.manifest()).voice).toBe("af_bella");

    // Revert after the activate ACK: nothing is pending, so it is a no-op
    await t.post("reprocess/cancel");
    expect(pidAlive(t.pidDir, "af_bella")).toBe(true);

    // a newer switch supersedes nothing that matters: bella keeps going
    await t.post("reprocess", { voice: "af_nicole" });
    await t.firstChunk("af_nicole");
    expect(pidAlive(t.pidDir, "af_bella")).toBe(true);
    expect(pidAlive(t.pidDir, "af_nicole")).toBe(true);

    // Revert kills only the pending voice
    await t.post("reprocess/cancel");
    await waitFor(() => !pidAlive(t.pidDir, "af_nicole"));
    expect(pidAlive(t.pidDir, "af_bella")).toBe(true);

    // bella finishes: its manifest and the root mirror both complete
    writeFileSync(t.holdFile, "");
    await waitFor(() => (t.voiceManifest("af_bella") || {}).complete === true);
    const root = await waitFor(async () => {
      const m = await t.manifest();
      return m.voice === "af_bella" && m.complete === true ? m : null;
    });
    expect(root.error).toBeUndefined();
    expect(readJson(join(sessionDir, "session.json")).active_voice).toBe("af_bella");
    expect(t.voiceManifest("af_nicole").complete).toBe(false);
  } finally {
    t.cleanup();
  }
});

test("activating another voice stops the outgoing worker, so a later clear cannot race its writes", async () => {
  const t = await boot({ hold: "af_bella" });
  try {
    const sessionDir = t.server.sessionDir;
    await t.post("reprocess", { voice: "af_nicole" });
    await waitFor(() => (t.voiceManifest("af_nicole") || {}).complete === true);

    await t.post("reprocess", { voice: "af_bella" });
    await t.firstChunk("af_bella");
    expect((await t.post("activate", { voice: "af_bella" })).status).toBe(200);
    expect(pidAlive(t.pidDir, "af_bella")).toBe(true);

    // pick the saved voice while bella is still backfilling
    expect((await t.post("activate", { voice: "af_nicole" })).status).toBe(200);
    await waitFor(() => !pidAlive(t.pidDir, "af_bella"));
    // activate itself deletes nothing (the player clears after its swap)
    expect(existsSync(join(sessionDir, "voices", "af_bella"))).toBe(true);
    expect((await t.post("voices/clear", { voice: "af_bella" })).status).toBe(200);
    expect(existsSync(join(sessionDir, "voices", "af_bella"))).toBe(false);
    writeFileSync(t.holdFile, "");
    await sleep(800);
    expect(existsSync(join(sessionDir, "voices", "af_bella"))).toBe(false);
    const root = await t.manifest();
    expect(root.voice).toBe("af_nicole");
    expect(root.error).toBeUndefined();
  } finally {
    t.cleanup();
  }
});

test("a Reverted switch can no longer activate late, and only a real activation sets the global voice", async () => {
  const t = await boot({ hold: "af_bella" });
  try {
    const config = () => readJson(t.server.configPath);
    await t.post("reprocess", { voice: "af_bella" });
    await t.firstChunk("af_bella");
    // requesting a voice does not make it the default...
    expect(config().voice).toBe("af_heart");
    await t.post("reprocess/cancel");
    // ...a Revert leaves it that way, and an activate that was already in
    // flight is refused (the voice has chunks, but its switch was reverted)
    expect(config().voice).toBe("af_heart");
    expect((await t.post("activate", { voice: "af_bella" })).status).toBe(409);
    expect((await t.manifest()).voice).toBe("af_heart");

    // a fresh switch to the same voice clears the revert and can activate
    await t.post("reprocess", { voice: "af_bella" });
    await t.firstChunk("af_bella");
    expect((await t.post("activate", { voice: "af_bella" })).status).toBe(200);
    expect(config().voice).toBe("af_bella");
    writeFileSync(t.holdFile, "");
  } finally {
    t.cleanup();
  }
});

test("progress total is the priority-window size, so done/total reaches 1 at the window end", async () => {
  const t = await boot({ hold: "af_bella" });
  try {
    const n = (await t.manifest()).chunks.length;
    expect(n).toBeGreaterThanOrEqual(5);
    await t.post("reprocess", { voice: "af_bella", start_chunk: 3 });
    const pending = await waitFor(async () => {
      const m = await t.manifest();
      return m.pending && m.pending.done === 1 ? m.pending : null;
    });
    expect(pending.start_chunk).toBe(3);
    expect(pending.total).toBe(n - 3 + 1);
    writeFileSync(t.holdFile, "");
  } finally {
    t.cleanup();
  }
});

test("a failed manifest copy leaves the active pointer unflipped (409)", async () => {
  const t = await boot();
  try {
    const sessionDir = t.server.sessionDir;
    await t.post("reprocess", { voice: "af_bella" });
    await waitFor(() => (t.voiceManifest("af_bella") || {}).complete === true);
    // a directory squatting on the copy's temp path makes the copy fail
    mkdirSync(join(sessionDir, "manifest.json.tmp"));
    expect((await t.post("activate", { voice: "af_bella" })).status).toBe(409);
    expect(readJson(join(sessionDir, "session.json")).active_voice).toBe("af_heart");
    expect((await t.manifest()).voice).toBe("af_heart");
    rmdirSync(join(sessionDir, "manifest.json.tmp"));
    expect((await t.post("activate", { voice: "af_bella" })).status).toBe(200);
    expect(readJson(join(sessionDir, "session.json")).active_voice).toBe("af_bella");
  } finally {
    t.cleanup();
  }
});
