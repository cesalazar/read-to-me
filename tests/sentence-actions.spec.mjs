// Regression coverage for the floating sentence actions (Bookmark / Comment):
// ONE authoritative visible target shared by both clicks, kept stable while
// the pointer travels through the approach corridor, genuinely retargeted on
// deliberate movement to another sentence, and dismissed on exit / scroll /
// resize. Pointer paths use real native mouse movement at the captured layout
// (sans reading font, 680px book, 1200x850 viewport) against a real served
// project — no mocked app state or copied fixture internals.
import { test, expect } from "@playwright/test";
import { ensureFixture, startServer, freePort, createProjectContext } from "./helpers.mjs";

test.beforeAll(async () => { await ensureFixture(); });

test.use({ viewportSize: { width: 1200, height: 850 } });

async function withServer(fn, projectRoot) {
  const port = freePort();
  const server = await startServer(port, {}, { projectRoot });
  try {
    return await fn(`http://127.0.0.1:${port}`, server);
  } finally {
    server.kill();
    if (server.exitCode === null) await new Promise(resolve => server.once("exit", resolve));
  }
}

async function projectState(base) {
  return (await fetch(base + "/project.json")).json();
}

async function sentenceIndex(page, text) {
  const index = await page.locator(".sentence")
    .evaluateAll((els, t) => els.findIndex(el => el.textContent.trim() === t), text);
  expect(index, `fixture sentence present: ${text}`).toBeGreaterThanOrEqual(0);
  return index;
}

async function actionHoverTexts(page) {
  return page.locator(".sentence.action-hover")
    .evaluateAll(els => els.map(el => el.textContent.trim()));
}

/* A pointer-entry point guaranteed to land inside the sentence's own text
   (union-box centers can fall in inter-line or inter-span gaps). */
async function hoverPoint(page, index, which = "first") {
  const point = await page.evaluate(({ index, which }) => {
    const el = document.querySelectorAll(".sentence")[index];
    const rects = [...el.getClientRects()];
    const rect = which === "last" ? rects[rects.length - 1] : rects[0];
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    return {
      x, y,
      hits: hit != null && hit.closest(".sentence") === el,
    };
  }, { index, which });
  expect(point.hits, `entry point lands on sentence ${index}`).toBe(true);
  return point;
}

async function bubbleCenter(page, selector) {
  return page.evaluate((sel) => {
    const rect = document.querySelector(sel).getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }, selector);
}

/* The user-required accent indicator: the action target and each floating
   button must show a stroke in the accent color. Border, outline, or inset
   shadow all count; the color must match --accent (normalized to rgb). */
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
  expect(reports.length, `selector matched: ${selector}`).toBeGreaterThan(0);
  for (const report of reports) {
    expect(report.strokes, `${selector} shows an accent-colored stroke`).toContain(report.accent);
  }
}

/* Exact reported bug: the path from the hovered sentence toward the Comment
   button crosses an earlier sentence's text; the old guard only covered the
   bookmark side, so the target silently retargeted mid-approach. The
   original target must stay indicated AND the original button coordinate
   must open/save that sentence — not the one the pointer crossed. */
test("approaching the comment action across earlier text keeps the hovered sentence as the target", async ({ page }) => {
  const context = createProjectContext();
  const text = "Every sentence ends with a period.";
  try {
    await withServer(async base => {
      await page.goto(base);
      await page.waitForSelector(".sentence");
      const index = await sentenceIndex(page, text);
      const entry = await hoverPoint(page, index, "last");
      const commentBubble = page.getByRole("button", { name: "Comment on passage" });

      await page.mouse.move(entry.x, entry.y);
      await expect(commentBubble).toBeVisible();
      await expect.poll(() => actionHoverTexts(page)).toEqual([text]);

      // Reported geometry precondition: the straight approach path crosses an
      // earlier sentence (fails loudly instead of passing vacuously if the
      // layout ever stops reproducing the captured scenario).
      const target = await bubbleCenter(page, "#commentBubble");
      const crossesEarlier = await page.evaluate(({ x1, y1, x2, y2, index }) => {
        const all = [...document.querySelectorAll(".sentence")];
        for (let t = 0.05; t < 1; t += 0.05) {
          const hit = document.elementFromPoint(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t)
            ?.closest(".sentence");
          if (hit && all.indexOf(hit) < index) return true;
        }
        return false;
      }, { x1: entry.x, y1: entry.y, x2: target.x, y2: target.y, index });
      expect(crossesEarlier, "approach path crosses an earlier sentence (reported layout)").toBe(true);

      await page.mouse.move(target.x, target.y, { steps: 18 });

      // The original target stays indicated and the buttons have not moved...
      await expect.poll(() => actionHoverTexts(page)).toEqual([text]);
      await expect(commentBubble).toBeVisible();

      // ...so the ORIGINAL click coordinate opens the correct passage quote
      // and saves that unit (pre-fix this silently acted on the crossed
      // sentence or missed the moved button entirely).
      await page.mouse.click(target.x, target.y);
      await expect(page.locator("#commentDialog")).toBeVisible();
      await expect(page.locator("#commentThread .passage-quote")).toContainText(text);

      await page.locator("#commentText").fill("Regression note on the crossed target");
      await page.locator("#commentText").press("Control+Enter");
      await expect.poll(async () => (await projectState(base)).comments.length).toBe(1);
      const comments = (await projectState(base)).comments;
      expect(comments[0].units).toEqual([index, index]);
      expect(comments[0].text).toBe("Regression note on the crossed target");
    }, context.projectRoot);
  } finally {
    context.cleanup();
  }
});

/* Second captured failure: gliding smoothly along the line from sentence 2
   onto sentence 3 (start right-14 inside sentence 2, verified by
   elementFromPoint to avoid the next span's padding overlap) froze the
   action target on sentence 2 even though native :hover reached sentence 3.
   Direct movement to a genuinely different sentence must retarget. */
test("gliding along the line onto the next sentence retargets the actions to it", async ({ page }) => {
  const context = createProjectContext();
  const fromText = "The lighthouse keeps time.";
  const toText = "Every sentence ends with a period.";
  try {
    await withServer(async base => {
      await page.goto(base);
      await page.waitForSelector(".sentence");
      const from = await sentenceIndex(page, fromText);
      const to = await sentenceIndex(page, toText);

      const start = await page.evaluate((index) => {
        const all = [...document.querySelectorAll(".sentence")];
        const el = all[index];
        const rect = [...el.getClientRects()].at(-1);
        const x = rect.right - 14;
        const y = rect.top + rect.height / 2;
        const hit = document.elementFromPoint(x, y);
        return { x, y, startIndex: hit ? all.indexOf(hit.closest(".sentence")) : -1 };
      }, from);
      expect(start.startIndex, "start point belongs to the source sentence").toBe(from);

      await page.mouse.move(start.x, start.y);
      await expect(page.locator("#bkBubble")).toBeVisible();
      await expect.poll(() => actionHoverTexts(page)).toEqual([fromText]);

      const dest = await hoverPoint(page, to, "first");
      await page.mouse.move(dest.x, dest.y, { steps: 20 });

      // Native :hover follows the pointer onto the next sentence; the shared
      // visible target must follow it (pre-fix it stayed on sentence 2).
      expect(await page.evaluate(() => document.querySelector(".sentence:hover")?.textContent.trim() ?? null)).toBe(toText);
      await expect.poll(() => actionHoverTexts(page)).toEqual([toText]);
      await expect(page.getByRole("button", { name: "Comment on passage" })).toBeVisible();

      const target = await bubbleCenter(page, "#commentBubble");
      await page.mouse.click(target.x, target.y);
      await expect(page.locator("#commentDialog")).toBeVisible();
      await expect(page.locator("#commentThread .passage-quote")).toContainText(toText);

      await page.locator("#commentText").fill("Glide retarget note");
      await page.locator("#commentText").press("Control+Enter");
      await expect.poll(async () => (await projectState(base)).comments.length).toBe(1);
      expect((await projectState(base)).comments[0].units).toEqual([to, to]);
    }, context.projectRoot);
  } finally {
    context.cleanup();
  }
});

/* The corridor must cover BOTH actions: moving off the target through the
   gap into the bookmark button, then across the between-buttons gap onto the
   comment button, keeps the same single target for both clicks. */
test("moving through the gap and between both actions keeps one target and bookmarks that unit", async ({ page }) => {
  const context = createProjectContext();
  const text = "Sailors read them at dusk.";
  try {
    await withServer(async base => {
      await page.goto(base);
      await page.waitForSelector(".sentence");
      const index = await sentenceIndex(page, text);
      const entry = await hoverPoint(page, index);
      const bookmarkBubble = page.getByRole("button", { name: "Bookmark this sentence" });
      const commentBubble = page.getByRole("button", { name: "Comment on passage" });

      await page.mouse.move(entry.x, entry.y);
      await expect(bookmarkBubble).toBeVisible();

      const bk = await bubbleCenter(page, "#bkBubble");
      await page.mouse.move(bk.x, bk.y, { steps: 10 });
      await expect(bookmarkBubble).toBeVisible();
      await expect.poll(() => actionHoverTexts(page)).toEqual([text]);

      const comment = await bubbleCenter(page, "#commentBubble");
      await page.mouse.move(comment.x, comment.y, { steps: 10 });
      await expect(commentBubble).toBeVisible();
      await expect(bookmarkBubble).toBeVisible();
      await expect.poll(() => actionHoverTexts(page)).toEqual([text]);

      const bkNow = await bubbleCenter(page, "#bkBubble");
      await page.mouse.click(bkNow.x, bkNow.y);
      await expect.poll(async () => (await projectState(base)).marks.length).toBe(1);
      const marks = (await projectState(base)).marks;
      expect(marks[0].units).toEqual([index, index]);
      await expect(page.locator(".sentence").nth(index)).toHaveClass(/bookmarked/);
    }, context.projectRoot);
  } finally {
    context.cleanup();
  }
});

/* The anti-freeze corridor must not over-freeze: deliberately hovering a
   genuinely different sentence (after scrolling) retargets both actions,
   and that sentence's comment quote and saved units are the new one. */
test("hovering a different sentence directly retargets both actions and its comment quote", async ({ page }) => {
  const context = createProjectContext();
  const fromText = "Sailors read them at dusk.";
  const toText = "The book ends here.";
  try {
    await withServer(async base => {
      await page.goto(base);
      await page.waitForSelector(".sentence");
      const from = await sentenceIndex(page, fromText);
      const to = await sentenceIndex(page, toText);

      const entry = await hoverPoint(page, from);
      await page.mouse.move(entry.x, entry.y);
      await expect(page.locator("#bkBubble")).toBeVisible();
      await expect.poll(() => actionHoverTexts(page)).toEqual([fromText]);

      await page.locator(".sentence").nth(to).scrollIntoViewIfNeeded();
      const dest = await hoverPoint(page, to);
      await page.mouse.move(dest.x, dest.y, { steps: 30 });
      await expect.poll(() => actionHoverTexts(page)).toEqual([toText]);
      await expect(page.getByRole("button", { name: "Comment on passage" })).toBeVisible();

      const target = await bubbleCenter(page, "#commentBubble");
      await page.mouse.click(target.x, target.y);
      await expect(page.locator("#commentDialog")).toBeVisible();
      await expect(page.locator("#commentThread .passage-quote")).toContainText(toText);

      await page.locator("#commentText").fill("Direct retarget note");
      await page.locator("#commentText").press("Control+Enter");
      await expect.poll(async () => (await projectState(base)).comments.length).toBe(1);
      expect((await projectState(base)).comments[0].units).toEqual([to, to]);
    }, context.projectRoot);
  } finally {
    context.cleanup();
  }
});

/* Leaving the target and actions into unrelated content dismisses after the
   short grace; returning before the deadline cancels the stale dismissal.
   After dismissal no action target lingers. */
test("leaving the target dismisses after the grace period and returning cancels stale dismissal", async ({ page }) => {
  const context = createProjectContext();
  const text = "The first paragraph mentions the harbor so alignment has anchors.";
  try {
    await withServer(async base => {
      await page.goto(base);
      await page.waitForSelector(".sentence");
      const index = await sentenceIndex(page, text);
      const entry = await hoverPoint(page, index);
      const bookmarkBubble = page.locator("#bkBubble");

      await page.mouse.move(entry.x, entry.y);
      await expect(bookmarkBubble).toBeVisible();

      // Leave into unrelated margin, then come back inside the 180ms grace:
      // the pending dismissal must be cancelled.
      await page.mouse.move(40, 400);
      await page.waitForTimeout(100);
      await page.mouse.move(entry.x, entry.y);
      await page.waitForTimeout(200);
      await expect(bookmarkBubble).toBeVisible();
      await expect.poll(() => actionHoverTexts(page)).toEqual([text]);

      // Leave for good: bubbles hide and the target highlight clears.
      await page.mouse.move(40, 400);
      await expect(bookmarkBubble).toBeHidden();
      await expect(page.locator("#commentBubble")).toBeHidden();
      await expect(page.locator(".sentence.action-hover")).toHaveCount(0);
    }, context.projectRoot);
  } finally {
    context.cleanup();
  }
});

/* Floating actions must not hover over other text: viewport scroll and
   resize (both happen during playback follow) dismiss them. */
test("viewport scroll and resize dismiss the floating actions", async ({ page }) => {
  const context = createProjectContext();
  const text = "The lighthouse keeps time.";
  try {
    await withServer(async base => {
      await page.goto(base);
      await page.waitForSelector(".sentence");
      const index = await sentenceIndex(page, text);
      let entry = await hoverPoint(page, index);
      const bookmarkBubble = page.locator("#bkBubble");

      await page.mouse.move(entry.x, entry.y);
      await expect(bookmarkBubble).toBeVisible();

      await page.evaluate(() => window.scrollBy(0, 400));
      await expect(bookmarkBubble).toBeHidden();
      await expect(page.locator(".sentence.action-hover")).toHaveCount(0);

      // Actions still work after scrolling back.
      await page.locator(".sentence").nth(index).scrollIntoViewIfNeeded();
      entry = await hoverPoint(page, index);
      await page.mouse.move(entry.x, entry.y);
      await expect(bookmarkBubble).toBeVisible();

      await page.setViewportSize({ width: 1100, height: 800 });
      await expect(bookmarkBubble).toBeHidden();
      await expect(page.locator(".sentence.action-hover")).toHaveCount(0);
    }, context.projectRoot);
  } finally {
    context.cleanup();
  }
});

/* Genuine native drag selection targets the intersected range for both the
   bookmark save and the classes; collapsing the selection (clicking neutral
   chrome) clears the actions entirely, and a fresh hover afterwards acts on
   the hovered sentence — no stale selection snapshot. */
test("drag selection bookmarks the intersected range and collapsing it clears stale targeting", async ({ page }) => {
  const context = createProjectContext();
  const startText = "The second section talks about compasses and charts.";
  const freshText = "The final paragraph returns to the harbor.";
  try {
    await withServer(async base => {
      await page.goto(base);
      await page.waitForSelector(".sentence");
      const start = await sentenceIndex(page, startText);
      const fresh = await sentenceIndex(page, freshText);

      const endpoints = await page.evaluate((startIdx) => {
        const all = [...document.querySelectorAll(".sentence")];
        const point = (element, offset) => {
          const range = document.createRange();
          range.setStart(element.firstChild, offset);
          range.collapse(true);
          const rect = range.getBoundingClientRect();
          return { x: rect.left, y: rect.top + rect.height / 2 };
        };
        return { from: point(all[startIdx], 5), to: point(all[startIdx + 2], 0) };
      }, start);
      await page.mouse.move(endpoints.from.x, endpoints.from.y);
      await page.mouse.down();
      await page.mouse.move(endpoints.to.x, endpoints.to.y, { steps: 12 });
      await page.mouse.up();
      await expect(page.getByRole("button", { name: "Bookmark this sentence" })).toBeVisible();

      const bk = await bubbleCenter(page, "#bkBubble");
      await page.mouse.click(bk.x, bk.y);
      await expect.poll(async () => (await projectState(base)).marks.length).toBe(1);
      const marks = (await projectState(base)).marks;
      expect(marks[0].units).toEqual([start, start + 1]);
      await expect(page.locator(".sentence").nth(start)).toHaveClass(/bookmarked/);
      await expect(page.locator(".sentence").nth(start + 1)).toHaveClass(/bookmarked/);
      await expect(page.locator(".sentence").nth(start + 2)).not.toHaveClass(/bookmarked/);

      // Collapse the selection by clicking neutral header chrome.
      const neutral = await page.evaluate(() => {
        const header = document.querySelector("#header");
        const rect = header.getBoundingClientRect();
        for (let x = 4; x < rect.width - 4; x += 4) {
          if (document.elementFromPoint(x, rect.top + rect.height / 2) === header) {
            return { x, y: rect.top + rect.height / 2 };
          }
        }
        return null;
      });
      expect(neutral, "neutral header point exists").not.toBeNull();
      await page.mouse.click(neutral.x, neutral.y);
      await expect(page.locator("#bkBubble")).toBeHidden();
      await expect(page.locator("#commentBubble")).toBeHidden();
      await expect(page.locator(".sentence.action-hover")).toHaveCount(0);

      // A fresh hover after the collapse must act on the hovered sentence,
      // not the old selection range.
      const entry = await hoverPoint(page, fresh);
      await page.mouse.move(entry.x, entry.y);
      await expect.poll(() => actionHoverTexts(page)).toEqual([freshText]);
      const target = await bubbleCenter(page, "#commentBubble");
      await page.mouse.click(target.x, target.y);
      await expect(page.locator("#commentDialog")).toBeVisible();
      await expect(page.locator("#commentThread .passage-quote")).toContainText(freshText);

      await page.locator("#commentText").fill("Post-collapse hover note");
      await page.locator("#commentText").press("Control+Enter");
      await expect.poll(async () => (await projectState(base)).comments.length).toBe(1);
      expect((await projectState(base)).comments[0].units).toEqual([fresh, fresh]);
    }, context.projectRoot);
  } finally {
    context.cleanup();
  }
});

/* User-required accent indicator: the hovered/selected target text and each
   floating button carry an accent-colored stroke — including while the
   target sentence is the playing .active one — and dismissal clears it. */
test("hovered target, both actions, and the playing sentence show the accent border; dismissal clears it", async ({ page }) => {
  const context = createProjectContext();
  const text = "The lighthouse keeps time.";
  try {
    await withServer(async base => {
      await page.goto(base);
      await page.waitForSelector(".sentence");
      const index = await sentenceIndex(page, text);
      const entry = await hoverPoint(page, index);

      await page.mouse.move(entry.x, entry.y);
      await expect(page.locator("#bkBubble")).toBeVisible();
      await expectAccentStroke(page, ".sentence.action-hover");
      await expectAccentStroke(page, "#bkBubble");
      await expectAccentStroke(page, "#commentBubble");

      // Same treatment while the target is the playing .active sentence.
      await page.locator("#playBtn").click();
      await expect.poll(() => page.evaluate(() => !video.paused)).toBe(true);
      await page.evaluate(() => video.pause());
      const active = page.locator(".sentence.active");
      await expect(active).toHaveCount(1);
      await active.hover();
      await expect(page.locator("#bkBubble")).toBeVisible();
      await expectAccentStroke(page, ".sentence.active");
      await expectAccentStroke(page, "#bkBubble");
      await expectAccentStroke(page, "#commentBubble");

      // Dismissal leaves no lingering accent indicator.
      await page.mouse.move(40, 400);
      await expect(page.locator("#bkBubble")).toBeHidden();
      await expect(page.locator(".sentence.action-hover")).toHaveCount(0);
    }, context.projectRoot);
  } finally {
    context.cleanup();
  }
});
