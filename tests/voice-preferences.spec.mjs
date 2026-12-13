import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureFixture, startServer, freePort } from "./helpers.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RTT = join(ROOT, "scripts", "rtt.py");

test.beforeAll(async () => { await ensureFixture(); });

test("the CLI saves a preferred voice without discarding other preferences", () => {
  const temporaryRoot = mkdtempSync(join(tmpdir(), "read-to-me-voice-config-"));
  const configPath = join(temporaryRoot, "config.json");
  writeFileSync(configPath, JSON.stringify({ voice: null, highlight: false, rate: 1.25 }));
  const env = { ...process.env, RTT_CONFIG: configPath };

  try {
    const saved = spawnSync("python3", [RTT, "config", "set", "voice", "af_bella"], {
      encoding: "utf8", env,
    });
    expect(saved.status, saved.stderr).toBe(0);

    const read = spawnSync("python3", [RTT, "config", "get", "voice"], {
      encoding: "utf8", env,
    });
    expect(read.status, read.stderr).toBe(0);
    expect(JSON.parse(read.stdout)).toBe("af_bella");
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({
      voice: "af_bella", highlight: false, rate: 1.25,
    });
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test("settings show the global preferred voice separately from a recording's rendered voice", async () => {
  const port = freePort();
  const server = await startServer(port, { voice: "af_bella" });
  try {
    const base = `http://127.0.0.1:${port}`;
    const settings = await (await fetch(`${base}/settings`)).json();
    const voices = await (await fetch(`${base}/voices.json`)).json();
    const manifest = await (await fetch(`${base}/manifest.json`)).json();

    expect(settings.voice).toBe("af_bella");
    expect(voices.current).toBe(manifest.voice);
    expect(voices.current).toBe("af_heart");
  } finally {
    server.kill();
  }
});

/* ---- icon chrome + voice confirmation layering (browser regressions) ---- */

async function withPlayer(fn) {
  const port = freePort();
  const server = await startServer(port);
  try {
    await fn(`http://127.0.0.1:${port}`, server);
  } finally {
    server.kill();
    server.cleanup?.();
  }
}

async function createQuestion(base, text) {
  const response = await fetch(`${base}/comments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ units: [1, 1], text }),
  });
  expect(response.ok).toBe(true);
  return (await response.json()).comment;
}

async function openThread(page, comment) {
  await page.locator("#marksBtn").click();
  await page.locator(`#marksList .comment-badge[data-thread-id="${comment.threadId}"]`).click();
  await expect(page.locator("#commentDialog")).toBeVisible();
  await expect(page.locator("#commentThread")).toContainText(comment.text);
  await page.locator("#marksClose").click();
}

async function openVoiceList(page) {
  await page.locator("#cogBtn").click();
  await page.locator("#mVoice").click();
  // language-first voice page: pick English (US), then the voice row
  const langRow = page.locator('#voiceList .langrow[data-lang="en-us"]');
  await expect(langRow).toBeVisible();
  await langRow.click();
  const bella = page.locator('#voiceList .v[data-id="af_bella"]');
  await expect(bella).toBeVisible();
  return bella;
}

/* Computed visual chrome of every match: icon buttons must have no
   container border, no visible outline, and no persistent outline-like
   box-shadow (a soft elevation shadow is fine; a zero-blur, >=1px-spread
   shadow that traces the box edge is border chrome in disguise). */
async function chromeReport(page, selector) {
  return page.locator(selector).evaluateAll((els) => els.map((el) => {
    const cs = getComputedStyle(el);
    const border = [cs.borderTopWidth, cs.borderRightWidth,
                    cs.borderBottomWidth, cs.borderLeftWidth].map((v) => parseFloat(v));
    const outline = cs.outlineStyle !== "none" ? parseFloat(cs.outlineWidth) || 0 : 0;
    let outlineShadow = null;
    const shadow = cs.boxShadow;
    if (shadow && shadow !== "none") {
      for (const layer of shadow.split(/,(?![^(]*\))/)) {
        const body = layer.trim()
          .replace(/^inset\s+/, "")
          .replace(/(rgba?\([^)]*\)|hsla?\([^)]*\)|#[0-9a-fA-F]{3,8}\b|[a-z-]+\([^)]*\))\s*$/, "")
          .trim();
        const nums = [...body.matchAll(/-?[\d.]+px/g)].map((m) => parseFloat(m[0]));
        if (nums.length >= 2) {
          const blur = nums.length >= 3 ? nums[2] : 0;
          const spread = nums.length >= 4 ? nums[3] : 0;
          if (blur < 1 && spread >= 1) { outlineShadow = layer.trim(); break; }
        }
      }
    }
    return { border, outline, outlineShadow };
  }));
}

function expectNoChrome(reports) {
  expect(reports.length, "selector matched at least one control").toBeGreaterThan(0);
  for (const report of reports) {
    expect(report.border).toEqual([0, 0, 0, 0]);
    expect(report.outline).toBe(0);
    expect(report.outlineShadow).toBeNull();
  }
}

/* Floating sentence actions are the user-required exception: while they
   indicate the hovered action target they carry an accent-colored stroke
   (border, outline, or inset shadow all count) instead of staying
   borderless. Color is checked against --accent, theme-independently. */
async function accentStrokeReport(page, selector) {
  return page.locator(selector).evaluateAll((els) => {
    const norm = (c) => c.replace(/\s+/g, "").toLowerCase();
    const toRgb = (raw) => {
      const hex = raw.trim().match(/^#([0-9a-f]{6}|[0-9a-f]{3})$/i);
      if (!hex) return raw.trim();
      let h = hex[1];
      if (h.length === 3) h = [...h].map(ch => ch + ch).join("");
      return `rgb(${parseInt(h.slice(0, 2), 16)},${parseInt(h.slice(2, 4), 16)},${parseInt(h.slice(4, 6), 16)})`;
    };
    const visible = (c) => c && c !== "transparent" && c !== "rgba(0, 0, 0, 0)";
    return els.map((el) => {
      const cs = getComputedStyle(el);
      // --accent can be overridden per scope (e.g. body.light), so resolve it
      // on the element itself rather than on the root.
      const accent = norm(toRgb(cs.getPropertyValue("--accent")));
      const strokes = [];
      const consider = (width, color) => {
        if (parseFloat(width) > 0 && visible(color)) strokes.push(color);
      };
      consider(cs.borderTopWidth, cs.borderTopColor);
      consider(cs.borderRightWidth, cs.borderRightColor);
      consider(cs.borderBottomWidth, cs.borderBottomColor);
      consider(cs.borderLeftWidth, cs.borderLeftColor);
      if (cs.outlineStyle !== "none") consider(cs.outlineWidth, cs.outlineColor);
      for (const layer of cs.boxShadow.split(/,(?![^(]*\))/)) {
        // Chromium serializes inset shadows with a TRAILING "inset" token; a
        // visible border needs a positive nonzero spread, not a zero-width
        // accent-colored shadow.
        if (!/\binset\b/.test(layer)) continue;
        const color = layer.match(/rgba?\([^)]*\)/)?.[0];
        if (!color) continue;
        const body = layer.replace(/\binset\b/, "").replace(/rgba?\([^)]*\)/, "").trim();
        const nums = [...body.matchAll(/-?[\d.]+px/g)].map(m => parseFloat(m[0]));
        if (nums.length >= 4 && nums[3] > 0) strokes.push(color);
      }
      return { accent, strokes: [...new Set(strokes.map(norm))] };
    });
  });
}

async function expectAccentStroke(page, selector) {
  const reports = await accentStrokeReport(page, selector);
  expect(reports.length, "selector matched at least one control").toBeGreaterThan(0);
  for (const report of reports) {
    expect(report.strokes, `${selector} shows an accent-colored stroke`).toContain(report.accent);
  }
}

test("icon controls render without container borders or outline-like shadows", async ({ page }) => {
  await withPlayer(async (base, server) => {
    const comment = await createQuestion(base, "Voice chrome question");
    // a real CLI answer so the reply play control is rendered
    const replyDir = mkdtempSync(join(tmpdir(), "read-to-me-voice-chrome-"));
    try {
      const replyFile = join(replyDir, "answer.md");
      writeFileSync(replyFile, "A real CLI answer.", "utf8");
      const result = spawnSync("python3",
        [RTT, "reply", comment.id, "--file", replyFile, "--project", server.projectRoot],
        { encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
    } finally {
      rmSync(replyDir, { recursive: true, force: true });
    }

    await page.goto(base);
    await page.waitForSelector(".sentence");

    // hover bubbles into view, then measure every icon-bearing control
    await page.locator(".sentence").first().hover();
    await expect(page.locator("#bkBubble")).toBeVisible();
    await expect(page.locator("#commentBubble")).toBeVisible();

    expectNoChrome(await chromeReport(page, "#header .hbtn"));
    // the floating sentence actions indicate the hovered target and now carry
    // the user-required accent border; the old borderless expectation for
    // these two controls is obsolete (header/reply chrome stays borderless)
    await expectAccentStroke(page, "#bkBubble");
    await expectAccentStroke(page, "#commentBubble");

    // thread chrome: rail toggle + message stars + reply play control;
    // rail dots are semantic navigation markers and must KEEP their border
    await openThread(page, comment);
    expectNoChrome(await chromeReport(page, "#railToggle"));
    expectNoChrome(await chromeReport(page, "#commentThread .msg-star"));
    const play = page.locator("#commentThread .comment-reply .play-control");
    await expect(play).toBeVisible();
    expectNoChrome(await chromeReport(page, "#commentThread .play-control"));
    const dotBorder = await page.locator("#dotRail button.stop").first()
      .evaluate((el) => parseFloat(getComputedStyle(el).borderTopWidth));
    expect(dotBorder).toBeGreaterThan(0);

    // voice preview is the documented exception: its border stays
    const preview = page.locator('#voiceList .prev[data-id="af_heart"]');
    await page.locator("#cogBtn").click();
    await page.locator("#mVoice").click();
    await page.locator('#voiceList .langrow[data-lang="en-us"]').click();
    await expect(preview).toBeVisible();
    expect(await chromeReport(page, '#voiceList .prev[data-id="af_heart"]'))
      .toEqual([{ border: [1, 1, 1, 1], outline: 0, outlineShadow: null }]);
  });
});

test("voice preview keeps its border in speaker, loading, and stop states", async ({ page }) => {
  test.setTimeout(120_000);
  await withPlayer(async (base) => {
    await page.goto(base);
    await page.waitForSelector(".sentence");
    await openVoiceList(page);
    const prev = page.locator('#voiceList .prev[data-id="af_bella"]');

    // speaker state (idle): bordered
    await expect(prev).not.toHaveClass(/spinning/);
    expect(await chromeReport(page, '#voiceList .prev[data-id="af_bella"]'))
      .toEqual([{ border: [1, 1, 1, 1], outline: 0, outlineShadow: null }]);

    // controlled request delay: the real synthesis and audio playback stay
    // real; only the response delivery is held so the loading state is
    // observable deterministically
    await page.route(/\/preview$/, async (route) => {
      const response = await route.fetch();
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.fulfill({ response });
    });

    await prev.click();
    // loading state: spinner visible, border retained
    await expect(prev).toHaveClass(/spinning/, { timeout: 5000 });
    expect(await chromeReport(page, '#voiceList .prev[data-id="af_bella"]'))
      .toEqual([{ border: [1, 1, 1, 1], outline: 0, outlineShadow: null }]);

    // stop state: real synthesis resolved, playback offered, border retained
    await expect.poll(
      () => prev.evaluate((el) => !el.classList.contains("spinning")
        && el.textContent.includes("\u23F9")),
      { timeout: 90_000 },
    ).toBe(true);
    expect(await chromeReport(page, '#voiceList .prev[data-id="af_bella"]'))
      .toEqual([{ border: [1, 1, 1, 1], outline: 0, outlineShadow: null }]);

    // click again: back to the speaker icon, border still retained
    await prev.click();
    await expect.poll(
      () => prev.evaluate((el) => !el.classList.contains("spinning")
        && el.querySelector("svg") !== null && !el.textContent.includes("\u23F9")),
    ).toBe(true);
    expect(await chromeReport(page, '#voiceList .prev[data-id="af_bella"]'))
      .toEqual([{ border: [1, 1, 1, 1], outline: 0, outlineShadow: null }]);
  });
});

/* elementFromPoint hit-testing proof that the voice-change confirmation
   paints and receives input above the comment thread dialog — both
   floating and maximized — not just a bigger z-index number. */
async function hitTestConfirmation(page) {
  return page.evaluate(() => {
    const wrap = document.getElementById("dialogWrap");
    const cancel = document.getElementById("dlgCancel");
    const c = cancel.getBoundingClientRect();
    const atCancel = document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2);
    const thread = document.getElementById("commentDialog");
    const d = thread.getBoundingClientRect();
    const atBackdrop = document.elementFromPoint(d.left + 30, d.top + 30);
    const inThread = (el) => !!(el && thread.contains(el));
    return {
      cancelId: atCancel && atCancel.id,
      cancelInWrap: !!(atCancel && wrap.contains(atCancel)),
      cancelInThread: inThread(atCancel),
      backdropInWrap: !!(atBackdrop && wrap.contains(atBackdrop)),
      backdropInThread: inThread(atBackdrop),
    };
  });
}

async function expectConfirmationOnTop(page) {
  await expect(page.locator("#dialogWrap")).toBeVisible();
  const hit = await hitTestConfirmation(page);
  expect(hit.cancelId).toBe("dlgCancel");
  expect(hit.cancelInWrap).toBe(true);
  expect(hit.cancelInThread).toBe(false);
  expect(hit.backdropInWrap).toBe(true);
  expect(hit.backdropInThread).toBe(false);
}

async function expectCancelKeepsVoice(page, base) {
  await page.locator("#dlgCancel").click();
  await expect(page.locator("#dialogWrap")).toBeHidden();
  // menu stays open behind the dialog: the rendered voice is unchanged
  await expect(page.locator("#voiceList .v.current")).toHaveAttribute("data-id", "af_heart");
  const settings = await (await fetch(`${base}/settings`)).json();
  expect(settings.voice).toBeNull();
}

test("voice-change confirmation hit-tests above floating and maximized comment thread", async ({ page }) => {
  await withPlayer(async (base) => {
    const comment = await createQuestion(base, "Voice layering question");

    await page.goto(base);
    await page.waitForSelector(".sentence");
    await openThread(page, comment);

    // floating thread underneath
    let bella = await openVoiceList(page);
    await bella.click();
    await expectConfirmationOnTop(page);
    await expectCancelKeepsVoice(page, base);

    // same thread, maximized over the whole stage underneath; maximizing is
    // a click outside the menu and closes it, so reopen Settings → Voices
    await page.locator("#commentMaximize").click();
    await expect(page.locator("#commentDialog")).toHaveClass(/maximized/);
    bella = await openVoiceList(page);
    await bella.click();
    await expectConfirmationOnTop(page);
    await expectCancelKeepsVoice(page, base);
  });
});
