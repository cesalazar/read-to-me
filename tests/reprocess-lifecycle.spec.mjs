// Reprocess lifecycle regression: voice-change reprocessing must keep the
// registered session loadable on the same SID while NEVER flipping the
// active voice or the root manifest — the pending state is an injected
// block plus a real per-voice manifest under voices/<id>/. The swap-time
// pointer flip is the player's separate POST /activate. Exercises the real
// server, real reprocess route, real HTTP and filesystem; only the
// synthesis worker is replaced by a controlled test adapter (delayed /
// failing) via the test-only tests/reprocess_serve.py bootstrap, which
// runs the actual `rtt.py serve` CLI.
import { test, expect } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureFixture, startServer, freePort } from "./helpers.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = ROOT.endsWith("tests") ? resolve(ROOT, "..") : ROOT;
const SERVE_ENTRY = join(REPO, "tests", "reprocess_serve.py");

test.beforeAll(async () => { await ensureFixture(); });

function adapterEnv(extra = {}) {
  return extra;
}

async function manifest(base, prefix) {
  const response = await fetch(`${base}${prefix}/manifest.json`);
  return { status: response.status, body: response.ok ? await response.json() : null };
}

async function voices(base, prefix) {
  const response = await fetch(`${base}${prefix}/voices.json`);
  return response.json();
}

async function waitForManifest(base, prefix, predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await manifest(base, prefix);
    if (last.body && predicate(last.body)) return last.body;
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error(
    `timed out waiting for manifest condition at ${prefix}/manifest.json ` +
    `(last status ${last && last.status}, body ${JSON.stringify(last && last.body)})`,
  );
}

async function waitForPendingClear(base, prefix, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = "unset";
  while (Date.now() < deadline) {
    last = (await voices(base, prefix)).pending;
    if (last === null || last === undefined) return;
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error(`pending never cleared at ${prefix}/voices.json (last: ${JSON.stringify(last)})`);
}

async function waitForFile(path, predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = JSON.parse(readFileSync(path, "utf8"));
      if (predicate(last)) return last;
    } catch (_) { /* not there yet */ }
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error(`timed out waiting for ${path} (last: ${JSON.stringify(last)})`);
}

test("reprocess renders into voices/<new>/ without flipping the active voice; activate performs the swap on the same SID", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "read-to-me-reprocess-"));
  const releaseFile = join(tempRoot, "release");
  const port = freePort();
  const server = await startServer(port, { voice: "af_heart" },
    { serveEntry: SERVE_ENTRY,
      env: adapterEnv({ RTT_TEST_SYNTH_RELEASE_FILE: releaseFile }) });
  try {
    const base = `http://127.0.0.1:${port}`;
    const sid = (await (await fetch(`${base}/session`)).text()).trim();
    const prefix = `/session/${encodeURIComponent(sid)}`;
    const sessionDir = server.sessionDir;
    const activeBefore = (await manifest(base, prefix)).body;
    expect(activeBefore.complete).toBe(true);
    expect(activeBefore.voice).toBe("af_heart");
    expect(activeBefore.pending).toBeUndefined();

    const ack = await fetch(`${base}${prefix}/reprocess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice: "af_bella" }),
    });
    expect(ack.status).toBe(200);
    expect(await ack.json())
      .toEqual({ reprocessing: true, voice: "af_bella", start_chunk: 1 });

    // The adapter is still blocked on the release file, so the pending
    // window is strictly longer than the former fixed 600ms client delay.
    await new Promise(r => setTimeout(r, 800));
    expect(existsSync(releaseFile)).toBe(false);

    // Scoped identity and manifest stay 200 on the SAME SID; the root
    // manifest is STILL the complete active voice (never flipped) with an
    // injected pending block describing the in-flight reprocess.
    const identity = await fetch(`${base}${prefix}/session`);
    expect(identity.status).toBe(200);
    expect((await identity.text()).trim()).toBe(sid);
    const during = await waitForManifest(base, prefix,
      m => m.pending && m.pending.voice === "af_bella" && m.voice === "af_heart");
    expect(during.complete).toBe(true);
    expect(during.pending.error).toBeNull();
    expect(during.pending.start_chunk).toBe(1);
    expect(during.pending.total).toBeGreaterThan(0);
    expect(during.pending.done).toBe(0);
    expect((await fetch(`${base}${prefix}/text.json`)).status).toBe(200);

    // The pending state is also a real per-voice manifest on disk.
    const pendingFile = await waitForFile(
      join(sessionDir, "voices", "af_bella", "manifest.json"),
      m => m.complete === false && m.voice === "af_bella");
    expect(pendingFile.chunks).toEqual([]);
    expect(pendingFile.full).toBeUndefined();

    // voices.json exposes the pending voice separately from current.
    const duringVoices = await voices(base, prefix);
    expect(duringVoices.current).toBe("af_heart");
    expect(duringVoices.pending).toBe("af_bella");

    // Release generation: the new voice completes on disk, the pending
    // block clears, and the active voice STILL has not moved.
    writeFileSync(releaseFile, "");
    await waitForFile(join(sessionDir, "voices", "af_bella", "manifest.json"),
      m => m.complete === true && m.voice === "af_bella");
    await waitForPendingClear(base, prefix);
    const stillActive = (await manifest(base, prefix)).body;
    expect(stillActive.voice).toBe("af_heart");
    expect(stillActive.complete).toBe(true);

    // Swap-time pointer flip (player-initiated): root manifest becomes a
    // real copy of the new voice's manifest on the same SID.
    const act = await fetch(`${base}${prefix}/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice: "af_bella" }),
    });
    expect(act.status).toBe(200);
    expect(await act.json()).toEqual({ active: "af_bella" });
    const swapped = await waitForManifest(base, prefix,
      m => m.complete === true && m.voice === "af_bella" && !m.pending);
    expect(swapped.chunks.length).toBeGreaterThan(0);
    expect(swapped.full).toBeDefined();
    const sessionJson = JSON.parse(readFileSync(join(sessionDir, "session.json"), "utf8"));
    expect(sessionJson.active_voice).toBe("af_bella");
    const audio = await fetch(`${base}${prefix}/audio/${swapped.full.file}`);
    expect(audio.status).toBe(200);
    expect((await (await fetch(`${base}${prefix}/session`)).text()).trim()).toBe(sid);
  } finally {
    server.kill();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("a worker that dies during reprocess publishes an honest terminal error in the pending block without touching the active voice", async () => {
  const port = freePort();
  const server = await startServer(port, { voice: "af_heart" },
    { serveEntry: SERVE_ENTRY, env: adapterEnv({ RTT_TEST_SYNTH_FAIL: "1" }) });
  try {
    const base = `http://127.0.0.1:${port}`;
    const sid = (await (await fetch(`${base}/session`)).text()).trim();
    const prefix = `/session/${encodeURIComponent(sid)}`;

    const ack = await fetch(`${base}${prefix}/reprocess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice: "af_bella" }),
    });
    expect(ack.status).toBe(200);

    // Terminal failure surfaces in the injected pending block; the root
    // manifest stays the complete active voice and the session stays
    // loadable on the same SID (not deleted, not 404).
    const failed = await waitForManifest(base, prefix,
      m => m.pending && typeof m.pending.error === "string" && m.pending.error.length > 0);
    expect(failed.complete).toBe(true);
    expect(failed.voice).toBe("af_heart");
    expect(failed.pending.voice).toBe("af_bella");
    const identity = await fetch(`${base}${prefix}/session`);
    expect(identity.status).toBe(200);
    expect((await identity.text()).trim()).toBe(sid);

    // The per-voice manifest carries the terminal error too, and the
    // voices.json pending marker still points at the failed voice.
    const failedVoices = await voices(base, prefix);
    expect(failedVoices.pending).toBe("af_bella");

    // Revert: cancel clears the runtime pending block; the active voice
    // and its audio are untouched.
    const cancel = await fetch(`${base}${prefix}/reprocess/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(cancel.status).toBe(200);
    expect(await cancel.json()).toEqual({ cancelled: true });
    const afterCancel = await waitForManifest(base, prefix, m => !m.pending);
    expect(afterCancel.voice).toBe("af_heart");
    expect(afterCancel.complete).toBe(true);
    const audio = await fetch(`${base}${prefix}/audio/${afterCancel.full.file}`);
    expect(audio.status).toBe(200);
  } finally {
    server.kill();
  }
});

test("an unknown voice is rejected without touching the existing recording", async () => {
  const port = freePort();
  const server = await startServer(port, { voice: "af_heart" },
    { serveEntry: SERVE_ENTRY, env: adapterEnv() });
  try {
    const base = `http://127.0.0.1:${port}`;
    const sid = (await (await fetch(`${base}/session`)).text()).trim();
    const prefix = `/session/${encodeURIComponent(sid)}`;

    const before = (await manifest(base, prefix)).body;
    expect(before.complete).toBe(true);

    const rejected = await fetch(`${base}${prefix}/reprocess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice: "zz_not_a_voice" }),
    });
    expect(rejected.status).toBe(200);
    const body = await rejected.json();
    expect(body.error).toBe("unknown voice");
    expect(body.reprocessing).toBeUndefined();

    const after = (await manifest(base, prefix)).body;
    expect(after).toEqual(before);
    const audio = await fetch(`${base}${prefix}/audio/${before.full.file}`);
    expect(audio.status).toBe(200);
  } finally {
    server.kill();
  }
});

test("unregistered and deleted sessions remain 404 during reprocessing", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "read-to-me-404-"));
  const port = freePort();
  // the worker stays blocked (release file never appears): a reprocess is
  // genuinely in flight while the session directory disappears
  const server = await startServer(port, { voice: "af_heart" },
    { serveEntry: SERVE_ENTRY,
      env: adapterEnv({ RTT_TEST_SYNTH_RELEASE_FILE: join(tempRoot, "never") }) });
  try {
    const base = `http://127.0.0.1:${port}`;
    const unregistered = await fetch(`${base}/session/not-registered/manifest.json`);
    expect(unregistered.status).toBe(404);

    const sid = (await (await fetch(`${base}/session`)).text()).trim();
    const prefix = `/session/${encodeURIComponent(sid)}`;
    const ack = await fetch(`${base}${prefix}/reprocess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice: "af_bella" }),
    });
    expect(ack.status).toBe(200);
    rmSync(server.sessionDir, { recursive: true, force: true });
    const deleted = await fetch(`${base}${prefix}/manifest.json`);
    expect(deleted.status).toBe(404);
    const unregisteredReprocess = await fetch(`${base}/session/not-registered/reprocess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice: "af_bella" }),
    });
    expect(unregisteredReprocess.status).toBe(404);
  } finally {
    server.kill();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
