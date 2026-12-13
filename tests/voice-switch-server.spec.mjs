// Server-side voice/language switching contract: curated catalog shape,
// per-voice storage with active pointer, legacy migration, nested file
// serving with traversal rejection, priority ordering + skip-existing in
// the real worker, and the cancel/activate endpoints.
import { test, expect } from "@playwright/test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureFixture, startServer, freePort, createProjectContext, DOC, REPO } from "./helpers.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVE_ENTRY = join(REPO, "tests", "reprocess_serve.py");
const WORKER = join(REPO, "scripts", "kokoro_worker.py");
const ENGINE = {
  py: join(process.env.HOME, ".cache", "read-to-me", "engine-venv", "bin", "python"),
  model: join(process.env.HOME, ".cache", "read-to-me", "models", "kokoro-v1.0.int8.onnx"),
  voices: join(process.env.HOME, ".cache", "read-to-me", "models", "voices-v1.0.bin"),
};

test.beforeAll(async () => { await ensureFixture(); });

function adapterEnv(extra = {}) {
  return extra;
}

async function manifestBody(base, prefix = "") {
  const response = await fetch(`${base}${prefix}/manifest.json`);
  return { status: response.status, body: response.ok ? await response.json() : null };
}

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

/* ---- real worker: priority order + skip-existing ---- */

const workerJob = (outDir, relPrefix, extra = {}) => JSON.stringify({
  chunks: [
    ["Alpha sentence one."],
    ["Bravo sentence two."],
    ["Charlie sentence three."],
  ],
  voice: "af_heart",
  lang: "en-us",
  speed: 1.0,
  threads: 2,
  model: ENGINE.model,
  voices: ENGINE.voices,
  out_dir: outDir,
  relPrefix,
  ...extra,
});

function runWorker(jobJson, timeoutMs = 240000) {
  const res = spawnSync(ENGINE.py, [WORKER], {
    input: jobJson, encoding: "utf8", timeout: timeoutMs,
  });
  expect(res.status, res.stderr).toBe(0);
  const lines = res.stdout.trim().split("\n").filter(Boolean).map(l => JSON.parse(l));
  const progress = lines.filter(m => m.done !== undefined && m.chunk !== undefined);
  const stats = lines.find(m => m.audioSeconds !== undefined);
  expect(stats, `worker stats line in: ${res.stdout}`).toBeTruthy();
  return { progress, stats };
}

test("worker honors start_chunk priority order and skip-existing for A→B→A reuse", () => {
  if (!existsSync(ENGINE.py)) test.skip(true, "engine venv missing");
  test.setTimeout(600_000);
  const root = mkdtempSync(join(tmpdir(), "read-to-me-worker-order-"));
  try {
    const outA = join(root, "voices", "af_heart");
    const prefixA = "voices/af_heart/";

    // Baseline full render of voice A: priority order is identity here.
    const first = runWorker(workerJob(outA, prefixA));
    expect(first.progress.map(p => p.chunk)).toEqual([1, 2, 3]);
    expect(first.progress.map(p => p.done)).toEqual([1, 2, 3]);
    expect(first.stats.chunks).toBe(3);

    // Priority: delete chunk 2, restart at start_chunk=2. The priority
    // window (2, then 3) must synthesize BEFORE backfill (1), and the
    // still-present chunks 1 and 3 must be skipped, not re-synthesized.
    rmSync(join(outA, "chunk_0002.wav"));
    const stat1 = readFileSync(join(outA, "chunk_0001.wav"));
    const second = runWorker(workerJob(outA, prefixA, { start_chunk: 2 }));
    expect(second.progress.map(p => p.chunk)).toEqual([2, 3]);
    expect(second.progress.map(p => p.done)).toEqual([1, 2]);
    // "total" is the priority-window size (chunks 2..3), so done/total
    // reaches 1 exactly when the window completes
    expect(second.progress.map(p => p.total)).toEqual([2, 2]);
    expect(second.stats.chunks).toBe(3);
    expect(readFileSync(join(outA, "chunk_0001.wav")).equals(stat1)).toBe(true);

    // A→B→A: render B, then switch back to A with nothing deleted —
    // every chunk is reused, synthesis time collapses to zero, and the
    // manifest is still complete with session-root-relative paths.
    const outB = join(root, "voices", "bf_emma");
    runWorker(workerJob(outB, "voices/bf_emma/", { voice: "bf_emma", lang: "en-gb" }));
    const statA1 = readFileSync(join(outA, "chunk_0001.wav"));
    const third = runWorker(workerJob(outA, prefixA, { start_chunk: 1 }));
    expect(third.progress.map(p => p.chunk)).toEqual([1, 2, 3]);
    expect(third.stats.synthS).toBe(0);
    expect(readFileSync(join(outA, "chunk_0001.wav")).equals(statA1)).toBe(true);
    const manifest = JSON.parse(readFileSync(join(outA, "manifest.json"), "utf8"));
    expect(manifest.complete).toBe(true);
    expect(manifest.voice).toBe("af_heart");
    expect(manifest.chunks.map(c => c.file))
      .toEqual(["voices/af_heart/chunk_0001.wav",
                "voices/af_heart/chunk_0002.wav",
                "voices/af_heart/chunk_0003.wav"]);
    expect(manifest.full.file).toBe("voices/af_heart/full.wav");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("worker reuse is keyed by chunk number, text and speed (repeated texts, speed change, text-less entries)", () => {
  if (!existsSync(ENGINE.py)) test.skip(true, "engine venv missing");
  test.setTimeout(600_000);
  const root = mkdtempSync(join(tmpdir(), "read-to-me-worker-reuse-"));
  try {
    const out = join(root, "voices", "af_heart");
    const prefix = "voices/af_heart/";
    const job = (extra = {}) => workerJob(out, prefix, {
      chunks: [["Examples"], ["Alpha sentence one."], ["Examples"]], ...extra });
    const files = () => JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"))
      .chunks.map(c => c.file);
    const all = [1, 2, 3].map(n => `${prefix}chunk_000${n}.wav`);

    runWorker(job());
    expect(files()).toEqual(all);

    // re-run: the repeated 'Examples' text must reuse its OWN chunk's
    // file, never the first entry's (no duplicated file in the manifest)
    const again = runWorker(job());
    expect(again.stats.synthS).toBe(0);
    expect(files()).toEqual(all);

    // a speed change invalidates every prior chunk
    const before = readFileSync(join(out, "chunk_0002.wav"));
    const faster = runWorker(job({ speed: 1.3 }));
    expect(faster.stats.synthS).toBeGreaterThan(0);
    expect(readFileSync(join(out, "chunk_0002.wav")).equals(before)).toBe(false);
    expect(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")).speed).toBe(1.3);

    // a prior entry without 'text' is re-synthesized, not a KeyError
    const manifestPath = join(out, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    delete manifest.chunks[1].text;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const textless = runWorker(job({ speed: 1.3 }));
    expect(textless.stats.chunks).toBe(3);
    expect(files()).toEqual(all);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a resumed worker keeps every reusable chunk in the manifest while it synthesizes", async () => {
  if (!existsSync(ENGINE.py)) test.skip(true, "engine venv missing");
  test.setTimeout(600_000);
  const root = mkdtempSync(join(tmpdir(), "read-to-me-worker-resume-"));
  try {
    const out = join(root, "voices", "af_heart");
    const prefix = "voices/af_heart/";
    runWorker(workerJob(out, prefix));
    // chunk 2 is gone: restarting at it synthesizes 2 FIRST, then 3 and 1
    // (both reusable). The manifest written right after chunk 2 must
    // already list all three.
    rmSync(join(out, "chunk_0002.wav"));
    const seen = await new Promise((resolve, reject) => {
      const child = spawn(ENGINE.py, [WORKER], { stdio: ["pipe", "pipe", "inherit"] });
      let buf = "", first = null;
      child.stdout.on("data", d => {
        buf += d;
        if (first === null && buf.includes("\n")) {
          first = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"))
            .chunks.map(c => c.file);
        }
      });
      child.on("error", reject);
      child.on("close", () => resolve(first));
      child.stdin.end(workerJob(out, prefix, { start_chunk: 2 }));
    });
    expect(seen).toEqual(["voices/af_heart/chunk_0001.wav",
                          "voices/af_heart/chunk_0002.wav",
                          "voices/af_heart/chunk_0003.wav"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ---- cancel endpoint ---- */

test("reprocess/cancel stops the worker, clears pending, and preserves partial media and the active voice", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "read-to-me-cancel-"));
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

    const ack = await fetch(`${base}${prefix}/reprocess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice: "af_bella" }),
    });
    expect(ack.status).toBe(200);
    await waitFor(async () => {
      const m = (await manifestBody(base, prefix)).body;
      return m && m.pending && m.pending.voice === "af_bella" ? m : null;
    });

    const cancel = await fetch(`${base}${prefix}/reprocess/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(cancel.status).toBe(200);
    expect(await cancel.json()).toEqual({ cancelled: true });

    // Pending cleared, active voice untouched, partial dir kept for resume.
    const after = (await manifestBody(base, prefix)).body;
    expect(after.pending).toBeUndefined();
    expect(after.voice).toBe("af_heart");
    expect(after.complete).toBe(true);
    const vjson = await (await fetch(`${base}${prefix}/voices.json`)).json();
    expect(vjson.pending).toBeNull();
    expect(existsSync(join(sessionDir, "voices", "af_bella", "manifest.json"))).toBe(true);

    // The killed worker must not publish failure or completion afterwards.
    writeFileSync(releaseFile, "");
    await new Promise(r => setTimeout(r, 1500));
    const later = (await manifestBody(base, prefix)).body;
    expect(later.pending).toBeUndefined();
    expect(later.voice).toBe("af_heart");
    expect(later.complete).toBe(true);
    const partial = JSON.parse(
      readFileSync(join(sessionDir, "voices", "af_bella", "manifest.json"), "utf8"));
    expect(partial.complete).toBe(false);
    expect(partial.error).toBeUndefined();
  } finally {
    server.kill();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

/* ---- activate endpoint + pending injection + start_chunk ---- */

test("activate flips the active pointer only after chunks exist; pending block reports start_chunk", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "read-to-me-activate-"));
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

    const ack = await fetch(`${base}${prefix}/reprocess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice: "af_bella", start_chunk: 3 }),
    });
    expect(ack.status).toBe(200);
    expect(await ack.json())
      .toEqual({ reprocessing: true, voice: "af_bella", start_chunk: 3 });

    const during = await waitFor(async () => {
      const m = (await manifestBody(base, prefix)).body;
      return m && m.pending && m.pending.voice === "af_bella" ? m : null;
    });
    expect(during.pending.start_chunk).toBe(3);
    expect(during.pending.total).toBeGreaterThanOrEqual(3);
    expect(during.pending.done).toBe(0);
    expect(during.pending.error).toBeNull();

    // No chunks yet: activation is refused (409), for both the pending
    // voice and a voice that was never synthesized.
    for (const voice of ["af_bella", "em_alex"]) {
      const early = await fetch(`${base}${prefix}/activate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ voice }),
      });
      expect(early.status).toBe(409);
    }

    // Release: backfill included, the pending voice completes.
    writeFileSync(releaseFile, "");
    await waitFor(() => {
      try {
        const m = JSON.parse(
          readFileSync(join(sessionDir, "voices", "af_bella", "manifest.json"), "utf8"));
        return m.complete === true ? m : null;
      } catch (_) { return null; }
    });

    const act = await fetch(`${base}${prefix}/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice: "af_bella" }),
    });
    expect(act.status).toBe(200);
    expect(await act.json()).toEqual({ active: "af_bella" });

    const swapped = await waitFor(async () => {
      const m = (await manifestBody(base, prefix)).body;
      return m && m.voice === "af_bella" && m.complete === true && !m.pending ? m : null;
    });
    expect(swapped.chunks.length).toBeGreaterThan(0);
    const sessionJson = JSON.parse(readFileSync(join(sessionDir, "session.json"), "utf8"));
    expect(sessionJson.active_voice).toBe("af_bella");
    const vjson = await (await fetch(`${base}${prefix}/voices.json`)).json();
    expect(vjson.current).toBe("af_bella");
    expect(vjson.pending).toBeNull();
  } finally {
    server.kill();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

/* ---- legacy flat-layout migration ---- */

test("a legacy flat-layout session is migrated to per-voice storage with prefixed manifest paths", async () => {
  const context = createProjectContext();
  const sessionDir = join(context.projectRoot, ".read-to-me", "sessions", "legacy-fixture");
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, "session.json"), JSON.stringify({
    id: "legacy-fixture", voice: "af_heart", title: "Legacy",
  }));
  writeFileSync(join(sessionDir, "manifest.json"), JSON.stringify({
    complete: true,
    chunks: [{ file: "chunk_0001.wav", subs: null, text: "Legacy chunk.", duration: 1.0 }],
    full: { file: "full.wav", subs: null, duration: 1.0 },
    voice: "af_heart", speed: 1.0,
  }));
  writeFileSync(join(sessionDir, "chunk_0001.wav"), "legacy chunk bytes");
  writeFileSync(join(sessionDir, "full.wav"), "legacy full bytes");
  writeFileSync(join(sessionDir, "narration.txt"), readFileSync(DOC, "utf8"));

  const port = freePort();
  const server = await startServer(port, { voice: "af_heart" },
    { serveEntry: SERVE_ENTRY, sessionDir, env: adapterEnv() });
  try {
    const base = `http://127.0.0.1:${port}`;

    // Media moved, never copied: root-level files are gone.
    expect(existsSync(join(sessionDir, "voices", "af_heart", "chunk_0001.wav"))).toBe(true);
    expect(existsSync(join(sessionDir, "voices", "af_heart", "full.wav"))).toBe(true);
    expect(existsSync(join(sessionDir, "chunk_0001.wav"))).toBe(false);
    expect(existsSync(join(sessionDir, "full.wav"))).toBe(false);

    // Root manifest rewritten with session-root-relative paths, and
    // session.json gained the active pointer.
    const manifest = JSON.parse(readFileSync(join(sessionDir, "manifest.json"), "utf8"));
    expect(manifest.chunks[0].file).toBe("voices/af_heart/chunk_0001.wav");
    expect(manifest.full.file).toBe("voices/af_heart/full.wav");
    const sessionJson = JSON.parse(readFileSync(join(sessionDir, "session.json"), "utf8"));
    expect(sessionJson.active_voice).toBe("af_heart");

    // Nested serving works; the old bare path no longer resolves.
    const nested = await fetch(`${base}/audio/voices/af_heart/chunk_0001.wav`);
    expect(nested.status).toBe(200);
    const encoded = await fetch(`${base}/audio/voices%2faf_heart%2ffull.wav`);
    expect(encoded.status).toBe(200);
    // Bare legacy names still resolve after migration: the server serves
    // the moved copy from the ACTIVE voice dir (d66c862), so a manifest
    // written afterwards by an older worker keeps playing.
    const bare = await fetch(`${base}/audio/chunk_0001.wav`);
    expect(bare.status).toBe(200);
    expect(await bare.text()).toBe("legacy chunk bytes");
  } finally {
    server.kill();
    context.cleanup();
  }
});

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch (_) { return null; }
}

function legacySession(context, id, { sessionVoice, manifestVoice }) {
  const sessionDir = join(context.projectRoot, ".read-to-me", "sessions", id);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, "session.json"),
    JSON.stringify({ id, voice: sessionVoice, title: "Legacy" }));
  writeFileSync(join(sessionDir, "manifest.json"), JSON.stringify({
    complete: true,
    chunks: [{ file: "chunk_0001.wav", subs: null, text: "Legacy chunk.", duration: 1.0 }],
    full: { file: "full.wav", subs: null, duration: 1.0 },
    voice: manifestVoice, speed: 1.0,
  }));
  writeFileSync(join(sessionDir, "narration.txt"), readFileSync(DOC, "utf8"));
  return sessionDir;
}

test("migration names the voice dir after the root manifest voice, not a stale session.json voice", async () => {
  const context = createProjectContext();
  const sessionDir = legacySession(context, "revoiced",
    { sessionVoice: "af_heart", manifestVoice: "af_bella" });
  writeFileSync(join(sessionDir, "chunk_0001.wav"), "bella chunk");
  writeFileSync(join(sessionDir, "full.wav"), "bella full");
  const server = await startServer(freePort(), { voice: "af_heart" },
    { serveEntry: SERVE_ENTRY, sessionDir });
  try {
    expect(readFileSync(join(sessionDir, "voices", "af_bella", "chunk_0001.wav"), "utf8"))
      .toBe("bella chunk");
    expect(existsSync(join(sessionDir, "voices", "af_heart"))).toBe(false);
    expect(readJson(join(sessionDir, "session.json")).active_voice).toBe("af_bella");
    expect(readJson(join(sessionDir, "manifest.json")).chunks[0].file)
      .toBe("voices/af_bella/chunk_0001.wav");
  } finally {
    server.kill();
    context.cleanup();
  }
});

test("an interrupted migration (media already moved) is completed on the next start", async () => {
  const context = createProjectContext();
  const sessionDir = legacySession(context, "interrupted",
    { sessionVoice: "af_heart", manifestVoice: "af_heart" });
  // state after a crash between the media moves and the manifest writes
  mkdirSync(join(sessionDir, "voices", "af_heart"), { recursive: true });
  writeFileSync(join(sessionDir, "voices", "af_heart", "chunk_0001.wav"), "moved chunk");
  writeFileSync(join(sessionDir, "voices", "af_heart", "full.wav"), "moved full");
  const server = await startServer(freePort(), { voice: "af_heart" },
    { serveEntry: SERVE_ENTRY, sessionDir });
  try {
    const voiceManifest = readJson(join(sessionDir, "voices", "af_heart", "manifest.json"));
    expect(voiceManifest.chunks[0].file).toBe("voices/af_heart/chunk_0001.wav");
    expect(readJson(join(sessionDir, "manifest.json")).chunks[0].file)
      .toBe("voices/af_heart/chunk_0001.wav");
    expect(readJson(join(sessionDir, "session.json")).active_voice).toBe("af_heart");
  } finally {
    server.kill();
    context.cleanup();
  }
});

/* ---- voices.json shape + voice_prefs config mechanism ---- */

test("voices.json exposes lang/saved/pending and /settings persists voice_prefs per language", async () => {
  const port = freePort();
  const server = await startServer(port, { voice: "af_heart" }, { env: adapterEnv() });
  try {
    const base = `http://127.0.0.1:${port}`;
    const vjson = await (await fetch(`${base}/voices.json`)).json();
    expect(vjson.current).toBe("af_heart");
    expect(vjson.pending).toBeNull();
    expect(vjson.voices).toHaveLength(25);
    const heart = vjson.voices.find(v => v.id === "af_heart");
    expect(heart).toMatchObject({ name: "Heart", gender: "female",
                                  nationality: "American", lang: "en-us", saved: true });
    expect(vjson.voices.find(v => v.id === "bf_emma").lang).toBe("en-gb");
    const dora = vjson.voices.find(v => v.id === "ef_dora");
    expect(dora).toMatchObject({ name: "Dora", gender: "female",
                                 nationality: "Spanish", lang: "es", saved: false });
    expect(vjson.languages[0]).toEqual({ code: "en-us", label: "English (US)" });
    expect(vjson.languages.map(l => l.code)).toEqual(
      ["en-us", "en-gb", "es", "fr-fr", "hi", "it", "pt", "cmn"]);

    // The settings-save HTTP path persists voice_prefs and returns it.
    const saved = await fetch(`${base}/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice_prefs: { es: "ef_dora", cmn: "zm_yunxi" } }),
    });
    expect(saved.status).toBe(200);
    expect((await saved.json()).voice_prefs).toEqual({ es: "ef_dora", cmn: "zm_yunxi" });
    const onDisk = JSON.parse(readFileSync(server.configPath, "utf8"));
    expect(onDisk.voice_prefs).toEqual({ es: "ef_dora", cmn: "zm_yunxi" });
    expect((await (await fetch(`${base}/settings`)).json()).voice_prefs)
      .toEqual({ es: "ef_dora", cmn: "zm_yunxi" });

    // A later save of ONE language merges (a tab holding a stale map must
    // not erase the other languages' remembered voices).
    const merged = await fetch(`${base}/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice_prefs: { "fr-fr": "ff_siwis" } }),
    });
    expect((await merged.json()).voice_prefs)
      .toEqual({ es: "ef_dora", cmn: "zm_yunxi", "fr-fr": "ff_siwis" });

    // Invalid values are rejected without partial writes.
    const bad = await fetch(`${base}/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice_prefs: { es: "zz_bad" } }),
    });
    expect((await bad.json()).error).toContain("unknown voice");
    const notObj = await fetch(`${base}/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice_prefs: "nope" }),
    });
    expect((await notObj.json()).error).toContain("voice_prefs");
  } finally {
    server.kill();
  }
});

/* ---- traversal rejection ---- */

test("audio/subs serving rejects absolute paths and any .. component", async () => {
  const port = freePort();
  const server = await startServer(port, { voice: "af_heart" }, { env: adapterEnv() });
  try {
    const base = `http://127.0.0.1:${port}`;
    const attempts = [
      `${base}/audio/..%2f..%2fconfig.json`,
      `${base}/audio/voices%2f..%2fsession.json`,
      `${base}/audio/%2fetc%2fhostname`,
      `${base}/subs/..%2ffull.vtt`,
      `${base}/audio/voices/af_heart/..%2f..%2fmanifest.json`,
    ];
    for (const url of attempts) {
      const response = await fetch(url);
      expect(response.status, url).toBe(404);
    }
    // Legitimate nested media still serves.
    const ok = await fetch(`${base}/audio/voices/af_heart/full.wav`);
    expect(ok.status).toBe(200);
  } finally {
    server.kill();
  }
});
