// Core interaction regressions: settings sync, theme restore, seek/scrub,
// paused-scrub semantics, speed without re-synthesis.
import { test, expect } from "@playwright/test";
import { ensureFixture, startServer, freePort } from "./helpers.mjs";

test.beforeAll(async () => { await ensureFixture(); });

async function withServer(fn, settings = {}) {
  const port = freePort();
  const server = await startServer(port, settings);
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.kill();
  }
}

// ---- relative scrub helpers (public UI / observed media only) ----
const videoTime = (page) => page.locator("video").evaluate(v => v.currentTime);

async function startPlayback(page) {
  await page.locator("#playBtn").click();
  await expect.poll(() => page.locator("video").evaluate(v => v.paused)).toBe(false);
}

async function pausePlayback(page) {
  if (await page.locator("video").evaluate(v => v.paused)) return;
  await page.locator("#playBtn").click();
  await expect.poll(() => page.locator("video").evaluate(v => v.paused)).toBe(true);
}

async function setRateViaChip(page, target) {
  for (let attempts = 0; attempts < 8; attempts++) {
    const rate = await page.locator("video").evaluate(v => v.playbackRate);
    if (Math.abs(rate - target) < 0.01) return;
    await page.locator("#rateChip").click();
  }
  throw new Error(`playback rate ${target} not reachable via #rateChip`);
}

async function seekToSentence(page, index) {
  // A sentence click is an absolute seek; with manifest.full it swaps to the
  // full media so currentTime is global. Pause first to keep it stable.
  await pausePlayback(page);
  const before = await videoTime(page);
  await page.locator(".sentence").nth(index).click();
  let candidate = null;
  await expect.poll(async () => {
    const t = await videoTime(page);
    if (candidate !== null && Math.abs(t - before) > 0.05
        && Math.abs(t - candidate) < 0.005) return t;
    candidate = t;
    return -1;
  }).toBeGreaterThanOrEqual(0);
}

async function expectRelativeScrub(page, delta, act) {
  const t0 = await videoTime(page); // paused: position is stable
  await act();
  await expect.poll(() => videoTime(page)).toBeCloseTo(t0 + delta, 0);
}

const scrubMatchToggle = (page) =>
  page.getByRole("button", { name: "Match scrubbing to playback speed" });

test("cold-start play intent waits for real server settings before first media play", async ({ page, context }) => {
  await withServer(async (base) => {
    await context.addCookies([{
      name: "rtt-rate",
      value: "1",
      url: base,
      sameSite: "Lax",
    }]);
    await page.addInitScript(() => {
      window.mediaPlayRates = [];
      document.addEventListener("play", (event) => {
        if (event.target instanceof HTMLMediaElement) {
          window.mediaPlayRates.push(event.target.playbackRate);
        }
      }, true);
    });

    let releaseSettings;
    const settingsGate = new Promise((resolve) => { releaseSettings = resolve; });
    let settingsRequested;
    const settingsRequest = new Promise((resolve) => { settingsRequested = resolve; });
    await page.route(`${base}/settings`, async (route) => {
      const response = await route.fetch();
      settingsRequested();
      await settingsGate;
      await route.fulfill({ response });
    });

    try {
      await page.goto(base);
      await settingsRequest;
      await page.waitForSelector(".sentence");
      // Play through the persistent public control while the server response is held.
      await page.locator("#playBtn").click();
      expect(await page.evaluate(() => window.mediaPlayRates)).toEqual([]);
      releaseSettings();
      await expect.poll(() => page.evaluate(() => window.mediaPlayRates.length))
        .toBeGreaterThan(0);
      expect(await page.evaluate(() => window.mediaPlayRates[0])).toBe(1.5);
      await expect(page.locator("#rateChip")).toContainText("1.5");
      expect(await page.evaluate(() =>
        fetch("/settings").then((response) => response.json()).then((s) => s.rate)))
        .toBe(1.5);
    } finally {
      releaseSettings();
      await page.unrouteAll({ behavior: "wait" });
    }
  }, { rate: 1.5 });
});

test("cold-start autostart uses the saved rate on its first media play", async ({ page, context }) => {
  await withServer(async (base) => {
    await context.addCookies([
      {
        name: "rtt-rate",
        value: "1",
        url: base,
        sameSite: "Lax",
      },
      {
        name: "rtt-autostart",
        value: "on",
        url: base,
        sameSite: "Lax",
      },
    ]);
    await page.addInitScript(() => {
      window.mediaPlayRates = [];
      const muteVideo = (node) => {
        if (node instanceof HTMLVideoElement) node.muted = true;
        node.querySelectorAll?.("video").forEach((video) => { video.muted = true; });
      };
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) muteVideo(node);
        }
      }).observe(document, { childList: true, subtree: true });
      document.addEventListener("play", (event) => {
        if (event.target instanceof HTMLMediaElement) {
          window.mediaPlayRates.push(event.target.playbackRate);
        }
      }, true);
    });

    let releaseSettings;
    const settingsGate = new Promise((resolve) => { releaseSettings = resolve; });
    let settingsRequested;
    const settingsRequest = new Promise((resolve) => { settingsRequested = resolve; });
    await page.route(`${base}/settings`, async (route) => {
      const response = await route.fetch();
      settingsRequested();
      await settingsGate;
      await route.fulfill({ response });
    });

    try {
      await page.goto(base);
      await settingsRequest;
      expect(await page.evaluate(() => window.mediaPlayRates)).toEqual([]);
      releaseSettings();
      await expect.poll(() => page.evaluate(() => window.mediaPlayRates.length))
        .toBeGreaterThan(0);
      expect(await page.evaluate(() => window.mediaPlayRates[0])).toBe(1.5);
      await expect(page.locator("#rateChip")).toContainText("1.5");
      expect(await page.evaluate(() =>
        fetch("/settings").then((response) => response.json()).then((s) => s.rate)))
        .toBe(1.5);
    } finally {
      releaseSettings();
      await page.unrouteAll({ behavior: "wait" });
    }
  }, { rate: 1.5, autostart: true });
});

test("rate shortcuts update and persist playback rate while respecting focused inputs and modifiers", async ({ page }) => {
  await withServer(async (base) => {
    await page.goto(base);
    await page.waitForSelector(".sentence");

    await page.keyboard.press("-");
    await expect.poll(() => page.locator("video").evaluate((video) => video.playbackRate))
      .toBe(0.75);
    await expect(page.locator("#rateChip")).toContainText("0.75");
    await expect.poll(async () => (await (await fetch(`${base}/settings`)).json()).rate)
      .toBe(0.75);

    await page.keyboard.press("-");
    await expect.poll(() => page.locator("video").evaluate((video) => video.playbackRate))
      .toBe(0.75); // lower edge is clamped
    await page.keyboard.press("+");
    await expect.poll(() => page.locator("video").evaluate((video) => video.playbackRate))
      .toBe(1);
    await page.keyboard.press("=");
    await expect.poll(() => page.locator("video").evaluate((video) => video.playbackRate))
      .toBe(1);
    await page.keyboard.press("+");
    await expect.poll(() => page.locator("video").evaluate((video) => video.playbackRate))
      .toBe(1.25);
    await page.keyboard.press("+");
    await expect.poll(() => page.locator("video").evaluate((video) => video.playbackRate))
      .toBe(1.5);
    await page.keyboard.press("+");
    await expect.poll(() => page.locator("video").evaluate((video) => video.playbackRate))
      .toBe(2);
    await page.keyboard.press("+");
    await expect.poll(() => page.locator("video").evaluate((video) => video.playbackRate))
      .toBe(2); // upper edge is clamped
    await page.keyboard.press("-");
    await page.keyboard.press("-");
    await expect.poll(() => page.locator("video").evaluate((video) => video.playbackRate))
      .toBe(1.25);


    await page.keyboard.press("Control+Equal");
    await page.keyboard.press("Control+Alt+Equal");
    await expect(page.locator("video")).toHaveJSProperty("playbackRate", 1.25);

    await page.locator(".sentence").nth(4).hover();
    await page.getByRole("button", { name: "Comment on passage" }).click();
    const editor = page.locator("#commentText");
    await expect(editor).toBeVisible();
    await editor.fill("rate shortcut typing guard");
    await editor.press("+");
    await expect(page.locator("video")).toHaveJSProperty("playbackRate", 1.25);
    await expect.poll(async () => (await (await fetch(`${base}/settings`)).json()).rate)
      .toBe(1.25);
  });
});
test("settings toggle persists server-side and survives refresh", async ({ page }) => {
  await withServer(async (base) => {
    await page.goto(base);
    await page.waitForTimeout(2000);
    // serif via the cog menu
    await page.click("#cogBtn");
    await page.waitForTimeout(400);
    await page.click('#mFontSeg button[data-v="serif"]');
    await page.waitForTimeout(700);
    expect(await page.evaluate(() => document.body.classList.contains("font-serif")))
      .toBe(true);

    const serverFont = await page.evaluate(
      () => fetch("/settings").then(r => r.json()).then(s => s.font));
    expect(serverFont).toBe("serif");

    await page.reload();
    await page.waitForTimeout(2500);
    expect(await page.evaluate(() => document.body.classList.contains("font-serif")))
      .toBe(true);

    // The settings panel is part of the restored view; change the font without toggling it closed.
    await expect(page.locator('#mFontSeg button[data-v="sans"]')).toBeVisible();
    await page.click('#mFontSeg button[data-v="sans"]');
    await page.waitForTimeout(600);
  });
});

test("theme follows emulated system when no explicit preference is stored", async ({ page }) => {
  await withServer(async (base) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(base);
    await page.waitForTimeout(1500);
    expect(await page.evaluate(() => document.body.classList.contains("theme-light")))
      .toBe(false);
    await page.emulateMedia({ colorScheme: "light" });
    await page.reload();
    await page.waitForTimeout(2000);
    expect(await page.evaluate(() => document.body.classList.contains("theme-light")))
      .toBe(true);
  });
});

test("legacy stored theme value of system behaves as unset", async ({ page, context }) => {
  await withServer(async (base) => {
    await context.addCookies([{
      name: "rtt-theme",
      value: "system",
      url: base,
      sameSite: "Lax",
    }]);
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(base);
    await page.waitForTimeout(1500);
    expect(await page.evaluate(() => document.body.classList.contains("theme-light")))
      .toBe(false);
  });
});

test("explicit theme click toggles, persists, and overrides emulated system", async ({ page, context }) => {
  await withServer(async (base) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(base);
    await page.waitForTimeout(1500);
    expect(await page.evaluate(() => document.body.classList.contains("theme-light")))
      .toBe(false);

    await page.click("#themeBtn");
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => document.body.classList.contains("theme-light")))
      .toBe(true);

    // stored choice survives reload even when the emulated system disagrees
    await page.reload();
    await page.waitForTimeout(2000);
    expect(await page.evaluate(() => document.body.classList.contains("theme-light")))
      .toBe(true);
    const stored = (await context.cookies(base)).find(c => c.name === "rtt-theme");
    expect(stored && stored.value).toBe("light");

    // clicking again toggles back to dark and persists
    await page.click("#themeBtn");
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => document.body.classList.contains("theme-light")))
      .toBe(false);
    await page.reload();
    await page.waitForTimeout(2000);
    expect(await page.evaluate(() => document.body.classList.contains("theme-light")))
      .toBe(false);
  });
});

test("scrub while paused moves time and highlight but never resumes", async ({ page }) => {
  await withServer(async (base) => {
    await page.goto(base);
    await page.waitForTimeout(2000);
    await page.keyboard.press("Space");
    await page.waitForTimeout(1500);
    await page.keyboard.press("Space"); // paused
    const p0 = await page.evaluate(() => +video.currentTime.toFixed(1));
    expect(await page.evaluate(() => video.paused)).toBe(true);

    await page.evaluate(() => {
      const els = document.querySelectorAll(".sentence");
      els[3].click();
    });
    await page.waitForTimeout(1200);
    const p1 = await page.evaluate(() => +video.currentTime.toFixed(1));
    expect(await page.evaluate(() => video.paused)).toBe(true); // still paused
    expect(Math.abs(p1 - p0)).toBeGreaterThan(1); // actually moved
    const active = await page.evaluate(() =>
      document.querySelector(".sentence.active")?.textContent ?? "");
    expect(active.length).toBeGreaterThan(0);
  });
});

test("speed changes playbackRate without re-synthesis", async ({ page }) => {
  await withServer(async (base) => {
    await page.goto(base);
    await page.waitForTimeout(2000);
    await page.keyboard.press("Space");
    await page.waitForTimeout(800);
    const manifestBefore = await page.evaluate(() =>
      JSON.stringify([manifest.complete, manifest.chunks.length]));

    await page.click("#rateChip"); // 1 -> next rate
    await page.waitForTimeout(500);
    const rate = await page.evaluate(() => video.playbackRate);
    expect(rate).not.toBe(1);

    const manifestAfter = await page.evaluate(() =>
      JSON.stringify([manifest.complete, manifest.chunks.length]));
    expect(manifestAfter).toBe(manifestBefore); // audio untouched
  });
});

test("skip buttons and arrows seek exactly ±10s", async ({ page }) => {
  await withServer(async (base) => {
    await page.goto(base);
    await page.waitForTimeout(2000);
    await page.keyboard.press("Space");
    await page.waitForTimeout(1200);
    const t0 = await page.evaluate(() => +video.currentTime.toFixed(1));
    await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(900);
    const t1 = await page.evaluate(() => +video.currentTime.toFixed(1));
    await page.keyboard.press("ArrowLeft");
    await page.waitForTimeout(900);
    const t2 = await page.evaluate(() => +video.currentTime.toFixed(1));
    expect(Math.abs((t1 - t0) - 10)).toBeLessThan(1.5);
    expect(Math.abs((t2 - t1) + 10)).toBeLessThan(1.5);
  });
});

test("relative scrub scales with playback speed when matching is on", async ({ page }) => {
  await withServer(async (base) => {
    await page.goto(base);
    await page.waitForSelector(".sentence");
    await startPlayback(page);
    await setRateViaChip(page, 1.5);
    await seekToSentence(page, 1); // first prose sentence, ~0.9s global

    const hint = page.locator("#scrubHint");
    await expectRelativeScrub(page, 15, () => page.locator("#fwd10").click());
    await expect(hint).toBeVisible(); // one-time hint on first matching relative scrub
    await expect(hint).toContainText(/playback speed/i);
    await expectRelativeScrub(page, -15, () => page.locator("#back10").click());
    await expectRelativeScrub(page, 15, () => page.keyboard.press("ArrowRight"));
    await expectRelativeScrub(page, -15, () => page.keyboard.press("ArrowLeft"));

    // The first forward jump lands around 15.9s; a second one reaches the
    // fixture's end clamp (20.693s duration minus 0.5s).
    await expectRelativeScrub(page, 15, () => page.locator("#fwd10").click());
    await page.locator("#fwd10").click();
    await expect.poll(() => videoTime(page)).toBeCloseTo(20.193, 1);
  });
});

test("relative scrub stays ±10s when matching is disabled", async ({ page }) => {
  await withServer(async (base) => {
    await page.goto(base);
    await page.waitForSelector(".sentence");
    await page.locator("#cogBtn").click();
    const toggle = scrubMatchToggle(page);
    await expect(toggle).toHaveAttribute("aria-pressed", "true"); // default on
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await page.locator("#cogBtn").click(); // close menu

    await startPlayback(page);
    await setRateViaChip(page, 1.5);
    await seekToSentence(page, 1); // ~0.9s: alternating jumps stay inside the clip

    await expectRelativeScrub(page, 10, () => page.locator("#fwd10").click());
    await expectRelativeScrub(page, -10, () => page.locator("#back10").click());
    await expectRelativeScrub(page, 10, () => page.keyboard.press("ArrowRight"));
    await expectRelativeScrub(page, -10, () => page.keyboard.press("ArrowLeft"));
    await expect(page.locator("#scrubHint")).toBeHidden(); // disabled: never hinted
  });
});

test("scrub matching persists through GET /settings and refresh", async ({ page }) => {
  await withServer(async (base) => {
    await page.goto(base);
    await page.waitForSelector(".sentence");

    let settings = await page.evaluate(() =>
      fetch("/settings").then((r) => r.json()));
    expect(settings.scrub_match_playback_speed).toBe(true); // server default

    await page.locator("#cogBtn").click();
    const toggle = scrubMatchToggle(page);
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect.poll(async () => (await (await fetch(base + "/settings")).json())
      .scrub_match_playback_speed).toBe(false);

    // Wait for the debounced public URL state before refreshing; GET /settings
    // persistence can complete before the view-state URL is committed.
    await expect.poll(() => new URL(page.url()).searchParams.get("menu"))
      .toBe("settings");
    await page.reload();
    await page.waitForSelector(".sentence");
    // The open settings menu is part of the restored view; toggling it closed
    // here would hide the control instead of revealing it.
    await expect(page.locator("#menu")).toHaveClass(/open/);
    await expect(scrubMatchToggle(page)).toHaveAttribute("aria-pressed", "false");
    await scrubMatchToggle(page).click(); // restore on
    await expect(scrubMatchToggle(page)).toHaveAttribute("aria-pressed", "true");
    settings = await page.evaluate(() =>
      fetch("/settings").then((r) => r.json()));
    expect(settings.scrub_match_playback_speed).toBe(true);

    // The restored menu's voice page must offer the real catalog, and picking
    // a voice still opens the non-destructive switch confirmation
    // (cancelled: no audio work).
    await page.locator("#mVoice").click();
    await page.locator('#voiceList .langrow[data-lang="en-us"]').click();
    const bella = page.locator('#voiceList .v[data-id="af_bella"]');
    await expect(bella).toBeVisible();
    await bella.click();
    await expect(page.locator("#dialog")).toBeVisible();
    await expect(page.locator("#dlgBody"))
      .toContainText(/keeps the audio you already have/);
    await page.locator("#dlgCancel").click();
    await expect(page.locator("#dialog")).toBeHidden();
  });
});

test("scrub hint shows once for the first matching non-1x relative scrub", async ({ page }) => {
  await withServer(async (base) => {
    await page.goto(base);
    await page.waitForSelector(".sentence");
    await startPlayback(page);
    await setRateViaChip(page, 1.5);
    await seekToSentence(page, 1);

    const hint = page.locator("#scrubHint");
    await page.keyboard.press("ArrowRight");
    await expect(hint).toBeVisible();
    await expect(hint).toContainText(/Settings/i);
    await expect(hint).toBeHidden({ timeout: 8000 }); // transient, not a persistent pill

    await page.reload();
    await page.waitForSelector(".sentence");
    await startPlayback(page);
    await expect.poll(() => page.locator("video").evaluate(v => v.playbackRate)).toBe(1.5);
    await seekToSentence(page, 1);
    await page.keyboard.press("ArrowLeft");
    await expect(hint).toBeHidden(); // already consumed for this browser
  });
});

test("scrub hint stays hidden for 1x scrubs, absolute seeks, typing, and disabled matching",
async ({ page }) => {
  await withServer(async (base) => {
    await page.goto(base);
    await page.waitForSelector(".sentence");
    await startPlayback(page);
    await seekToSentence(page, 1);
    const hint = page.locator("#scrubHint");

    // rate 1: relative scrub moves ±10 and never hints
    await expectRelativeScrub(page, 10, () => page.keyboard.press("ArrowRight"));
    await expect(hint).toBeHidden();
    await setRateViaChip(page, 1.5); // later negative cases must not pass at 1x

    // typing in the visible comment composer: arrows move the caret, never scrub
    await page.locator(".sentence").nth(4).hover();
    await page.getByRole("button", { name: "Comment on passage" }).click();
    await expect(page.locator("#commentDialog")).toBeVisible();
    const beforeTyping = await videoTime(page);
    await page.locator("#commentText").fill("draft with arrow keys");
    await page.keyboard.press("ArrowRight");
    await expect(hint).toBeHidden();
    expect(Math.abs((await videoTime(page)) - beforeTyping)).toBeLessThan(0.01);
    await page.locator("#commentClose").click();
    await expect(page.locator("#commentDialog")).toBeHidden();

    // absolute seek (sentence click): no hint
    await seekToSentence(page, 3);
    await expect(hint).toBeHidden();

    // matching disabled at 1.5x: plain ±10, no hint
    await page.locator("#cogBtn").click();
    const toggle = scrubMatchToggle(page);
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await page.locator("#cogBtn").click(); // close menu
    await seekToSentence(page, 1);
    await expectRelativeScrub(page, 10, () => page.keyboard.press("ArrowRight"));
    await expect(hint).toBeHidden();
  });
});
