// Shared harness: builds a small fixture session once (via the engine
// worker) and boots `rtt.py serve` on an ephemeral port per test group.
import { createHash } from "node:crypto";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = ROOT.endsWith("tests") ? resolve(ROOT, "..") : ROOT;
const FIXTURE_DIR = join(ROOT, "tests", ".fixture-session");
const DOC = join(ROOT, "tests", ".fixture-doc.md");

const FIXTURE_SOURCE_MARKER = ".fixture-source-sha256";

const FIXTURE_DOC = `# Fixture book

The first paragraph mentions the harbor so alignment has anchors. The lighthouse keeps time. Every sentence ends with a period.

## Instruments

The second section talks about compasses and charts. Sailors read them at dusk.
The tide turns twice a day.

The final paragraph returns to the harbor. The lighthouse blinks. The book ends here.
`;

function fixtureCacheIsCurrent() {
  const manifestPath = join(FIXTURE_DIR, "manifest.json");
  const sourceMarkerPath = join(FIXTURE_DIR, FIXTURE_SOURCE_MARKER);
  if (!existsSync(manifestPath) || !existsSync(sourceMarkerPath)) return false;
  const manifest = JSON.parse(readFileSync(manifestPath));
  const sourceHash = createHash("sha256").update(FIXTURE_DOC).digest("hex");
  return manifest.complete && manifest.full &&
    readFileSync(sourceMarkerPath, "utf8") === sourceHash;
}

export async function ensureFixture() {
  const lockPath = FIXTURE_DIR + ".lock";
  let ownsLock = false;
  while (!ownsLock) {
    try {
      mkdirSync(lockPath);
      ownsLock = true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (fixtureCacheIsCurrent()) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  try {
    if (fixtureCacheIsCurrent()) return;
  rmSync(FIXTURE_DIR, { recursive: true, force: true });
  mkdirSync(FIXTURE_DIR, { recursive: true });
  writeFileSync(DOC, FIXTURE_DOC);

  const rttDir = join(REPO, "scripts");
  const py = execFileSync("python3", ["-c", "import rtt; print(rtt.kokoro_paths()['python'])"],
    { cwd: rttDir, encoding: "utf8" }).trim();
  if (!existsSync(py)) {
    throw new Error("engine venv missing — run: python3 scripts/rtt.py setup");
  }
  // chunks via the module (unit lists), then the worker for synthesis
  const chunkJson = execFileSync(py, [join(rttDir, "kokoro_worker.py")], {
    cwd: rttDir,
    input: JSON.stringify({
      chunks: [
        ["Fixture book"],
        ["The first paragraph mentions the harbor so alignment has anchors.",
         "The lighthouse keeps time.",
         "Every sentence ends with a period."],
        ["Instruments"],
        ["The second section talks about compasses and charts.",
         "Sailors read them at dusk.",
         "The tide turns twice a day."],
        ["The final paragraph returns to the harbor.",
         "The lighthouse blinks.",
         "The book ends here."],
      ],
      voice: "af_heart",
      speed: 1.0,
      threads: 4,
      model: join(process.env.HOME, ".cache", "read-to-me", "models",
                  "kokoro-v1.0.int8.onnx"),
      voices: join(process.env.HOME, ".cache", "read-to-me", "models",
                   "voices-v1.0.bin"),
      chunkDir: FIXTURE_DIR,
      docPath: DOC,
    }),
  }).toString();
  const stats = JSON.parse(chunkJson.trim().split("\n").pop());
  if (!stats.out) throw new Error("fixture synthesis failed: " + chunkJson);
  writeFileSync(
    join(FIXTURE_DIR, FIXTURE_SOURCE_MARKER),
    createHash("sha256").update(FIXTURE_DOC).digest("hex"),
  );
  } finally {
    rmSync(lockPath, { recursive: true, force: true });
  }
}

export function createProjectContext() {
  const temporaryRoot = mkdtempSync(join(tmpdir(), "read-to-me-project-"));
  const projectRoot = join(temporaryRoot, "project");
  mkdirSync(projectRoot, { recursive: true });
  return {
    projectRoot,
    cleanup: () => rmSync(temporaryRoot, { recursive: true, force: true }),
  };
}

export async function startServer(port, settings = {}, options = {}) {
  // Each server gets a disposable config/project unless the caller supplies a
  // project. Default sessions live in that project so event logs stay isolated.
  const temporaryRoot = mkdtempSync(join(tmpdir(), "read-to-me-test-"));
  const projectRoot = options.projectRoot || join(temporaryRoot, "project");
  mkdirSync(projectRoot, { recursive: true });
  const cfgPath = join(temporaryRoot, "config.json");
  writeFileSync(cfgPath, JSON.stringify({ autostart: false, ...settings }));

  const sessionDir = resolve(options.sessionDir || join(
    projectRoot, ".read-to-me", "sessions", "fixture-session",
  ));
  if (!options.sessionDir && !existsSync(join(sessionDir, "manifest.json"))) {
    mkdirSync(sessionDir, { recursive: true });
    // Copy only fixture payload. Event/lock/session artifacts belong to the
    // project session and must never leak in from the shared synthesis fixture.
    for (const name of readdirSync(FIXTURE_DIR)) {
      if (name === "events.jsonl" || name.endsWith(".lock") ||
          name === "session.json" || name === FIXTURE_SOURCE_MARKER) continue;
      cpSync(join(FIXTURE_DIR, name), join(sessionDir, name), { recursive: true });
    }
  }

  const entry = options.serveEntry || join(REPO, "scripts", "rtt.py");
  const args = [entry, "serve", sessionDir];
  if (!options.omitSource) args.push(options.sourcePath || DOC);
  args.push("--port", String(port));
  if (!options.omitProject) args.push("--project", projectRoot);
  const proc = spawn("python3", args, {
    stdio: "pipe",
    env: { ...process.env, RTT_CONFIG: cfgPath, BROWSER: "true", ...options.env },
  });
  let stderr = "";
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", chunk => { stderr += chunk; });
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    rmSync(temporaryRoot, { recursive: true, force: true });
  };
  proc.once("exit", cleanup);
  proc.once("error", cleanup);
  // wait for readiness
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/manifest.json`);
      if (res.ok) {
        proc.projectRoot = projectRoot;
        proc.configPath = cfgPath;
        proc.sessionDir = sessionDir;
        proc.cleanup = cleanup;
        return proc;
      }
    } catch (_) { /* not up yet */ }
    if (proc.exitCode !== null) break;
    await new Promise(r => setTimeout(r, 100));
  }
  const exitCode = proc.exitCode;
  if (exitCode === null) proc.kill();
  cleanup();
  throw new Error(
    `fixture server did not start on port ${port}` +
    (exitCode === null ? "" : ` (exit ${exitCode})`) +
    (stderr ? `\n${stderr.trimEnd()}` : ""),
  );
}

const PORT_RANGE_START = 20_000;
const PORT_RANGE_SIZE = 10_000;
const PORT_PROBE = [
  "import errno, socket, sys",
  "s = socket.socket()",
  "try:",
  "    s.bind(('127.0.0.1', int(sys.argv[1])))",
  "except OSError as error:",
  "    if error.errno == errno.EADDRINUSE:",
  "        sys.exit(1)",
  "    raise",
  "finally:",
  "    s.close()",
].join("\n");
const PORT_BLOCK_SIZE = 250;
const parallelIndex = Number(process.env.TEST_PARALLEL_INDEX);
const hasWorkerBlock = Number.isInteger(parallelIndex) &&
  parallelIndex >= 0 && parallelIndex < PORT_RANGE_SIZE / PORT_BLOCK_SIZE;
const portBlockStart = hasWorkerBlock ? parallelIndex * PORT_BLOCK_SIZE : 0;
const portBlockSize = hasWorkerBlock ? PORT_BLOCK_SIZE : PORT_RANGE_SIZE;
const usedPorts = new Set();
let nextPortOffset = hasWorkerBlock
  ? portBlockStart
  : (process.pid * 7_919) % PORT_RANGE_SIZE;

// Playwright workers get disjoint 250-port blocks to avoid cross-worker
// probe-then-bind races. Outside Playwright, spread candidates by PID.
const portStep = hasWorkerBlock ? 1 : 7_919;

export function freePort() {
  for (let attempts = 0; attempts < portBlockSize; attempts++) {
    const port = PORT_RANGE_START + nextPortOffset;
    nextPortOffset = hasWorkerBlock
      ? portBlockStart + ((nextPortOffset - portBlockStart + 1) % portBlockSize)
      : (nextPortOffset + portStep) % PORT_RANGE_SIZE;
    if (usedPorts.has(port)) continue;

    const probe = spawnSync("python3", ["-c", PORT_PROBE, String(port)], {
      encoding: "utf8",
      stdio: ["ignore", "ignore", "pipe"],
    });
    if (probe.error) throw probe.error;
    if (probe.status === 0) {
      usedPorts.add(port);
      return port;
    }
    if (probe.status !== 1) {
      throw new Error(
        `test port probe failed for ${port}: ${probe.stderr || probe.signal}`,
      );
    }
  }
  throw new Error("no available test port in 20000-29999");
}

export { DOC, FIXTURE_DIR, REPO };
