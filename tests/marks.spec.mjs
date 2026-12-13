import { test, expect } from "@playwright/test";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { ensureFixture, startServer, freePort, createProjectContext, FIXTURE_DIR } from "./helpers.mjs";

test.beforeAll(async () => { await ensureFixture(); });


async function withServer(fn, projectRoot, sessionDir) {
  const port = freePort();
  const server = await startServer(port, {}, {
    projectRoot, ...(sessionDir ? { sessionDir } : {}),
  });
  try {
    return await fn(`http://127.0.0.1:${port}`, server);
  } finally {
    server.kill();
    if (server.exitCode === null) await new Promise(resolve => server.once("exit", resolve));
  }
}

async function request(base, path, body, method = "POST") {
  return fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function addMark(base, units, overrides = {}) {
  return request(base, "/marks", { units, ...overrides });
}

test("marks use server-derived range anchors, are idempotent, removable and durable across restart", async () => {
  const context = createProjectContext();
  const projectRoot = context.projectRoot;
  const units = [1, 2];
  try {
    await withServer(async (base, server) => {
      const state = await (await fetch(base + "/project.json")).json();
      expect(state.version).toBe(1);
      expect(state.currentSessionId).toBeTruthy();
      const created = await addMark(base, units);

      expect(created.ok).toBe(true);
      const { mark } = await created.json();
      expect(mark.units).toEqual(units);
      expect(mark.sessionId).toBe(state.currentSessionId);
      expect(mark.excerpt).toBe("The first paragraph mentions the harbor so alignment has anchors. The lighthouse keeps time.");
      expect(mark.excerpt).not.toContain("forged");
      const forged = await addMark(base, units, {
        excerpt: "forged client text", times: [-100, -99], sessionId: "forged",
      });
      if (forged.ok) {
        const { mark: forgedMark } = await forged.json();
        expect(forgedMark.excerpt).toBe(mark.excerpt);
        expect(forgedMark.times).toEqual(mark.times);
        expect(forgedMark.sessionId).toBe(state.currentSessionId);
      } else {
        expect(forged.status).toBeGreaterThanOrEqual(400);
      }
      const manifest = await (await fetch(base + "/manifest.json")).json();
      const subtitle = await (await fetch(base + "/subs/" + manifest.full.subs)).text();
      const cues = [...subtitle.matchAll(/(\d+):(\d+):([\d.]+) --> (\d+):(\d+):([\d.]+)\s+([^\r\n]+)/g)];
      const seconds = (h, m, s) => Number(h) * 3600 + Number(m) * 60 + Number(s);
      const firstCue = cues.find(match => match[7].trim() === "The first paragraph mentions the harbor so alignment has anchors.");
      const secondCue = cues.find(match => match[7].trim() === "The lighthouse keeps time.");
      expect(firstCue).toBeTruthy();
      expect(secondCue).toBeTruthy();
      expect(mark.times[0]).toBe(seconds(firstCue[1], firstCue[2], firstCue[3]));
      expect(mark.times[1]).toBe(seconds(secondCue[4], secondCue[5], secondCue[6]));
      const again = await (await addMark(base, units)).json();
      expect(again.mark.id).toBe(mark.id);
      const refreshed = await (await fetch(base + "/project.json")).json();
      expect(refreshed.marks.filter(item => item.id === mark.id)).toHaveLength(1);

    }, projectRoot);
    await withServer(async base => {
      const state = await (await fetch(base + "/project.json")).json();
      expect(state.marks).toHaveLength(1);
      expect(state.marks[0].units).toEqual(units);
    }, projectRoot);
    await withServer(async (base, server) => {
      const state = await (await fetch(base + "/project.json")).json();
      const mark = state.marks[0];
      const removed = await request(base, `/marks/${encodeURIComponent(mark.id)}`, undefined, "DELETE");
      expect(removed.ok).toBe(true);
      expect((await removed.json()).deleted).toBe(mark.id);
      const events = readFileSync(join(server.sessionDir, "events.jsonl"), "utf8")
        .trim().split("\n").map(line => JSON.parse(line));
      expect(events.map(event => event.type)).toEqual(["session.created", "mark.added", "mark.removed"]);
      expect(events.every(event => event.sessionId === state.currentSessionId && event.id && event.createdAt)).toBe(true);
      expect(new Set(events.map(event => event.id)).size).toBe(events.length);
    }, projectRoot);
  } finally {
    context.cleanup();
  }
});

test("invalid mark ranges, malformed JSON, missing marks and cross-origin writes are rejected", async () => {
  await withServer(async base => {
    for (const units of [[-1, 0], [0, 99999], [2, 1], [0.5, 1], ["0", 1], [0]]) {
      const response = await addMark(base, units);
      expect(response.status).toBeGreaterThanOrEqual(400);
    }
    const malformed = await fetch(base + "/marks", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{bad",
    });
    expect(malformed.status).toBeGreaterThanOrEqual(400);
    expect((await request(base, "/marks/not-a-mark", undefined, "DELETE")).status).toBe(404);
    const foreign = await fetch(base + "/marks", {
      method: "POST", headers: { "Content-Type": "application/json", Origin: "https://example.com" },
      body: JSON.stringify({ units: [0, 0] }),
    });
    expect(foreign.status).toBeGreaterThanOrEqual(400);
  });
});

test("matching foreign Host and Origin cannot write project marks", async () => {
  const context = createProjectContext();
  try {
    await withServer(async base => {
      const port = new URL(base).port;
      const postWithHeaders = (host, origin) => new Promise((resolve, reject) => {
        const body = JSON.stringify({ units: [1, 1] });
        const response = httpRequest(`${base}/marks`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
            Host: host,
            Origin: origin,
          },
        }, response => {
          response.resume();
          response.on("end", () => resolve(response.statusCode));
        });
        response.on("error", reject);
        response.end(body);
      });
      const state = async () => (await (await fetch(base + "/project.json")).json()).marks;
      const initialMarks = await state();
      expect(initialMarks).toEqual([]);

      expect(await postWithHeaders(
        `attacker.invalid:${port}`,
        `http://attacker.invalid:${port}`,
      )).toBe(403);
      expect(await state()).toEqual(initialMarks);

      expect(await postWithHeaders(
        `attacker.invalid:${port}`,
        `http://127.0.0.1:${port}`,
      )).toBe(403);
      expect(await state()).toEqual(initialMarks);

      expect(await postWithHeaders(
        `127.0.0.1:${port}`,
        `http://127.0.0.1:${port}`,
      )).toBe(200);
      expect(await state()).toHaveLength(1);
    }, context.projectRoot);
  } finally {
    context.cleanup();
  }
});

test("a failed event append recovers an interrupted JSONL tail without losing or duplicating its mark event", async () => {
  const context = createProjectContext();
  try {
    await withServer(async (base, server) => {
      const logPath = join(server.sessionDir, "events.jsonl");
      const blockedPath = logPath + ".blocked";
      const { renameSync, mkdirSync, rmdirSync } = await import("node:fs");
      const priorLog = readFileSync(logPath, "utf8");
      const priorEvents = priorLog.trim().split("\n").map(line => JSON.parse(line));
      expect(priorEvents.map(event => event.type)).toEqual(["session.created"]);

      renameSync(logPath, blockedPath);
      mkdirSync(logPath);
      try {
        const failed = await addMark(base, [1, 1]);
        expect(failed.status).toBeGreaterThanOrEqual(400);
      } finally {
        rmdirSync(logPath);
        renameSync(blockedPath, logPath);
      }

      writeFileSync(logPath, priorLog.trimEnd() + "\n" + '{"type":"mark.added","id":"interrupted');
      const retry = await addMark(base, [1, 1]);
      expect(retry.ok).toBe(true);
      const { mark } = await retry.json();
      const repeated = await (await addMark(base, [1, 1])).json();
      expect(repeated.mark.id).toBe(mark.id);

      const state = await (await fetch(base + "/project.json")).json();
      expect(state.marks.filter(item => item.id === mark.id)).toHaveLength(1);
      const events = readFileSync(logPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(events[0]).toMatchObject({
        type: "session.created",
        id: priorEvents[0].id,
        sessionId: state.currentSessionId,
      });
      const added = events.filter(event => event.type === "mark.added" && event.sessionId === state.currentSessionId);
      expect(added).toHaveLength(1);
      expect(added[0].id).toBeTruthy();
      expect(new Set(events.map(event => event.id)).size).toBe(events.length);
    }, context.projectRoot);
  } finally {
    context.cleanup();
  }
});

test("event logs accept a complete final record without a newline and reject completed malformed records", async () => {
  const context = createProjectContext();
  try {
    await withServer(async (base, server) => {
      const logPath = join(server.sessionDir, "events.jsonl");
      const original = readFileSync(logPath, "utf8");
      const initial = original.trim().split("\n").map(line => JSON.parse(line));
      expect(initial.map(event => event.type)).toEqual(["session.created"]);

      writeFileSync(logPath, original.trimEnd());
      const created = await addMark(base, [1, 1]);
      expect(created.ok).toBe(true);
      const mark = (await created.json()).mark;
      const followed = readFileSync(logPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(followed.map(event => event.type)).toEqual(["session.created", "mark.added"]);
      expect(followed[0].id).toBe(initial[0].id);
      expect((await (await fetch(base + "/project.json")).json()).marks[0].id).toBe(mark.id);

      writeFileSync(logPath, readFileSync(logPath, "utf8") + "{malformed completed record}\n");
      const rejected = await addMark(base, [2, 2]);
      expect(rejected.status).toBeGreaterThanOrEqual(400);
      expect(await rejected.text()).toBeTruthy();
    }, context.projectRoot);
  } finally {
    context.cleanup();
  }
});

test("concurrent server processes preserve shared project writes and truthful event logs", async () => {
  const context = createProjectContext();
  const firstPort = freePort();
  const secondPort = freePort();
  const first = await startServer(firstPort, {}, { projectRoot: context.projectRoot });
  const second = await startServer(secondPort, {}, { projectRoot: context.projectRoot });
  try {
    const firstBase = `http://127.0.0.1:${firstPort}`;
    const secondBase = `http://127.0.0.1:${secondPort}`;
    const state = await (await fetch(firstBase + "/project.json")).json();
    const responses = await Promise.all([
      ...Array.from({ length: 4 }, (_, i) => addMark(firstBase, [i + 1, i + 1])),
      ...Array.from({ length: 4 }, (_, i) => addMark(secondBase, [i + 5, i + 5])),
    ]);
    expect(responses.every(response => response.ok)).toBe(true);
    const result = await (await fetch(firstBase + "/project.json")).json();
    expect(result.marks).toHaveLength(8);
    expect(new Set(result.marks.map(mark => mark.units[0])).size).toBe(8);
    expect(result.currentSessionId).toBe(state.currentSessionId);

    const finished = await request(firstBase, "/events", { type: "playback.finished" });
    expect(finished.ok).toBe(true);
    expect((await finished.json()).event).toMatchObject({
      type: "playback.finished", sessionId: state.currentSessionId,
    });
    expect((await request(firstBase, "/events", { type: "anything.else" })).status)
      .toBeGreaterThanOrEqual(400);
  } finally {
    first.kill();
    second.kill();
    context.cleanup();
  }
});

test("hover and real sentence-boundary drag save exact project marks and seek while paused", async ({ page }) => {
  const context = createProjectContext();
  try {
    const projectRoot = context.projectRoot;
    await withServer(async base => {
    await page.goto(base);
    await page.waitForSelector(".sentence");
    const sentences = page.locator(".sentence");
    const bookmarkBubble = page.locator("#bkBubble");
    await sentences.nth(1).hover();
    await expect(bookmarkBubble).toBeVisible();
    const hoverPath = await page.evaluate(() => {
      const sentence = document.querySelectorAll(".sentence")[1].getBoundingClientRect();
      const bubble = document.querySelector("#bkBubble").getBoundingClientRect();
      return {
        sentence: { x: sentence.left + sentence.width / 2, y: sentence.top + sentence.height / 2 },
        gap: { x: bubble.left + bubble.width / 2, y: (bubble.bottom + sentence.top) / 2 },
        bubble: { x: bubble.left + bubble.width / 2, y: bubble.top + bubble.height / 2 },
      };
    });
    await page.mouse.move(hoverPath.sentence.x, hoverPath.sentence.y);
    await page.mouse.move(hoverPath.gap.x, hoverPath.gap.y);
    await expect(bookmarkBubble).toBeVisible();
    await page.mouse.move(hoverPath.bubble.x, hoverPath.bubble.y);
    await expect(bookmarkBubble).toBeVisible();
    await page.mouse.click(hoverPath.bubble.x, hoverPath.bubble.y);
    await expect(sentences.nth(1)).toHaveClass(/bookmarked/);
    const hoverState = await (await fetch(base + "/project.json")).json();
    expect(hoverState.marks.some(mark => mark.units[0] === 1 && mark.units[1] === 1)).toBe(true);

    await sentences.nth(3).scrollIntoViewIfNeeded();
    const endpoints = await page.evaluate(() => {
      const all = [...document.querySelectorAll(".sentence")];
      const point = (element, offset) => {
        const range = document.createRange();
        range.setStart(element.firstChild, offset);
        range.collapse(true);
        const rect = range.getBoundingClientRect();
        return { x: rect.left, y: rect.top + rect.height / 2 };
      };
      return {
        start: point(all[2], 5),
        end: point(all[4], 0),
      };
    });
    await page.mouse.move(endpoints.start.x, endpoints.start.y);
    await page.mouse.down();
    await page.mouse.move(endpoints.end.x, endpoints.end.y, { steps: 12 });
    await page.mouse.up();
    await expect(page.locator("#bkBubble")).toBeVisible();
    await page.locator("#bkBubble").click();
    for (const index of [2, 3]) await expect(sentences.nth(index)).toHaveClass(/bookmarked/);
    await expect(sentences.nth(4)).not.toHaveClass(/bookmarked/);
    const state = await (await fetch(base + "/project.json")).json();
    const rangeMark = state.marks.find(mark => mark.units[0] === 2 && mark.units[1] === 3);
    expect(rangeMark).toBeTruthy();
    expect(state.marks.some(mark => mark.units[0] === 2 && mark.units[1] === 3)).toBe(true);
    await expect(sentences.nth(2).locator(".bookmark-marker")).toHaveCount(1);
    await expect(sentences.nth(3).locator(".bookmark-marker")).toHaveCount(0);
    await expect(sentences.nth(4).locator(".bookmark-marker")).toHaveCount(0);
    expect(await sentences.evaluateAll(elements => elements.flatMap((element, index) =>
      element.classList.contains("bookmarked") ? [index] : [],
    ))).toEqual([1, 2, 3]);
    expect(state.marks.some(mark => mark.units[0] === 2 && mark.units[1] === 4)).toBe(false);
    expect(await sentences.evaluateAll(elements => elements.flatMap((element, index) =>
      element.classList.contains("bookmarked") ? [index] : [],
    ))).toEqual([1, 2, 3]);
    const otherSessionDir = join(context.projectRoot, ".read-to-me", "sessions", "other-session");
    cpSync(FIXTURE_DIR, otherSessionDir, { recursive: true });
    rmSync(join(otherSessionDir, "events.jsonl"), { force: true });
    rmSync(join(otherSessionDir, ".events.lock"), { force: true });
    await withServer(async otherBase => {
      const otherState = await (await fetch(otherBase + "/project.json")).json();
      expect(otherState.sessions.map(session => session.id)).toContain(state.currentSessionId);
      expect(otherState.sessions).toHaveLength(2);
      const response = await addMark(otherBase, [5, 5]);
      expect(response.ok).toBe(true);
      const otherMark = (await response.json()).mark;
      expect(otherMark.sessionId).toBe(otherState.currentSessionId);
      expect(otherMark.sessionId).not.toBe(state.currentSessionId);
    }, context.projectRoot, otherSessionDir);
    await page.locator("#marksBtn").click();
    await expect(page.locator("#marksPanel")).toBeVisible();
    const markButton = page.locator(`#marksList [data-mark-id="${rangeMark.id}"]`);
    await expect(markButton).toBeVisible();
    await page.evaluate(() => video.pause());
    await markButton.click();
    await expect.poll(() => page.evaluate(() => video.paused)).toBe(true);
    const jumped = await page.evaluate(() => video.currentTime);
    expect(jumped).toBeCloseTo(rangeMark.times[0], 1);
    expect(jumped).toBeGreaterThan(0);
    const canonicalText = await (await fetch(base + "/text.json")).json();
    await expect(page.locator(".sentence.active")).toHaveText(canonicalText.units[rangeMark.units[0]]);
    await page.reload();
    await page.waitForSelector(".sentence.bookmarked");
    await page.locator("#marksBtn").click();
    await page.locator("#marksFilter").selectOption("project");
    await expect(page.locator("#marksList .mark-session")).toHaveCount(2);
    await expect(page.locator("#marksList .mark-unavailable"))
      .toContainText("The second section talks about compasses and charts.");
    await expect(page.locator("#marksList .mark-unavailable button")).toHaveCount(0);
    await page.locator("#marksFilter").selectOption("session");
    await expect(page.locator("#marksList .mark-session")).toHaveCount(1);
    await expect(page.locator("#marksList .mark-unavailable")).toHaveCount(0);
    await expect(page.locator("#marksList .mark-jump")).toHaveCount(2);
    await page.locator("#marksFilter").selectOption("project");
    await expect(page.locator("#marksList .mark-unavailable"))
      .toContainText("The second section talks about compasses and charts.");
    const persisted = await (await fetch(base + "/project.json")).json();
    expect(persisted.marks.find(mark => mark.id === rangeMark.id).excerpt)
      .toBe("The lighthouse keeps time. Every sentence ends with a period.");
    const newMarkResponse = await addMark(base, [5, 5]);
    expect(newMarkResponse.ok).toBe(true);
    const newMark = (await newMarkResponse.json()).mark;
    await expect(page.locator(`#marksList [data-mark-id="${newMark.id}"]`)).toBeVisible();
    await page.locator(`#marksList [data-remove-mark-id="${rangeMark.id}"]`).click();
    await expect(sentences.nth(2)).not.toHaveClass(/bookmarked/);
    await expect(sentences.nth(3)).not.toHaveClass(/bookmarked/);
    await expect(sentences.nth(2).locator(".bookmark-marker")).toHaveCount(0);
    await expect(page.locator(`#marksList [data-mark-id="${rangeMark.id}"]`)).toHaveCount(0);
    }, projectRoot);
  } finally {
    context.cleanup();
  }
});
test("bookmark bubble remains reachable after sentence reentry and marks the original sentence", async ({ page }) => {
  const context = createProjectContext();
  try {
    await withServer(async base => {
      await page.goto(base);
      await page.waitForSelector(".sentence");
      const sentences = page.locator(".sentence");
      const sentence = sentences.nth(2);
      const bubble = page.locator("#bkBubble");
      await sentence.hover();
      await expect(bubble).toBeVisible();

      const sentenceBox = await sentence.boundingBox();
      const bubbleBox = await bubble.boundingBox();
      const from = await page.evaluate(() => {
        const target = document.querySelectorAll(".sentence")[2];
        const range = document.createRange();
        range.selectNodeContents(target);
        const rect = range.getClientRects()[0];
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        return { x, y, hitsTarget: document.elementFromPoint(x, y)?.closest(".sentence") === target };
      });
      expect(from.hitsTarget).toBe(true);
      const to = {
        x: bubbleBox.x + bubbleBox.width / 2,
        y: bubbleBox.y + bubbleBox.height / 2,
      };

      // Leave the sentence into the interstitial gap, then re-enter it before the hide delay expires.
      await page.mouse.move(from.x, from.y);
      await page.mouse.move(to.x, (bubbleBox.y + bubbleBox.height + sentenceBox.y) / 2);
      await page.mouse.move(from.x, from.y);
      await page.waitForTimeout(220);
      await expect(bubble).toBeVisible();

      // Follow the real pointer path through the gap and neighboring text line to the original bubble.
      await page.mouse.move(from.x, from.y);
      await page.mouse.move(to.x, to.y, { steps: 18 });
      await expect(bubble).toBeVisible();
      await page.mouse.click(to.x, to.y);

      await expect.poll(async () => (await (await fetch(base + "/project.json")).json()).marks.length).toBe(1);
      const marks = (await (await fetch(base + "/project.json")).json()).marks;
      expect(marks).toHaveLength(1);
      expect(marks[0].units).toEqual([2, 2]);
    }, context.projectRoot);
  } finally {
    context.cleanup();
  }
});
test("opening and closing marks preserves book geometry and keeps theme, marks, and settings on the right", async ({ page }) => {
  const context = createProjectContext();
  try {
    await withServer(async base => {
      await page.goto(base);
      await page.waitForSelector(".sentence");
      await expect(page.locator("#marksPanel")).toBeHidden();
      const headerButtons = await page.locator("#header button.hbtn").evaluateAll(buttons =>
        buttons.map(button => button.id),
      );
      expect(headerButtons).toEqual(["themeBtn", "marksBtn", "cogBtn"]);
      const headerPositions = await page.evaluate(() => {
        const title = document.querySelector("#docTitle").getBoundingClientRect();
        const buttons = [...document.querySelectorAll("#header button.hbtn")];
        return {
          titleRight: title.right,
          buttons: buttons.map(button => {
            const { left, right } = button.getBoundingClientRect();
            return { left, right };
          }),
        };
      });
      expect(headerPositions.buttons[0].left).toBeGreaterThanOrEqual(headerPositions.titleRight);
      expect(headerPositions.buttons[1].left).toBeGreaterThan(headerPositions.buttons[0].right);
      expect(headerPositions.buttons[2].left).toBeGreaterThan(headerPositions.buttons[1].right);
      const originalGeometry = await page.locator("#book").evaluate(book => ({
        book: (() => {
          const { x, y, width, height } = book.getBoundingClientRect();
          return { x, y, width, height };
        })(),
        sentences: [...book.querySelectorAll(".sentence")].map(sentence =>
          [...sentence.getClientRects()].map(rect => ({
            x: rect.x, y: rect.y, width: rect.width, height: rect.height,
          })),
        ),
      }));
      await page.locator("#marksBtn").click();
      await expect(page.locator("#marksPanel")).toBeVisible();
      const openGeometry = await page.locator("#book").evaluate(book => ({
        book: (() => {
          const { x, y, width, height } = book.getBoundingClientRect();
          return { x, y, width, height };
        })(),
        sentences: [...book.querySelectorAll(".sentence")].map(sentence =>
          [...sentence.getClientRects()].map(rect => ({
            x: rect.x, y: rect.y, width: rect.width, height: rect.height,
          })),
        ),
      }));
      expect(openGeometry).toEqual(originalGeometry);
      await page.locator("#marksClose").click();
      await expect(page.locator("#marksPanel")).toBeHidden();
      const finalGeometry = await page.locator("#book").evaluate(book => ({
        book: (() => {
          const { x, y, width, height } = book.getBoundingClientRect();
          return { x, y, width, height };
        })(),
        sentences: [...book.querySelectorAll(".sentence")].map(sentence =>
          [...sentence.getClientRects()].map(rect => ({
            x: rect.x, y: rect.y, width: rect.width, height: rect.height,
          })),
        ),
      }));
      expect(finalGeometry).toEqual(openGeometry);
    }, context.projectRoot);
  } finally {
    context.cleanup();
  }
});
