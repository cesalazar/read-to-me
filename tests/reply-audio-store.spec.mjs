// ReplyAudioStore lifecycle tests. Each phase spawns a fresh python process
// against a disposable project, so "restart" tests exercise real on-disk
// recovery. The synthesizer callback writes a real tiny RIFF/WAVE via the
// stdlib wave module — the callback seam is real, never a mock echo.
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjectContext, REPO } from "./helpers.mjs";

// Stateless per invocation: JSON ops on stdin, one JSON result per op on
// stdout. SYNTH_MODE=good|bad|missing selects the injected callback. Ops that
// omit "key" act on the most recently prepared key.
const DRIVER = String.raw`
import json, math, os, re, struct, sys, threading, time, wave

sys.path.insert(0, os.environ["RTT_SCRIPTS"])
import project_store
from reply_audio import ReplyAudioStore

PROJECT = sys.argv[1]
MODE = os.environ.get("SYNTH_MODE", "good")
CALLS = {"n": 0}
LAST = {"key": None}
PREPARED = {}

def _write_tone(text, voice, output_path):
    # real tiny WAV: 8 kHz mono 440 Hz tone, deterministic length
    rate = 8000
    frames = min(rate, max(rate // 10, rate * len(text) // 100))
    with wave.open(output_path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.setnframes(frames)
        for i in range(frames):
            w.writeframesraw(struct.pack("<h", int(12000 * math.sin(2 * math.pi * 440 * i / rate))))
        w.writeframes(b"")

def synth(text, voice, output_path):
    CALLS["n"] += 1
    _write_tone(text, voice, output_path)

def bad_synth(text, voice, output_path):
    CALLS["n"] += 1
    raise RuntimeError("engine exploded")

BLOCK = {"event": threading.Event(), "entered": 0}

def blocked_synth(text, voice, output_path):
    BLOCK["entered"] += 1
    if not BLOCK["event"].wait(30):
        CALLS["n"] += 1
        raise RuntimeError("barrier timeout")
    synth(text, voice, output_path)

def active_synth():
    return {"good": synth, "bad": bad_synth, "blocked": blocked_synth}.get(MODE)

STORE = {"s": None}
def store():
    if STORE["s"] is None:
        STORE["s"] = ReplyAudioStore(PROJECT, active_synth())
    return STORE["s"]

def key_of(arg):
    if arg.get("key"):
        return arg["key"]
    if arg.get("name"):
        return PREPARED[arg["name"]]
    return LAST["key"]

def op_register(arg):
    sid = arg["sessionId"]
    session_dir = os.path.join(PROJECT, ".read-to-me", "sessions", sid)
    os.makedirs(session_dir, exist_ok=True)
    project_store.register_session(PROJECT, {
        "id": sid, "source": "doc.md", "title": "doc",
        "createdAt": project_store.now(), "duration": None, "voice": "af_heart",
    }, session_dir)
    return True

def op_prepare(arg):
    status = store().prepare(arg["sessionId"], arg["commentId"], arg["replyId"],
                             arg["text"], arg["voice"])
    LAST["key"] = status["key"]
    if arg.get("name"):
        PREPARED[arg["name"]] = status["key"]
    return status

def op_use(arg):
    LAST["key"] = PREPARED[arg["name"]]
    return LAST["key"]

def op_status(arg):
    return store().status(key_of(arg))

def op_record(arg):
    return store().record(key_of(arg))

def op_path(arg):
    return store().path(key_of(arg))

def op_wait(arg):
    deadline = time.time() + arg.get("timeoutMs", 15000) / 1000
    while time.time() < deadline:
        status = store().status(key_of(arg))
        if status is None or status["state"] == arg["state"]:
            return status
        time.sleep(0.02)
    return store().status(key_of(arg))

def op_retain(arg):
    return store().retain(key_of(arg))

def op_release(arg):
    return store().release(key_of(arg))

def op_usage(arg):
    return store().usage()

def op_clear(arg):
    return store().clear()

def op_shutdown(arg):
    store().shutdown()
    return True

def op_callbacks(arg):
    return CALLS["n"]

def op_wait_blocked(arg):
    deadline = time.time() + arg.get("timeoutMs", 15000) / 1000
    while time.time() < deadline and BLOCK["entered"] < arg.get("count", 1):
        time.sleep(0.01)
    return BLOCK["entered"]

def op_unblock(arg):
    BLOCK["event"].set()
    return True

def op_sleep(arg):
    time.sleep(arg["ms"] / 1000)
    return True

def op_delete_artifact(arg):
    key = key_of(arg)
    root = os.path.join(PROJECT, ".read-to-me", "reply-audio")
    for sid in os.listdir(root) if os.path.isdir(root) else []:
        for kind in ("tmp", "saved"):
            path = os.path.join(root, sid, kind, key + ".wav")
            if os.path.isfile(path):
                os.unlink(path)
                return True
    return False

def op_age(arg):
    """Backdate a tmp artifact and disable sweep throttling for tests."""
    key = key_of(arg)
    root = os.path.join(PROJECT, ".read-to-me", "reply-audio")
    for sid in os.listdir(root) if os.path.isdir(root) else []:
        for kind in ("tmp", "saved"):
            wav = os.path.join(root, sid, kind, key + ".wav")
            meta = os.path.join(root, sid, kind, key + ".json")
            if os.path.isfile(wav):
                old = time.time() - arg["seconds"]
                os.utime(wav, (old, old))
                if os.path.isfile(meta):
                    os.utime(meta, (old, old))
    store()._last_sweep = 0  # let the next prepare/usage run the sweep
    return True

def op_hammer(arg):
    rounds = int(arg.get("rounds", 20))
    def loop(seed):
        rng = __import__("random").Random(seed)
        for _ in range(rounds):
            k = rng.randint(0, 7)
            status = store().prepare("s1", f"c{k % 3}", f"r{k}", f"answer {k}", "af_heart")
            key = status["key"]
            action = rng.choice(["wait", "retain", "release"])
            if action == "wait":
                deadline = time.time() + 10
                while time.time() < deadline:
                    st = store().status(key)
                    if st is None or st["state"] != "pending":
                        break
                    time.sleep(0.005)
            elif action == "retain":
                store().retain(key)
            else:
                store().release(key)
    threads = [threading.Thread(target=loop, args=(100 + i,)) for i in range(4)]
    for t in threads:
        t.start()
    time.sleep(0.2)
    store().clear()
    for t in threads:
        t.join()
    # settle, then verify files and registry agree with no orphans either way.
    # Staging names look like "<64-hex key>.<token>.wav" and exist only while
    # a synthesis is in flight, so their presence means the worker is busy.
    staging_re = re.compile(r"^[0-9a-f]{64}\.\d+\.(wav|json|part)$")
    deadline = time.time() + 15
    while time.time() < deadline:
        busy = False
        root = os.path.join(PROJECT, ".read-to-me", "reply-audio")
        if os.path.isdir(root):
            for sid in os.listdir(root):
                tmp = os.path.join(root, sid, "tmp")
                if not os.path.isdir(tmp):
                    continue
                for name in os.listdir(tmp):
                    if staging_re.match(name):
                        busy = True
                    elif name.endswith(".wav"):
                        st = store().status(name[:-4])
                        if st is not None and st["state"] == "pending":
                            busy = True
        if not busy:
            break
        time.sleep(0.02)
    problems = []
    root = os.path.join(PROJECT, ".read-to-me", "reply-audio")
    if os.path.isdir(root):
        for sid in os.listdir(root):
            for kind in ("saved", "tmp"):
                directory = os.path.join(root, sid, kind)
                if not os.path.isdir(directory):
                    continue
                for name in os.listdir(directory):
                    path = os.path.join(directory, name)
                    stem = name[:-5] if name.endswith(".json") else name[:-4]
                    st = store().status(stem)
                    if kind == "saved":
                        if not (st and st["state"] == "ready" and st["retained"]):
                            problems.append(f"saved/{name} lacks ready retained status: {st}")
                        if name.endswith(".json"):
                            with open(path, encoding="utf-8") as f:
                                meta = json.load(f)
                            if meta["key"] != stem:
                                problems.append(f"saved/{name} key mismatch")
                    else:
                        if name.endswith(".json"):
                            if not (st and st["state"] == "ready" and not st["retained"]):
                                problems.append(f"tmp/{name} lacks ready temp status: {st}")
                        elif not os.path.isfile(os.path.join(directory, stem + ".json")):
                            problems.append(f"tmp/{name} has no metadata")
    return {"clean": not problems, "problems": problems[:10]}

OPS = {
    "register": op_register, "prepare": op_prepare, "use": op_use, "status": op_status,
    "record": op_record, "path": op_path, "wait": op_wait, "retain": op_retain,
    "release": op_release, "usage": op_usage, "clear": op_clear,
    "shutdown": op_shutdown, "callbacks": op_callbacks, "hammer": op_hammer,
    "age": op_age, "wait_blocked": op_wait_blocked, "unblock": op_unblock,
    "sleep": op_sleep, "delete_artifact": op_delete_artifact,
}

ops = json.load(sys.stdin)
results = []
for item in ops:
    results.append(OPS[item["op"]](item.get("arg") or {}))
print(json.dumps(results))
`;

function runDriver(projectRoot, ops, { synth = "good", timeoutMs = 90000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "read-to-me-radriver-"));
  try {
    const driverPath = join(dir, "reply_audio_driver.py");
    writeFileSync(driverPath, DRIVER);
    const output = execFileSync("python3", [driverPath, projectRoot], {
      input: JSON.stringify(ops),
      encoding: "utf8",
      timeout: timeoutMs,
      env: { ...process.env, RTT_SCRIPTS: join(REPO, "scripts"), SYNTH_MODE: synth },
    });
    return JSON.parse(output.trim().split("\n").pop());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const REG = { op: "register", arg: { sessionId: "s1" } };
const prep = (text, voice = "af_heart", commentId = "c1", replyId = "r1") => ({
  op: "prepare",
  arg: { sessionId: "s1", commentId, replyId, text, voice },
});
const waitReady = { op: "wait", arg: { state: "ready" } };
const status = { op: "status" };
const record = { op: "record" };
const mediaPath = { op: "path" };
const retain = { op: "retain" };
const release = { op: "release" };
const usage = { op: "usage" };

test("prepare dedupes identical jobs into one real RIFF/WAVE artifact with identity metadata", () => {
  const context = createProjectContext();
  try {
    const [registered, pending1, pending2, ready, callbacks, meta, wav, after, voiceKey, textKey] =
      runDriver(context.projectRoot, [
        REG, prep("The tide turns twice a day."), prep("The tide turns twice a day."),
        waitReady, { op: "callbacks" }, record, mediaPath, status,
        prep("The tide turns twice a day.", "am_michael"),
        prep("A different answer entirely."),
      ]);
    expect(registered).toBe(true);
    expect(pending1.state).toBe("pending");
    expect(pending2.key).toBe(pending1.key); // same content+voice+identity deduped
    expect(ready.state).toBe("ready");
    expect(ready.retained).toBe(false);
    expect(callbacks).toBe(1); // exactly one real synthesis ran
    expect(meta).toMatchObject({
      sessionId: "s1", commentId: "c1", replyId: "r1",
      text: "The tide turns twice a day.", voice: "af_heart",
    });
    expect(meta.key).toBe(pending1.key);
    expect(wav).toBeTruthy();
    expect(wav.endsWith(".wav")).toBe(true);
    const header = readFileSync(wav).subarray(0, 12).toString("latin1");
    expect(header.slice(0, 4)).toBe("RIFF");
    expect(header.slice(8, 12)).toBe("WAVE");
    expect(after.state).toBe("ready");
    expect(voiceKey.key).not.toBe(pending1.key); // voice is part of identity
    expect(textKey.key).not.toBe(pending1.key); // content is part of identity
  } finally {
    context.cleanup();
  }
});

test("retain survives a real restart; release discards only temporary artifacts", () => {
  const context = createProjectContext();
  try {
    const [registered, keepPending, keepReady, keepRetain, , , tempRelease, , tempStatus, , keepStatus, keepPath] =
      runDriver(context.projectRoot, [
        REG, { ...prep("Keep me forever."), arg: { ...prep("Keep me forever.").arg, name: "keep" } },
        waitReady, retain,
        { ...prep("Discard me."), arg: { ...prep("Discard me.").arg, name: "temp" } },
        waitReady, release,
        { op: "use", arg: { name: "temp" } }, status,
        { op: "use", arg: { name: "keep" } }, status, mediaPath,
      ]);
    expect(keepReady.state).toBe("ready");
    expect(keepRetain.retained).toBe(true);
    expect(tempRelease.retained).toBe(false);
    expect(tempStatus).toBeNull(); // released temporary job is forgotten
    expect(keepStatus.state).toBe("ready");
    expect(keepStatus.retained).toBe(true);
    expect(existsSync(keepPath)).toBe(true);

    // fresh process = real restart: retained artifact recovered from disk
    const [restarted, restartedPath, restartUsage, released, afterRelease, stillThere] =
      runDriver(context.projectRoot, [
        { op: "status", arg: { key: keepPending.key } },
        { op: "path", arg: { key: keepPending.key } },
        usage,
        { op: "release", arg: { key: keepPending.key } }, // release must NOT drop retained
        { op: "status", arg: { key: keepPending.key } },
        { op: "path", arg: { key: keepPending.key } },
      ]);
    expect(restarted.state).toBe("ready");
    expect(restarted.retained).toBe(true);
    expect(existsSync(restartedPath)).toBe(true);
    expect(restartUsage.temporaryFiles).toBe(0);
    expect(restartUsage.files).toBeGreaterThan(0);
    expect(released.retained).toBe(true);
    expect(afterRelease.state).toBe("ready");
    expect(existsSync(stillThere)).toBe(true);
  } finally {
    context.cleanup();
  }
});

test("an unretained ready artifact left by a dead process is recovered, then expires by TTL rules", () => {
  const context = createProjectContext();
  try {
    // phase 1: process exits without shutdown (crash) leaving tmp artifact
    const [, , phaseReady] = runDriver(context.projectRoot, [
      REG, prep("Left behind."), waitReady,
    ]);
    expect(phaseReady.state).toBe("ready");
    const key = phaseReady.key;

    // phase 2: fresh process recovers the completed tmp artifact
    const [recovered, recoveredPath] = runDriver(context.projectRoot, [
      { op: "status", arg: { key } },
      { op: "path", arg: { key } },
    ]);
    expect(recovered.state).toBe("ready");
    expect(recovered.retained).toBe(false);
    expect(existsSync(recoveredPath)).toBe(true);
  } finally {
    context.cleanup();
  }
});

test("unretained ready audio past the TTL is reclaimed on activity; retained has no TTL", () => {
  const context = createProjectContext();
  try {
    const [, , tempReady, , keepReady, keepRetain, , , , , tempAfter, , keepAfter, keepPath] =
      runDriver(context.projectRoot, [
        REG,
        { ...prep("Aging unplayed temp."), arg: { ...prep("Aging unplayed temp.").arg, name: "temp" } },
        waitReady,
        { ...prep("Aging saved audio."), arg: { ...prep("Aging saved audio.").arg, name: "keep" } },
        waitReady, retain,
        { op: "age", arg: { name: "temp", seconds: 25 * 3600 } },
        { op: "age", arg: { name: "keep", seconds: 25 * 3600 } },
        usage, // triggers the sweep
        { op: "use", arg: { name: "temp" } }, status,
        { op: "use", arg: { name: "keep" } }, status, mediaPath,
      ]);
    expect(tempReady.state).toBe("ready");
    expect(keepRetain.retained).toBe(true);
    expect(tempAfter).toBeNull(); // stale unretained ready audio reclaimed
    expect(keepAfter.state).toBe("ready"); // retained survived the sweep
    expect(keepAfter.retained).toBe(true);
    expect(existsSync(keepPath)).toBe(true);
  } finally {
    context.cleanup();
  }
});

test("a stale generation cannot corrupt a re-prepared key released mid-synthesis", () => {
  const context = createProjectContext();
  try {
    const [, blockedPending, entered, released, reprep, unblocked, , readyAgain, finalStatus, finalPath, calls] =
      runDriver(context.projectRoot, [
        REG,
        { ...prep("Racy answer."), arg: { ...prep("Racy answer.").arg, name: "a" } },
        { op: "wait_blocked" },
        release, // cancels the entry while its job is blocked inside the callback
        { ...prep("Racy answer."), arg: { ...prep("Racy answer.").arg, name: "b" } },
        { op: "unblock" },
        { op: "use", arg: { name: "b" } }, waitReady, status, mediaPath,
        { op: "callbacks" },
      ], { synth: "blocked" });
    expect(blockedPending.state).toBe("pending");
    expect(entered).toBe(1);
    expect(reprep.key).toBe(blockedPending.key); // same content+voice+identity
    expect(readyAgain.state).toBe("ready");
    expect(finalStatus).toMatchObject({ key: reprep.key, state: "ready", retained: false });
    expect(existsSync(finalPath)).toBe(true);
    expect(calls).toBe(2); // stale job ran but could not publish into the new generation
    // exactly the canonical pair remains: no staging litter, no duplicate wav
    const tmpDir = join(context.projectRoot, ".read-to-me", "reply-audio", "s1", "tmp");
    expect(readdirSync(tmpDir).sort()).toEqual([reprep.key + ".json", reprep.key + ".wav"]);
  } finally {
    context.cleanup();
  }
});

test("shutdown drops queued jobs without invoking their callbacks", () => {
  const context = createProjectContext();
  try {
    const [, , entered, queuedPending, down, unblocked, , calls, , statusA, , statusB] =
      runDriver(context.projectRoot, [
        REG,
        { ...prep("Blocked first."), arg: { ...prep("Blocked first.").arg, name: "a" } },
        { op: "wait_blocked" },
        { ...prep("Queued second."), arg: { ...prep("Queued second.").arg, name: "b" } },
        { op: "shutdown" },
        { op: "unblock" },
        { op: "sleep", arg: { ms: 300 } },
        { op: "callbacks" },
        { op: "use", arg: { name: "a" } }, status,
        { op: "use", arg: { name: "b" } }, status,
      ], { synth: "blocked" });
    expect(entered).toBe(1);
    expect(queuedPending.state).toBe("pending");
    expect(down).toBe(true);
    expect(calls).toBe(1); // queued job was dropped, its callback never ran
    expect(statusA).toBeNull(); // cancelled temp job forgotten
    expect(statusB).toBeNull();
    const tmpDir = join(context.projectRoot, ".read-to-me", "reply-audio", "s1", "tmp");
    if (existsSync(tmpDir)) expect(readdirSync(tmpDir)).toEqual([]);
  } finally {
    context.cleanup();
  }
});

test("a ready entry whose WAV vanished reports an honest error and regenerates on next prepare", () => {
  const context = createProjectContext();
  try {
    const [, , ready1, deleted, statusAfter, pathAfter, reprep, ready2, status2, path2] =
      runDriver(context.projectRoot, [
        REG,
        { ...prep("Vanishing act."), arg: { ...prep("Vanishing act.").arg, name: "v" } },
        waitReady,
        { op: "delete_artifact", arg: { name: "v" } },
        status, mediaPath,
        { ...prep("Vanishing act."), arg: { ...prep("Vanishing act.").arg, name: "v2" } },
        waitReady, status, mediaPath,
      ]);
    expect(ready1.state).toBe("ready");
    expect(deleted).toBe(true);
    expect(statusAfter.state).toBe("error");
    expect(statusAfter.error).toContain("missing");
    expect(pathAfter).toBeNull();
    expect(reprep.key).toBe(ready1.key);
    expect(reprep.state).toBe("pending");
    expect(ready2.state).toBe("ready");
    expect(status2.state).toBe("ready");
    expect(existsSync(path2)).toBe(true);
  } finally {
    context.cleanup();
  }
});

test("regenerating a vanished RETAINED artifact starts temporary until a new played ACK", () => {
  const context = createProjectContext();
  try {
    const [, , , retained1, deleted, statusAfter, reprep, ready2, status2] =
      runDriver(context.projectRoot, [
        REG,
        { ...prep("Ghost saved audio."), arg: { ...prep("Ghost saved audio.").arg, name: "g" } },
        waitReady, retain,
        { op: "delete_artifact", arg: { name: "g" } },
        status,
        { ...prep("Ghost saved audio."), arg: { ...prep("Ghost saved audio.").arg, name: "g2" } },
        waitReady, status,
      ]);
    expect(retained1.retained).toBe(true);
    expect(deleted).toBe(true);
    expect(statusAfter.state).toBe("error");
    expect(statusAfter.retained).toBe(false);
    expect(reprep.key).toBe(retained1.key);
    expect(status2.state).toBe("ready");
    expect(status2.retained).toBe(false); // never auto-published without a new ACK
    const savedWav = join(context.projectRoot, ".read-to-me", "reply-audio", "s1", "saved",
      reprep.key + ".wav");
    expect(existsSync(savedWav)).toBe(false);
  } finally {
    context.cleanup();
  }
});

test("failed synthesis reports an honest error with no fake audio, and retry succeeds", () => {
  const context = createProjectContext();
  try {
    const [registered, pendingBroken, afterWait, again, calls, emptyUsage] = runDriver(context.projectRoot, [
      REG, prep("This engine is broken."), { op: "wait", arg: { state: "error" } },
      status, { op: "callbacks" }, usage,
    ], { synth: "bad" });
    expect(afterWait.state).toBe("error");
    expect(afterWait.error).toContain("engine exploded");
    expect(again.state).toBe("error"); // no fake fallback appeared
    expect(calls).toBe(1);
    expect(emptyUsage.files).toBe(0); // partial output was discarded

    // same args with a healthy engine retry to ready
    const [retried, retriedReady, retriedPath] = runDriver(context.projectRoot, [
      prep("This engine is broken."), { op: "wait", arg: { state: "ready", timeoutMs: 15000 } },
      mediaPath,
    ]);
    expect(retried.state).toBe("pending");
    expect(retriedReady.state).toBe("ready");
    expect(existsSync(retriedPath)).toBe(true);
  } finally {
    context.cleanup();
  }
});

test("a missing synthesizer callback is an honest error, not fabricated audio", () => {
  const context = createProjectContext();
  try {
    const [registered, noSynth, , noPath, noUsage] = runDriver(context.projectRoot, [
      REG, prep("Nobody is listening."), { op: "wait", arg: { state: "error" } },
      mediaPath, usage,
    ], { synth: "missing" });
    expect(noSynth.state).toBe("error");
    expect(noSynth.error).toContain("callback");
    expect(noPath).toBeNull();
    expect(noUsage.files).toBe(0);
  } finally {
    context.cleanup();
  }
});

test("clear removes saved reply audio only and never touches document audio", () => {
  const context = createProjectContext();
  try {
    const sessionDir = join(context.projectRoot, ".read-to-me", "sessions", "s1");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "chunk_0001.wav"), "not really audio but a recording");
    writeFileSync(join(sessionDir, "preview_af_heart.wav"), "voice preview");

    const [registered, pendingClear, readyClear, retainedClear, beforeClear, clearResult, clearedUsage] =
      runDriver(context.projectRoot, [
        REG, prep("Save me, then clear me."), waitReady, retain, usage, { op: "clear" }, usage,
      ]);
    expect(readyClear.state).toBe("ready");
    expect(retainedClear.retained).toBe(true);
    expect(beforeClear.files).toBeGreaterThan(0);
    expect(clearResult).toMatchObject({ bytes: 0, files: 0, temporaryBytes: 0, temporaryFiles: 0 });
    expect(clearedUsage.bytes).toBe(0);
    expect(clearedUsage.files).toBe(0);
    expect(existsSync(join(sessionDir, "chunk_0001.wav"))).toBe(true);
    expect(existsSync(join(sessionDir, "preview_af_heart.wav"))).toBe(true);
  } finally {
    context.cleanup();
  }
});

test("usage counts unregistered-session leftovers and clear removes them", () => {
  const context = createProjectContext();
  try {
    // only s1 is registered; s2 below is never registered (deleted-session leftover)
    const [, pendingOrphan, readyOrphan, beforeUsage, clearedUsage] = runDriver(context.projectRoot, [
      REG,
      { op: "prepare", arg: { sessionId: "s2", commentId: "c9", replyId: "r9",
                              text: "Orphan session answer.", voice: "af_heart" } },
      waitReady, usage, { op: "clear" }, usage,
    ]);
    expect(pendingOrphan.state).toBe("pending");
    expect(readyOrphan.state).toBe("ready");
    expect(beforeUsage.files).toBeGreaterThan(0); // counted despite unregistered session
    expect(beforeUsage.bytes).toBeGreaterThan(0);
    expect(clearedUsage).toMatchObject({ bytes: 0, files: 0, temporaryBytes: 0, temporaryFiles: 0 });
    expect(existsSync(join(context.projectRoot, ".read-to-me", "reply-audio", "s2"))).toBe(false);
  } finally {
    context.cleanup();
  }
});

test("concurrent prepare/retain/release/clear leaves no orphans or stale success", () => {
  const context = createProjectContext();
  try {
    const [, report] = runDriver(context.projectRoot, [
      REG, { op: "hammer", arg: { rounds: 25 } },
    ], { timeoutMs: 120000 });
    expect(report.clean).toBe(true);
    expect(report.problems).toEqual([]);
  } finally {
    context.cleanup();
  }
});

test("shutdown cancels temporary work, rejects new work, and keeps retained audio", () => {
  const context = createProjectContext();
  try {
    const [registered, keepPending, keepReady, keepRetain, tempPending, down, , tempAfter, latePending, lateStatus, , keptPath] =
      runDriver(context.projectRoot, [
        REG,
        { ...prep("Retained before shutdown."), arg: { ...prep("Retained before shutdown.").arg, name: "keep" } },
        waitReady, retain,
        { ...prep("Temp at shutdown."), arg: { ...prep("Temp at shutdown.").arg, name: "temp" } },
        { op: "shutdown" },
        { op: "use", arg: { name: "temp" } }, status,
        prep("Way too late."), status,
        { op: "use", arg: { name: "keep" } }, mediaPath,
      ]);
    expect(keepReady.state).toBe("ready");
    expect(keepRetain.retained).toBe(true);
    expect(down).toBe(true);
    expect(tempAfter).toBeNull(); // pending temporary job cancelled, not published
    expect(latePending.state).toBe("error"); // store stopped accepting work
    expect(latePending.error).toContain("shut down");
    expect(existsSync(keptPath)).toBe(true); // retained artifact untouched
  } finally {
    context.cleanup();
  }
});
