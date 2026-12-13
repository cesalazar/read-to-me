// make_transcriber keeps ONE persistent worker process (model stays loaded),
// restarts it if it dies, and stops it when idle. The worker is replaced by a
// stdlib fake speaking the same line protocol; the lifecycle code is real.
import { test, expect } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO } from "./helpers.mjs";

const DRIVER = String.raw`
import json, os, signal, sys, time
sys.path.insert(0, os.environ["RTT_SCRIPTS"])
import rtt
t = rtt.make_transcriber(python=sys.executable, worker=os.environ["FAKE_WORKER"],
                         ready=lambda: True, idle_s=1.0)
wav = b"RIFF\x00\x00\x00\x00WAVE"
def pid(r): return int(r["text"].split()[0][4:])
out = {}
a, b = t(wav), t(wav, "es")
out["reused"] = pid(a) == pid(b) and " call=2 " in b["text"] and b["language"] == "es"
out["task_passed"] = t(wav, None, "translate")["text"].endswith("task=translate") and a["text"].endswith("task=transcribe")
os.kill(pid(b), signal.SIGKILL); time.sleep(0.2)
c = t(wav)
out["restarted"] = pid(c) != pid(b) and " call=1 " in c["text"]
try:
    t(wav, "boom"); out["error"] = None
except RuntimeError as e:
    out["error"] = str(e)
d = t(wav)
out["survives_error"] = pid(d) == pid(c)
time.sleep(2.0)
try:
    os.kill(pid(d), 0); out["idle_stopped"] = False
except ProcessLookupError:
    out["idle_stopped"] = True
print(json.dumps(out))
`;

test("persistent worker: reused, restarted after death, error-safe, idle-stopped", () => {
  const res = execFileSync("python3", ["-c", DRIVER], {
    env: { ...process.env, RTT_SCRIPTS: join(REPO, "scripts"),
           FAKE_WORKER: join(REPO, "tests", "stt-fake-worker.py") },
    encoding: "utf8",
  });
  expect(JSON.parse(res.trim().split("\n").pop())).toEqual({
    reused: true, restarted: true, task_passed: true, error: "decode exploded",
    survives_error: true, idle_stopped: true,
  });
});

test("a hung worker is killed after the timeout and the next call gets a fresh one", () => {
  const res = execFileSync("python3", ["-c", String.raw`
import json, os, sys, time
sys.path.insert(0, os.environ["RTT_SCRIPTS"])
import rtt
t = rtt.make_transcriber(python=sys.executable, worker=os.environ["FAKE_WORKER"],
                         ready=lambda: True, timeouts=(1.0, 1.0))
wav = b"RIFF\x00\x00\x00\x00WAVE"
def pid(r): return int(r["text"].split()[0][4:])
a = t(wav)
start = time.time()
try:
    t(wav, "hang"); err = None
except RuntimeError as e:
    err = str(e)
took = time.time() - start
b = t(wav)
print(json.dumps({"err": err, "bounded": took < 5, "fresh": pid(b) != pid(a) and " call=1 " in b["text"]}))
`], {
    env: { ...process.env, RTT_SCRIPTS: join(REPO, "scripts"),
           FAKE_WORKER: join(REPO, "tests", "stt-fake-worker.py") },
    encoding: "utf8",
  });
  expect(JSON.parse(res.trim().split("\n").pop())).toEqual({
    err: "transcription worker timed out", bounded: true, fresh: true });
});

test("non-JSON worker output becomes a RuntimeError and the worker restarts clean", () => {
  const res = execFileSync("python3", ["-c", String.raw`
import json, os, sys
sys.path.insert(0, os.environ["RTT_SCRIPTS"])
import rtt
t = rtt.make_transcriber(python=sys.executable, worker=os.environ["FAKE_WORKER"],
                         ready=lambda: True)
wav = b"RIFF\x00\x00\x00\x00WAVE"
def pid(r): return int(r["text"].split()[0][4:])
a = t(wav)
try:
    t(wav, "noise"); err = None
except RuntimeError as e:
    err = str(e)
b = t(wav, "es")   # must not read the stale reply of the noisy call
print(json.dumps({"err": err, "fresh": pid(b) != pid(a), "own_reply": b["language"] == "es" and " call=1 " in b["text"]}))
`], {
    env: { ...process.env, RTT_SCRIPTS: join(REPO, "scripts"),
           FAKE_WORKER: join(REPO, "tests", "stt-fake-worker.py") },
    encoding: "utf8",
  });
  expect(JSON.parse(res.trim().split("\n").pop())).toEqual({
    err: "transcription worker sent unreadable output", fresh: true, own_reply: true });
});

test("make_stream_transcriber sends feed/end jobs to its worker", () => {
  const res = execFileSync("python3", ["-c", String.raw`
import json, os, sys
sys.path.insert(0, os.environ["RTT_SCRIPTS"])
import rtt
s = rtt.make_stream_transcriber(python=sys.executable, worker=os.environ["FAKE_WORKER"],
                                ready=lambda: True)
print(json.dumps([s("a", b"\x00\x01" * 100, 48000, "es"), s("a", None), s("a", b"\x00\x01", 16000)]))
`], {
    env: { ...process.env, RTT_SCRIPTS: join(REPO, "scripts"),
           FAKE_WORKER: join(REPO, "tests", "stt-fake-worker.py") },
    encoding: "utf8",
  });
  expect(JSON.parse(res.trim().split("\n").pop())).toEqual([
    { partial: "200:48000:es:2" }, { ok: true, sid: "a" }, { partial: "2:16000::2" },
  ]);
});

// A fake engine venv in a temp RTT_DATA: a `python` that logs its pip calls and
// fails when asked for sherpa-onnx; Kokoro model files are sparse files of the
// pinned sizes, so `setup` sees them as already downloaded.
function fakeEngine() {
  const cache = mkdtempSync(join(tmpdir(), "rtt-engine-"));
  const py = join(cache, "engine-venv", "bin", "python"), log = join(cache, "pip.log");
  mkdirSync(join(cache, "engine-venv", "bin"), { recursive: true });
  mkdirSync(join(cache, "models"), { recursive: true });
  writeFileSync(py, `#!/bin/sh\necho "$@" >> "${log}"\ncase "$*" in *sherpa-onnx*) exit 1;; esac\nexit 0\n`, { mode: 0o755 });
  for (const [name, size] of [["kokoro-v1.0.int8.onnx", 92361271], ["voices-v1.0.bin", 28214398]]) {
    const f = join(cache, "models", name); writeFileSync(f, ""); truncateSync(f, size);
  }
  return { cache, log, env: { ...process.env, RTT_DATA: cache } };
}

test("setup keeps the voice engine when the optional dictation package fails", () => {
  const { cache, log, env } = fakeEngine();
  const res = spawnSync("python3", [join(REPO, "scripts", "rtt.py"), "setup"], { env, encoding: "utf8" });
  expect(res.status).toBe(0);
  expect(res.stderr).toContain("speech-to-text could not be installed");
  const calls = readFileSync(log, "utf8").trim().split("\n");
  expect(calls).toHaveLength(2);
  expect(calls[0]).toContain("kokoro-onnx");                            // voice first, on its own
  expect(calls[0]).not.toContain("sherpa-onnx");
  expect(calls[1]).toContain("sherpa-onnx");
  expect(existsSync(join(cache, "models", "whisper-small"))).toBe(false); // no models for a missing package
});

test("dictation is only ready when sherpa-onnx is installed in the venv", () => {
  const { cache, env } = fakeEngine();
  const whisper = join(cache, "models", "whisper-small");
  mkdirSync(whisper);
  for (const f of ["small-encoder.int8.onnx", "small-decoder.int8.onnx", "small-tokens.txt"]) writeFileSync(join(whisper, f), "x");
  const ready = () => spawnSync("python3", ["-c", "import sys; sys.path.insert(0, sys.argv[1]); import rtt; print(rtt.stt_ready())",
    join(REPO, "scripts")], { env, encoding: "utf8" }).stdout.trim();
  expect(ready()).toBe("False");                                        // model files alone are not enough
  mkdirSync(join(cache, "engine-venv", "lib", "python3.14", "site-packages", "sherpa_onnx"), { recursive: true });
  expect(ready()).toBe("True");
});
