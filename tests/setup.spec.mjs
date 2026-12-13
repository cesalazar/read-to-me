import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RTT = join(dirname(dirname(fileURLToPath(import.meta.url))), "scripts", "rtt.py");

// The user's own environment must not leak in: only the XDG variables decide.
function xdgEnv() {
  const home = mkdtempSync(join(tmpdir(), "rtt-xdg-"));
  const env = { ...process.env, XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data") };
  delete env.RTT_CONFIG;
  delete env.RTT_DATA;
  return { home, env };
}

test("prefs and engine files live in the XDG config and data dirs", () => {
  const { home, env } = xdgEnv();
  const out = spawnSync("python3", [RTT, "status"], { env, encoding: "utf8" }).stdout;
  expect(out).toMatch(new RegExp(`prefs\\s+${join(home, "config", "read-to-me", "config.json")}`));
  expect(out).toMatch(new RegExp(`engine files\\s+${join(home, "data", "read-to-me")}`));

  // the first `config set` creates the config folder
  const set = spawnSync("python3", [RTT, "config", "set", "speed", "1.25"], { env, encoding: "utf8" });
  expect(set.status).toBe(0);
  expect(JSON.parse(readFileSync(join(home, "config", "read-to-me", "config.json"), "utf8"))).toEqual({ speed: 1.25 });
});

test("RTT_CONFIG and RTT_DATA override the XDG dirs", () => {
  const { home, env } = xdgEnv();
  const out = spawnSync("python3", [RTT, "status"],
    { env: { ...env, RTT_CONFIG: join(home, "c.json"), RTT_DATA: join(home, "engine") }, encoding: "utf8" }).stdout;
  expect(out).toMatch(new RegExp(`prefs\\s+${join(home, "c.json")}`));
  expect(out).toMatch(new RegExp(`engine files\\s+${join(home, "engine")}`));
});

// Runs Python against rtt with RTT_DATA in a fresh temp dir; prints the last line as JSON.
function rttPython(code) {
  const data = join(mkdtempSync(join(tmpdir(), "rtt-data-")), "engine");
  const res = spawnSync("python3", ["-c", `import json, sys\nsys.path.insert(0, ${JSON.stringify(dirname(RTT))})\nimport rtt\n${code}`],
    { env: { ...process.env, RTT_DATA: data }, encoding: "utf8" });
  return { data, res };
}

test("a download that does not match its pinned SHA-256 is deleted, never kept", () => {
  const src = join(mkdtempSync(join(tmpdir(), "rtt-src-")), "model.bin");
  writeFileSync(src, "model bytes");
  const good = createHash("sha256").update("model bytes").digest("hex");
  const { res } = rttPython(`
import os
d = os.environ["RTT_DATA"]
url = "file://" + ${JSON.stringify(src)}
try:
    rtt.download(url, os.path.join(d, "bad.bin"), 11, "0" * 64)
    bad = "kept"
except SystemExit as e:
    bad = str(e)
rtt.download(url, os.path.join(d, "good.bin"), 11, ${JSON.stringify(good)})
print(json.dumps({"bad": bad, "files": sorted(os.listdir(d))}))`);
  const out = JSON.parse(res.stdout.trim().split("\n").pop());
  expect(out.bad).toContain("does not match its pinned size and SHA-256");
  expect(out.files).toEqual(["good.bin"]);                     // no bad.bin, no .part left behind
});

test("setup stops before creating anything when the disk is too full", () => {
  const { data, res } = rttPython(`
import types
rtt.shutil.disk_usage = lambda path: types.SimpleNamespace(free=100 * 1048576)
print(json.dumps(rtt.main(["setup"])))`);
  expect(res.stdout.trim().split("\n").pop()).toBe("1");
  expect(res.stderr).toContain("not enough disk space: setup needs about 1000 MB");
  expect(res.stderr).toContain("Nothing was installed");
  expect(existsSync(data)).toBe(false);
});
