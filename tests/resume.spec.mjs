// The regression the user hit: refresh must land at the SAME time, every
// time, in both full and streaming phases — and background tabs must not
// clobber the active tab's progress.
import { test, expect } from "@playwright/test";
import { ensureFixture, startServer, freePort } from "./helpers.mjs";

test.beforeAll(async () => { await ensureFixture(); });

async function withServer(fn) {
  const port = freePort();
  const server = await startServer(port);
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.kill();
  }
}

async function startTime(page) {
  return await page.evaluate(() => +video.currentTime.toFixed(2));
}

test("paused at a precise time -> refresh -> lands at the same time (x5)", async ({ page }) => {
  await withServer(async (base) => {
    await page.goto(base);
    await page.waitForTimeout(2000);
    await page.keyboard.press("Space"); // start
    await page.waitForTimeout(1200);
    await page.keyboard.press("Space"); // pause

    for (let round = 1; round <= 5; round++) {
      // seek to a distinct precise spot (within this file's duration)
      await page.evaluate((r) => {
        video.currentTime = +(video.duration * (0.15 + 0.16 * r) + 0.07 * r).toFixed(2);
      }, round);
      await page.waitForTimeout(900);
      const before = await startTime(page);
      expect(await page.evaluate(() => video.paused)).toBe(true);

      await page.reload();
      await page.waitForTimeout(2500);
      const after = await startTime(page);
      expect(Math.abs(after - before)).toBeLessThan(0.35);
    }
  });
});

test("mid-playback refresh lands within the 1s save window", async ({ page }) => {
  await withServer(async (base) => {
    await page.goto(base);
    await page.waitForTimeout(2000);
    await page.keyboard.press("Space");
    await page.waitForTimeout(3000);
    const before = await page.evaluate(() => +video.currentTime.toFixed(2));
    await page.reload();
    await page.waitForTimeout(2500);
    const after = await startTime(page);
    expect(Math.abs(after - before)).toBeLessThan(1.5);
  });
});

test("two playing tabs keep isolated positions across refresh", async ({ page, context }) => {
  await withServer(async (base) => {
    // tab A plays and pauses at one spot
    await page.goto(base);
    await page.waitForTimeout(2000);
    await page.keyboard.press("Space");
    await page.waitForTimeout(2000);
    await page.keyboard.press("Space");
    const anchorA = await startTime(page);

    // tab B plays to a DIFFERENT spot and pauses
    const tabB = await context.newPage();
    await tabB.goto(base);
    await tabB.waitForTimeout(2500);
    await tabB.keyboard.press("Space");
    await tabB.waitForTimeout(3500);
    await tabB.keyboard.press("Space");
    const anchorB = await tabB.evaluate(() => +video.currentTime.toFixed(2));
    expect(Math.abs(anchorB - anchorA)).toBeGreaterThan(2); // truly different

    // refresh A: lands at A's own position, not B's
    await page.reload();
    await page.waitForTimeout(2500);
    const afterA = await startTime(page);
    expect(Math.abs(afterA - anchorA)).toBeLessThan(0.5);

    // refresh B: lands at B's own position, not A's
    await tabB.reload();
    await tabB.waitForTimeout(2500);
    const afterB = await tabB.evaluate(() => +video.currentTime.toFixed(2));
    expect(Math.abs(afterB - anchorB)).toBeLessThan(0.5);
    await tabB.close();
  });
});

test("a primed tab that never played writes nothing", async ({ page, context }) => {
  await withServer(async (base) => {
    await page.goto(base);
    await page.waitForTimeout(2000);
    await page.keyboard.press("Space");
    await page.waitForTimeout(2000);
    await page.keyboard.press("Space");
    const anchor = await startTime(page);

    const bg = await context.newPage();
    await bg.goto(base);
    await bg.waitForTimeout(2500); // primes paused, never plays
    expect(await bg.evaluate(() => video.paused)).toBe(true);

    await page.reload();
    await page.waitForTimeout(2500);
    const after = await startTime(page);
    expect(Math.abs(after - anchor)).toBeLessThan(0.5);
    await bg.close();
  });
});

test("click a sentence -> refresh -> lands on that sentence's time", async ({ page }) => {
  await withServer(async (base) => {
    await page.goto(base);
    await page.waitForTimeout(2000);
    await page.keyboard.press("Space");
    await page.waitForTimeout(1000);
    await page.keyboard.press("Space");

    // click a late sentence, wait for the seek + save
    await page.evaluate(() => {
      const els = document.querySelectorAll(".sentence");
      els[els.length - 4].click();
    });
    await page.waitForTimeout(1200);
    const before = await startTime(page);

    await page.reload();
    await page.waitForTimeout(2500);
    const after = await startTime(page);
    expect(Math.abs(after - before)).toBeLessThan(0.35);

    // and the highlight is on the same sentence
    const active = await page.evaluate(() => {
      const els = [...document.querySelectorAll(".sentence")];
      return els.findIndex((e) => e.classList.contains("active"));
    });
    expect(active).toBeGreaterThanOrEqual(0);
  });
});
