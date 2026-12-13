import { test, expect } from "@playwright/test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { ensureFixture, startServer, freePort, createProjectContext, FIXTURE_DIR, REPO } from "./helpers.mjs";

test.beforeAll(async () => { await ensureFixture(); });

async function withServer(projectRoot, fn) {
  const port = freePort();
  const server = await startServer(port, {}, { projectRoot });
  try {
    await fn(`http://127.0.0.1:${port}`, server);
  } finally {
    server.kill();
    server.cleanup?.();
  }
}

async function request(base, path, body, method = "POST") {
  return fetch(base + path, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function createComment(base, units = [1, 2], text = "Remember this passage") {
  const response = await request(base, "/comments", { units, text });
  expect(response.ok).toBe(true);
  return (await response.json()).comment;
}

test("comments create, edit, delete and persist through the project HTTP surface", async () => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async (base, server) => {
      const created = await createComment(base);
      expect(created).toMatchObject({ sessionId: "fixture-session", threadId: "fixture-session:1:2", units: [1, 2], text: "Remember this passage", replies: [] });
      expect(created.excerpt).toBeTruthy();
      expect(created.times[1]).toBeGreaterThan(created.times[0]);
      const edit = await request(base, `/comments/${created.id}`, { text: "Updated note" }, "PATCH");
      expect(edit.ok).toBe(true);
      expect((await edit.json()).comment).toMatchObject({ id: created.id, text: "Updated note" });
      server.kill();
      const restartPort = freePort();
      const restarted = await startServer(restartPort, {}, { projectRoot: context.projectRoot, sessionDir: server.sessionDir });
      try {
        const restartedBase = `http://127.0.0.1:${restartPort}`;
        const state = await (await fetch(restartedBase + "/project.json")).json();
        expect(state.comments).toContainEqual(expect.objectContaining({ id: created.id, text: "Updated note" }));
        const removed = await request(restartedBase, `/comments/${created.id}`, undefined, "DELETE");
        expect(removed.ok).toBe(true);
        expect(await removed.json()).toEqual({ deleted: created.id });
        const finalState = await (await fetch(restartedBase + "/project.json")).json();
        expect(finalState.comments).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: created.id })]));
      } finally {
        restarted.kill();
        restarted.cleanup?.();
      }
    });
  } finally {
    context.cleanup();
  }
});

test("comment writes reject invalid text and identifiers from another session", async () => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async base => {
      for (const text of ["", "  \n ", "x".repeat(100_000)]) {
        const response = await request(base, "/comments", { units: [1, 1], text });
        expect(response.status).toBeGreaterThanOrEqual(400);
        expect(response.status).toBeLessThan(500);
      }
      const comment = await createComment(base);
      const foreignSessionDir = join(context.projectRoot, ".read-to-me", "sessions", "foreign-session");
      cpSync(FIXTURE_DIR, foreignSessionDir, { recursive: true });
      rmSync(join(foreignSessionDir, "events.jsonl"), { force: true });
      rmSync(join(foreignSessionDir, ".events.lock"), { force: true });
      const foreignPort = freePort();
      const foreignServer = await startServer(foreignPort, {}, {
        projectRoot: context.projectRoot,
        sessionDir: foreignSessionDir,
      });
      try {
        const foreignComment = await createComment(`http://127.0.0.1:${foreignPort}`, [1, 1], "Foreign session note");
        for (const [method, body] of [["PATCH", { text: "change" }], ["DELETE", undefined]]) {
          const response = await request(base, `/comments/${foreignComment.id}`, body, method);
          expect(response.status).toBeGreaterThanOrEqual(400);
          expect(response.status).toBeLessThan(500);
        }
      } finally {
        foreignServer.kill();
        foreignServer.cleanup?.();
      }
      expect((await (await fetch(base + "/project.json")).json()).comments)
        .toContainEqual(expect.objectContaining({ id: comment.id }));
    });
  } finally {
    context.cleanup();
  }
});

test("malformed persisted comment entries return JSON errors without dropping state", async () => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async base => {
      const comment = await createComment(base, [1, 1], "Keep this comment");
      const statePath = join(context.projectRoot, ".read-to-me", "read-to-me.json");
      const fs = await import("node:fs");
      const original = JSON.parse(fs.readFileSync(statePath, "utf8"));
      const malformed = { ...original, comments: [null] };
      writeFileSync(statePath, JSON.stringify(malformed), "utf8");

      for (const [method, body] of [["PATCH", { text: "Changed" }], ["DELETE", undefined]]) {
        const response = await request(base, `/comments/${comment.id}`, body, method);
        expect(response.status).toBeGreaterThanOrEqual(500);
        expect(response.headers.get("content-type")).toMatch(/application\/json/i);
        await expect(response.json()).resolves.toMatchObject({ error: expect.any(String) });
        expect(JSON.parse(fs.readFileSync(statePath, "utf8"))).toEqual(malformed);
      }
    });
  } finally {
    context.cleanup();
  }
});

test("concurrent comment submissions preserve both messages in one anchor thread", async () => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async base => {
      const responses = await Promise.all([
        request(base, "/comments", { units: [4, 5], text: "First concurrent note" }),
        request(base, "/comments", { units: [4, 5], text: "Second concurrent note" }),
      ]);
      for (const response of responses) expect(response.ok).toBe(true);
      const submitted = await Promise.all(responses.map(async response => (await response.json()).comment));
      expect(new Set(submitted.map(comment => comment.id)).size).toBe(2);
      expect(new Set(submitted.map(comment => comment.threadId))).toEqual(new Set(["fixture-session:4:5"]));
      const project = await (await fetch(base + "/project.json")).json();
      expect(project.comments.filter(comment => comment.threadId === "fixture-session:4:5")).toHaveLength(2);
    });
  } finally {
    context.cleanup();
  }
});

test("selection comments retain playback and drafts, show replies, and group with a bookmark", async ({ page }) => {
  const context = createProjectContext();
  const temporaryRoot = mkdtempSync(join(tmpdir(), "read-to-me-comment-ui-"));
  try {
    await withServer(context.projectRoot, async base => {
      await page.goto(base);
      await page.locator("#playBtn").click();
      await expect.poll(() => page.evaluate(() => video.paused)).toBe(false);
      await page.waitForSelector(".sentence");
      await page.evaluate(() => {
        const nodes = [...document.querySelectorAll(".sentence")];
        const range = document.createRange();
        range.setStart(nodes[2].firstChild, 0);
        range.setEnd(nodes[3].firstChild, nodes[3].firstChild.textContent.length);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      });
      const selectedText = await page.evaluate(() => getSelection().toString());
      expect(selectedText).toBeTruthy();
      await page.getByRole("button", { name: "Comment on passage" }).click();
      await expect(page.locator("#commentDialog")).toBeVisible();
      const commentText = page.locator("#commentText");
      await expect(commentText).toHaveAccessibleName("Add a comment");
      await expect(page.getByText("Add a comment", { exact: true })).toHaveCount(0);
      const layoutGeometry = await page.evaluate(() => {
        const thread = document.querySelector("#commentThread").getBoundingClientRect();
        const textarea = document.querySelector("#commentText").getBoundingClientRect();
        return { threadHeight: thread.height, composerHeight: textarea.height };
      });
      expect(layoutGeometry.threadHeight).toBeGreaterThan(layoutGeometry.composerHeight);
      expect(layoutGeometry.composerHeight).toBeLessThan(150);
      expect(layoutGeometry.threadHeight).toBeGreaterThan(150);
      await commentText.fill("A reader note");
      await commentText.press("Enter");
      await commentText.type("from keyboard");
      await expect(commentText).toHaveValue("A reader note\nfrom keyboard");
      expect((await (await fetch(base + "/project.json")).json()).comments).toHaveLength(0);
      await commentText.focus();
      await commentText.press("Control+Enter");
      await expect.poll(async () => (await (await fetch(base + "/project.json")).json()).comments.length).toBe(1);
      const savedState = (await (await fetch(base + "/project.json")).json()).comments;
      expect(savedState).toHaveLength(1);
      expect(savedState[0].text).toBe("A reader note\nfrom keyboard");
      await expect(page.locator("#commentThread article[data-comment-id]")).toHaveCount(1);
      const comment = savedState[0];
      expect(comment.units).toEqual([2, 3]);
      expect(comment.excerpt).toContain(selectedText.trim().slice(0, 12));
      await expect(page.locator("#commentThread")).toContainText("A reader note");
      await expect(page.getByRole("status")).not.toContainText(/saving/i);
      expect(await page.evaluate(() => video.paused)).toBe(false);

      await page.locator("#commentText").fill("unsent draft");
      const replyFile = join(temporaryRoot, "reply.md");
      writeFileSync(replyFile, "Agent reply from durable project state", "utf8");
      const reply = spawnSync("python3", [join(REPO, "scripts", "rtt.py"), "reply", comment.id, "--file", replyFile, "--project", context.projectRoot], { encoding: "utf8" });
      expect(reply.status).toBe(0);
      await expect(page.getByRole("status")).toContainText("Reply received.");
      await expect(page.getByRole("status")).not.toContainText(/saving/i);
      await expect(page.locator("#commentText")).toHaveValue("unsent draft");
      await page.reload();
      await page.waitForSelector(".sentence");
      await expect(page.locator("#commentDialog")).toBeVisible();
      await expect(page.locator("#commentThread")).toContainText("Agent reply from durable project state");
      await expect(page.locator("#commentText")).toHaveValue("unsent draft");
      await page.getByRole("button", { name: "Close comments" }).click();
      await expect(page.locator("#commentDialog")).not.toBeVisible();
      await page.evaluate(() => {
        const nodes = [...document.querySelectorAll(".sentence")];
        const range = document.createRange();
        range.setStart(nodes[2].firstChild, 0);
        range.setEnd(nodes[3].firstChild, nodes[3].firstChild.textContent.length);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      });
      await page.locator("#bkBubble").click();
      await page.locator("#marksBtn").click();
      await expect(page.locator("#marksList .mark-jump")).toHaveCount(1);
      await expect(page.locator("#marksList .comment-badge")).toContainText("1");
      await page.locator("#marksList .comment-badge").click();
      await expect(page.locator("#commentDialog")).toBeVisible();
      await expect(page.locator("#commentThread")).toContainText("Agent reply from durable project state");
      const commentArticle = page.locator(`#commentThread article[data-comment-id="${comment.id}"]`);
      await commentArticle.getByRole("button", { name: "Edit comment" }).click();
      const editForm = commentArticle.locator(`form[data-edit-form-id="${comment.id}"]`);
      const editField = editForm.locator("textarea.comment-edit");
      const commentDraft = page.locator("#commentText");
      await commentDraft.fill("unsent edit-time draft");
      const wasPlayingDuringEdit = await page.evaluate(() => !video.paused);
      const editRequests = [];
      const recordEditRequest = request => {
        if (request.url().includes(`/comments/${comment.id}`)) editRequests.push(request.method());
      };
      page.on("request", recordEditRequest);
      await editField.fill("Edited by reader");
      await editField.press("Enter");
      await editField.type("with a second line");
      await expect(editField).toHaveValue("Edited by reader\nwith a second line");
      expect((await (await fetch(base + "/project.json")).json()).comments[0].text).toBe("A reader note\nfrom keyboard");
      expect(editRequests).toEqual([]);
      const composingSubmit = await editField.evaluate(field => field.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", ctrlKey: true, isComposing: true, bubbles: true, cancelable: true,
      })));
      expect(composingSubmit).toBe(true);
      expect(editRequests).toEqual([]);
      await editField.press("Control+Enter");
      await expect(page.getByRole("status")).toContainText("Comment updated.");
      await expect(page.getByRole("status")).not.toContainText(/saving/i);
      await expect(commentArticle).toContainText("Edited by reader");
      const editedComments = (await (await fetch(base + "/project.json")).json()).comments;
      expect(editedComments).toHaveLength(1);
      expect(editedComments[0].id).toBe(comment.id);
      expect(editedComments[0].threadId).toBe(comment.threadId);
      expect(editedComments[0].units).toEqual(comment.units);
      expect(editedComments[0].text).toBe("Edited by reader\nwith a second line");
      expect(editedComments[0].replies).toHaveLength(1);
      expect(editedComments[0].replies[0].text).toBe("Agent reply from durable project state");
      expect(await commentArticle.locator(".comment-reply").count()).toBe(1);
      expect(editRequests).toEqual(["PATCH"]);
      expect(await commentDraft.inputValue()).toBe("unsent edit-time draft");
      expect(await page.evaluate(() => !video.paused)).toBe(wasPlayingDuringEdit);
      page.off("request", recordEditRequest);
      page.once("dialog", dialog => dialog.accept());
      await commentArticle.getByRole("button", { name: "Delete comment" }).click();
      await expect.poll(async () => (await (await fetch(base + "/project.json")).json()).comments).toEqual([]);
      await expect(page.locator("#commentThread article[data-comment-id]")).toHaveCount(0);
      await expect(page.getByRole("status")).toContainText("Comment deleted.");
    }, context.projectRoot);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
    context.cleanup();
  }
});
test("comment history scrolls independently and composer resize/maximize preserve the live thread", async ({ page }) => {
  const context = createProjectContext();
  const temporaryRoot = mkdtempSync(join(tmpdir(), "read-to-me-comment-layout-"));
  try {
    await withServer(context.projectRoot, async base => {
      const comments = [];
      for (let index = 0; index < 14; index++) {
        comments.push(await createComment(base, [1, 2], `History message ${index + 1}: ${"A long reader note keeps this conversation substantial. ".repeat(3)}`));
      }
      const replyFile = join(temporaryRoot, "reply.md");
      writeFileSync(replyFile, "A new reply in the overflowing conversation", "utf8");
      const reply = () => {
        const result = spawnSync("python3", [join(REPO, "scripts", "rtt.py"), "reply", comments.at(-1).id, "--file", replyFile, "--project", context.projectRoot], { encoding: "utf8" });
        expect(result.status).toBe(0);
      };
      await page.goto(base);
      await page.waitForSelector(".sentence");
      await page.locator("#playBtn").click();
      await expect.poll(() => page.evaluate(() => !video.paused)).toBe(true);
      await page.evaluate(() => {
        const nodes = [...document.querySelectorAll(".sentence")];
        const range = document.createRange();
        range.setStart(nodes[2].firstChild, 0);
        range.setEnd(nodes[2].firstChild, Math.min(12, nodes[2].firstChild.textContent.length));
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      });
      await page.locator("#marksBtn").click();
      await expect(page.locator("#marksList .comment-badge")).toContainText("14");
      await page.locator("#marksList .comment-badge").click();
      await expect(page.locator("#commentDialog")).toBeVisible();
      await page.locator("#marksClose").click();
      const thread = page.locator("#commentThread");
      await expect(thread.locator("article[data-comment-id]")).toHaveCount(14);
      await expect.poll(() => thread.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
      const beforeDrag = await page.locator("#commentComposer").evaluate(el => {
        const { height, top } = el.getBoundingClientRect();
        return { composerHeight: height, top };
      });
      const handle = page.locator("#commentResizeHandle");
      await expect(handle).toHaveAttribute("role", "separator");
      const box = await handle.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2, box.y - 120);
      await page.mouse.up();
      const afterDrag = await page.evaluate(() => {
        const thread = document.querySelector("#commentThread").getBoundingClientRect();
        const composer = document.querySelector("#commentComposer").getBoundingClientRect();
        return { bodyHeight: thread.height + composer.height, composerHeight: composer.height, top: composer.top };
      });
      expect(afterDrag.composerHeight).toBeGreaterThan(beforeDrag.composerHeight);
      expect(afterDrag.composerHeight).toBeLessThanOrEqual(afterDrag.bodyHeight * 0.5 + 1);
      expect(afterDrag.top).toBeLessThan(beforeDrag.top);
      await handle.focus();
      const composer = page.locator("#commentComposer");
      const keyboardStart = await composer.evaluate(el => el.getBoundingClientRect().height);
      await handle.press("ArrowDown");
      await expect.poll(() => composer.evaluate(el => el.getBoundingClientRect().height)).toBeLessThan(keyboardStart);
      const keyboardSmaller = await composer.evaluate(el => el.getBoundingClientRect().height);
      await handle.press("ArrowUp");
      await expect.poll(() => composer.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThan(keyboardSmaller);
      await handle.press("End");
      await expect.poll(() => composer.evaluate(el => el.getBoundingClientRect().height)).toBeLessThanOrEqual(afterDrag.bodyHeight * 0.5 + 1);
      const maximumHeight = await composer.evaluate(el => el.getBoundingClientRect().height);
      await handle.press("Home");
      await handle.press("ArrowUp");
      await expect.poll(() => composer.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThan(0);
      await page.locator("#commentText").fill("Draft with a caret");
      await page.locator("#commentText").evaluate(el => el.setSelectionRange(8, 8));
      const floatingBox = await page.locator("#commentDialog").evaluate(el => {
        const { x, y, width, height } = el.getBoundingClientRect();
        return { x, y, width, height };
      });
      const wasPlaying = await page.evaluate(() => !video.paused);
      const maximize = page.locator("#commentMaximize");
      await expect(maximize).toHaveAccessibleName("Maximize comments");
      await expect(maximize).toHaveAttribute("aria-pressed", "false");
      await maximize.click();
      await expect(page.locator("#commentDialog")).toHaveClass(/maximized/);
      await expect(maximize).toHaveAccessibleName("Restore comments");
      await expect(maximize).toHaveAttribute("aria-pressed", "true");
      const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      const expandedGeometry = async () => page.evaluate(() => {
        const rect = element => {
          const { left, right, top, bottom, width, height } = document.querySelector(element).getBoundingClientRect();
          return { left, right, top, bottom, width, height };
        };
        const dialog = rect("#commentDialog");
        const book = rect("#book");
        const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        return {
          dialog, book,
          overlapsMarks: document.querySelector("#marksPanel").classList.contains("open")
            && overlaps(dialog, rect("#marksPanel")),
          overlapsPlayer: overlaps(dialog, rect("#island")),
          overlapsPlaybackPills: document.querySelector("#playbackPills")
            && overlaps(dialog, rect("#playbackPills")),
        };
      });
      const expandedBox = await expandedGeometry();
      expect(expandedBox.dialog.width).toBeLessThanOrEqual(expandedBox.book.width + 1);
      expect(expandedBox.dialog.left).toBeGreaterThanOrEqual(0);
      expect(expandedBox.dialog.right).toBeLessThanOrEqual(viewport.width + 1);
      expect(expandedBox.dialog.height).toBeLessThanOrEqual(viewport.height + 1);
      expect(expandedBox.overlapsPlayer).toBe(false);
      expect(expandedBox.overlapsPlaybackPills).toBe(false);
      await page.locator("#marksBtn").click();
      await expect(page.locator("#marksPanel")).toBeVisible();
      await expect.poll(async () => (await expandedGeometry()).overlapsMarks).toBe(false);
      await page.locator("#marksClose").click();
      await page.locator("#cogBtn").click();
      await page.locator('#mWidthSeg button[data-v="l"]').click();
      await expect.poll(async () => (await expandedGeometry()).dialog.width).toBeGreaterThan(expandedBox.dialog.width);
      await page.locator("#cogBtn").click();
      await page.setViewportSize({
        width: Math.max(360, Math.round(viewport.width * 0.82)),
        height: Math.max(420, Math.round(viewport.height * 0.9)),
      });
      const resizedViewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      await expect.poll(async () => {
        const { dialog } = await expandedGeometry();
        return dialog.left >= -1 && dialog.right <= resizedViewport.width + 1
          && dialog.height <= resizedViewport.height + 1;
      }).toBe(true);
      await page.setViewportSize(viewport);
      await expect(page.locator("#commentDialog")).toHaveClass(/maximized/);
      await maximize.click();
      await expect(page.locator("#commentDialog")).not.toHaveClass(/maximized/);
      await expect(maximize).toHaveAttribute("aria-pressed", "false");
      const restoredBox = await page.locator("#commentDialog").evaluate(el => {
        const { x, y, width, height } = el.getBoundingClientRect();
        return { x, y, width, height };
      });
      expect(restoredBox).toEqual(floatingBox);
      const draft = page.locator("#commentText");
      await expect(draft).toHaveValue("Draft with a caret");
      expect(await draft.evaluate(el => el.selectionStart)).toBe(8);
      expect(await thread.locator("article[data-comment-id]").count()).toBe(14);
      expect(await page.evaluate(() => !video.paused)).toBe(wasPlaying);
      await thread.evaluate(el => { el.scrollTop = 0; });
      const olderPosition = await thread.evaluate(el => el.scrollTop);
      reply();
      await expect(thread).toContainText("A new reply in the overflowing conversation");
      await expect.poll(() => thread.evaluate(el => el.scrollTop)).toBe(olderPosition);
      await thread.evaluate(el => { el.scrollTop = el.scrollHeight; });
      reply();
      await expect(thread.locator("article[data-comment-id]")).toHaveCount(14);
      await expect(thread).toContainText("A new reply in the overflowing conversation");
      await expect.poll(() => thread.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(2);
      expect(await page.evaluate(() => !video.paused)).toBe(wasPlaying);
    });
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
    context.cleanup();
  }
});

test("new replies stay in per-thread response pills until that conversation is opened", async ({ page }) => {
  const context = createProjectContext();
  const temporaryRoot = mkdtempSync(join(tmpdir(), "read-to-me-response-pills-"));
  try {
    await withServer(context.projectRoot, async base => {
      const first = await createComment(base, [4, 5], "First response thread");
      const second = await createComment(base, [8, 9], "Second response thread");
      await page.goto(base);
      await page.waitForSelector(".sentence");
      await page.locator("#marksBtn").click();
      await expect(page.locator("#marksList .comment-badge")).toHaveCount(2);
      await page.locator("#marksClose").click();
      await page.locator("#marksBtn").click();
      await page.locator("#marksList .comment-badge").first().click();
      await expect(page.locator("#commentDialog")).toBeVisible();
      await page.locator("#commentMaximize").click();
      await expect(page.locator("#commentDialog")).toHaveClass(/maximized/);
      await page.locator("#commentClose").click();
      await expect(page.locator("#commentDialog")).toBeHidden();
      await page.locator("#marksClose").click();

      const replyFile = join(temporaryRoot, "reply.md");
      const reply = (comment, text) => {
        writeFileSync(replyFile, text, "utf8");
        const result = spawnSync("python3", [
          join(REPO, "scripts", "rtt.py"), "reply", comment.id,
          "--file", replyFile, "--project", context.projectRoot,
        ], { encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
      };
      const pills = page.locator("#responsePills .response-pill");
      const pillFor = threadId => page.locator(`#responsePills .response-pill[data-thread-id="${threadId}"]`);
      reply(first, "First new reply");
      reply(first, "Another reply in the same conversation");
      reply(second, "Second new reply");
      await expect(pills).toHaveCount(2);
      await expect(pillFor(first.threadId)).toHaveAccessibleName(/New response/);
      await expect(pillFor(second.threadId)).toHaveAccessibleName(/New response/);
      await page.waitForTimeout(10_500);
      await expect(pills).toHaveCount(2);
      await page.reload();
      await page.waitForSelector(".sentence");
      await expect(pills).toHaveCount(2);
      if (await page.evaluate(() => video.paused)) await page.locator("#playBtn").click();
      await expect.poll(() => page.evaluate(() => !video.paused)).toBe(true);
      await pillFor(first.threadId).click();
      await expect(page.locator("#commentDialog")).toBeVisible();
      await expect(page.locator("#commentThread")).toContainText("First response thread");
      await expect(page.locator("#commentThread")).toContainText("First new reply");
      await expect(page.locator("#commentThread")).toContainText("Another reply in the same conversation");
      await expect(pills).toHaveCount(1);
      await expect(pillFor(second.threadId)).toHaveAccessibleName(/New response/);
      await expect(page.locator("#commentDialog")).toHaveClass(/maximized/);
      await expect.poll(() => page.evaluate(() => !video.paused)).toBe(true);

      reply(first, "Reply while its conversation is open");
      await expect(page.locator("#commentThread")).toContainText("Reply while its conversation is open");
      await expect(pillFor(first.threadId)).toHaveCount(0);
      await expect(pills).toHaveCount(1);

      await pillFor(second.threadId).click();
      await expect(page.locator("#commentThread")).toContainText("Second response thread");
      await expect(page.locator("#commentThread")).toContainText("Second new reply");
      await expect.poll(() => page.evaluate(() => !video.paused)).toBe(true);
      await expect(pills).toHaveCount(0);
    }, context.projectRoot);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
    context.cleanup();
  }
});
test("expanded comments keep a usable composer above a populated narrow-screen marks drawer", async ({ page }) => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async base => {
      const comment = await createComment(base, [1, 2], "Conversation beside the marks drawer");
      const { units } = await (await fetch(base + "/text.json")).json();
      expect(units.length).toBeGreaterThanOrEqual(8);
      for (const range of [[1, 2], ...Array.from({ length: 5 }, (_, index) => [index + 3, index + 3])]) {
        const response = await request(base, "/marks", { units: range });
        expect(response.ok).toBe(true);
      }
      await page.setViewportSize({ width: 420, height: 780 });
      await page.goto(base);
      await page.waitForSelector(".sentence");
      await page.locator("#marksBtn").click();
      await expect(page.locator("#marksPanel")).toBeVisible();
      await expect(page.locator("#marksList .mark-jump")).toHaveCount(6);
      const drawer = await page.locator("#marksPanel").evaluate(el => {
        const { top, height } = el.getBoundingClientRect();
        return { top, height };
      });
      expect(drawer.height).toBeGreaterThanOrEqual(300);
      await page.locator("#marksList .comment-badge").click();
      await expect(page.locator("#commentDialog")).toBeVisible();
      await page.locator("#commentMaximize").click();
      await expect(page.locator("#commentDialog")).toHaveClass(/maximized/);
      await expect.poll(() => page.evaluate(() => {
        const dialog = document.querySelector("#commentDialog").getBoundingClientRect();
        const drawer = document.querySelector("#marksPanel").getBoundingClientRect();
        return dialog.bottom <= drawer.top;
      })).toBe(true);
      const geometry = await page.evaluate(() => {
        const box = selector => {
          const { left, right, top, bottom, height } = document.querySelector(selector).getBoundingClientRect();
          return { left, right, top, bottom, height };
        };
        const dialog = box("#commentDialog");
        const composer = box("#commentComposer");
        const textarea = box("#commentText");
        const send = box("#commentSend");
        const drawer = box("#marksPanel");
        const island = box("#island");
        const pills = box("#playbackPills");
        const styles = getComputedStyle(document.querySelector("#commentText"));
        const lineHeight = Number.parseFloat(styles.lineHeight);
        const verticalPadding = Number.parseFloat(styles.paddingTop) + Number.parseFloat(styles.paddingBottom);
        const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        return {
          dialog, composer, textarea, send, drawer, island, pills,
          minTextareaHeight: lineHeight + verticalPadding,
          overlapsDrawer: overlaps(dialog, drawer),
          overlapsIsland: overlaps(dialog, island),
          overlapsPills: overlaps(dialog, pills),
        };
      });
      expect(geometry.dialog.bottom).toBeLessThanOrEqual(geometry.drawer.top);
      expect(geometry.overlapsDrawer).toBe(false);
      expect(geometry.overlapsIsland).toBe(false);
      expect(geometry.overlapsPills).toBe(false);
      expect(geometry.textarea.height).toBeGreaterThanOrEqual(geometry.minTextareaHeight);
      expect(geometry.send.left).toBeGreaterThanOrEqual(geometry.composer.left);
      expect(geometry.send.right).toBeLessThanOrEqual(geometry.composer.right);
      expect(geometry.send.top).toBeGreaterThanOrEqual(geometry.composer.top);
      expect(geometry.send.bottom).toBeLessThanOrEqual(geometry.composer.bottom);
      expect(geometry.send.left).toBeGreaterThanOrEqual(geometry.dialog.left);
      expect(geometry.send.right).toBeLessThanOrEqual(geometry.dialog.right);
      expect(geometry.send.top).toBeGreaterThanOrEqual(geometry.dialog.top);
      expect(geometry.send.bottom).toBeLessThanOrEqual(geometry.dialog.bottom);
      await expect(page.locator("#commentText")).toBeVisible();
      await expect(page.locator("#commentSend")).toBeVisible();
      await expect(page.locator("#commentThread")).toContainText(comment.text);
    }, context.projectRoot);
  } finally {
    context.cleanup();
  }
});
test("reply attribution shows CLI provider and model with timestamps without inventing legacy identity", async ({ page }) => {
  const context = createProjectContext();
  const temporaryRoot = mkdtempSync(join(tmpdir(), "read-to-me-reply-identity-"));
  try {
    await withServer(context.projectRoot, async base => {
      const comment = await createComment(base, [1, 2], "Reply attribution thread");
      const replyFile = join(temporaryRoot, "reply.md");
      const reply = (text, flags = []) => {
        writeFileSync(replyFile, text, "utf8");
        const result = spawnSync("python3", [
          join(REPO, "scripts", "rtt.py"), "reply", comment.id,
          "--file", replyFile, "--project", context.projectRoot, ...flags,
        ], { encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
      };
      reply("Known provider and model", ["--provider", "openai-codex", "--model", "gpt-6.1-sol"]);
      reply("Legacy reply without identity");
      const longModel = "local-model-with-a-long-name-that-must-truncate-without-moving-the-reply-timestamp";
      reply("Model-only reply", ["--model", longModel]);
      reply("Provider-only reply", ["--provider", "trusted-provider"]);

      const saved = (await (await fetch(base + "/project.json")).json()).comments
        .find(item => item.id === comment.id);
      expect(saved.replies).toEqual([
        expect.objectContaining({ text: "Known provider and model", provider: "openai-codex", model: "gpt-6.1-sol" }),
        expect.objectContaining({ text: "Legacy reply without identity" }),
        expect.objectContaining({ text: "Model-only reply", model: longModel }),
        expect.objectContaining({ text: "Provider-only reply", provider: "trusted-provider" }),
      ]);

      await page.setViewportSize({ width: 900, height: 800 });
      await page.goto(base);
      await page.waitForSelector(".sentence");
      await page.locator("#marksBtn").click();
      await page.locator("#marksList .comment-badge").click();
      const thread = page.locator("#commentThread");
      const replies = thread.locator(".comment-reply");
      await expect(replies).toHaveCount(4);
      const metadata = replies.locator(".comment-reply-meta");
      await expect(metadata.nth(0).locator("time")).toHaveAttribute("datetime", saved.replies[0].createdAt);
      await expect(metadata.nth(0).locator(".reply-attribution")).toHaveText("openai-codex / gpt-6.1-sol");
      await expect(metadata.nth(1).locator("time")).toBeVisible();
      await expect(metadata.nth(1).locator(".reply-attribution")).toHaveCount(0);
      await expect(metadata.nth(2).locator(".reply-attribution")).toHaveText(longModel);
      await expect(metadata.nth(2).locator(".reply-attribution")).toHaveAttribute("title", longModel);
      await expect(metadata.nth(3).locator(".reply-attribution")).toHaveText("trusted-provider");

      // idle visible reply action is exactly "play"; the accessible name
      // stays descriptive
      const playControls = replies.locator(".play-control");
      await expect(playControls.locator(".pc-label")).toHaveText(["play", "play", "play", "play"]);
      await expect(playControls.nth(0)).toHaveAttribute("aria-label", "Play this answer as audio");
      await expect(playControls.nth(0)).toHaveAttribute("aria-pressed", "false");

      const boxes = async (meta) => meta.evaluate((el) => {
        const r = (sel) => {
          const node = el.querySelector(sel);
          return node ? node.getBoundingClientRect() : null;
        };
        const metaBox = el.getBoundingClientRect();
        const pick = (b) => b && { left: b.left, right: b.right, top: b.top, bottom: b.bottom };
        return {
          meta: { left: metaBox.left, right: metaBox.right, top: metaBox.top },
          time: pick(r("time")),
          play: pick(r(".play-control")),
          attribution: pick(r(".reply-attribution")),
          star: pick(r(".msg-star")),
        };
      });

      // desktop right cluster: date left, then play -> model -> star, with the
      // cluster flush to the meta right edge (bounding boxes, not DOM order)
      {
        const b = await boxes(metadata.nth(0));
        expect(b.time.left).toBeLessThanOrEqual(b.meta.left + 1);
        expect(b.time.right).toBeLessThan(b.play.left);
        expect(Math.abs(b.play.top - b.star.top)).toBeLessThanOrEqual(8);
        expect(Math.abs(b.attribution.top - b.star.top)).toBeLessThanOrEqual(8);
        expect(b.play.left).toBeLessThan(b.attribution.left);
        expect(b.attribution.right).toBeLessThanOrEqual(b.star.left);
        expect(b.star.right).toBeGreaterThanOrEqual(b.meta.right - 2);
        expect(b.star.right).toBeLessThanOrEqual(b.meta.right + 2);
      }
      // long identity stays bounded inside the cluster (ellipsis, no push-out)
      {
        const b = await boxes(metadata.nth(2));
        expect(b.play.left).toBeLessThan(b.attribution.left);
        expect(b.attribution.right).toBeLessThanOrEqual(b.star.left);
        expect(b.star.right).toBeLessThanOrEqual(b.meta.right + 2);
      }

      // mobile: date + star on row 1; play + model on row 2 below the date,
      // play first
      await page.setViewportSize({ width: 390, height: 780 });
      {
        const b = await boxes(metadata.nth(0));
        expect(Math.abs(b.time.top - b.star.top)).toBeLessThanOrEqual(8);
        expect(b.star.right).toBeGreaterThanOrEqual(b.meta.right - 2);
        expect(b.play.top).toBeGreaterThanOrEqual(b.time.bottom - 1);
        expect(Math.abs(b.play.top - b.attribution.top)).toBeLessThanOrEqual(8);
        expect(b.play.left).toBeLessThan(b.attribution.left);
        // narrow viewport: attribution sits on its own row BELOW the date
        // (user contract); no pixel pin on horizontal position
        expect(b.attribution.top).toBeGreaterThanOrEqual(b.time.bottom - 1);
      }
      const clipped = await metadata.nth(2).locator(".reply-attribution").evaluate(element => element.scrollWidth > element.clientWidth);
      expect(clipped).toBe(true);
      const pageWidth = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth }));
      expect(pageWidth.scrollWidth).toBeLessThanOrEqual(pageWidth.width);
    }, context.projectRoot);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
    context.cleanup();
  }
});

test("hover comment bubble without selection opens a single-sentence composer and reopens its thread", async ({ page }) => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async base => {
      await page.goto(base);
      await page.waitForSelector(".sentence");
      await page.locator("#playBtn").click();
      await expect.poll(() => page.evaluate(() => !video.paused)).toBe(true);

      const sentences = page.locator(".sentence");
      const sentence = sentences.nth(4);
      await sentence.scrollIntoViewIfNeeded();
      await sentence.hover();
      const commentBubble = page.getByRole("button", { name: "Comment on passage" });
      await expect(commentBubble).toBeVisible();
      await expect(page.locator("#bkBubble")).toBeVisible(); // same hover shows both

      // Moving the pointer off the sentence toward the bubble keeps it reachable.
      const path = await page.evaluate(() => {
        const target = document.querySelectorAll(".sentence")[4];
        const rect = target.getBoundingClientRect();
        const bubble = document.querySelector("#commentBubble").getBoundingClientRect();
        return {
          sentence: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
          gap: { x: bubble.left + bubble.width / 2, y: (bubble.bottom + rect.top) / 2 },
          bubble: { x: bubble.left + bubble.width / 2, y: bubble.top + bubble.height / 2 },
        };
      });
      await page.mouse.move(path.sentence.x, path.sentence.y);
      await page.mouse.move(path.gap.x, path.gap.y);
      await expect(commentBubble).toBeVisible();
      await page.mouse.move(path.bubble.x, path.bubble.y, { steps: 12 });
      await expect(commentBubble).toBeVisible();
      await page.mouse.click(path.bubble.x, path.bubble.y);

      // Composer opens empty for the hovered sentence only; nothing is created yet.
      await expect(page.locator("#commentDialog")).toBeVisible();
      await expect(page.locator("#commentText")).toHaveValue("");
      expect((await (await fetch(base + "/project.json")).json()).comments).toHaveLength(0);

      await page.locator("#commentText").fill("Hover note on one sentence");
      await page.locator("#commentText").press("Control+Enter");
      await expect.poll(async () =>
        (await (await fetch(base + "/project.json")).json()).comments.length).toBe(1);
      const saved = (await (await fetch(base + "/project.json")).json()).comments;
      expect(saved[0].units).toEqual([4, 4]);
      expect(saved[0].text).toBe("Hover note on one sentence");

      await page.locator("#commentClose").click();
      await expect(page.locator("#commentDialog")).toBeHidden();

      // Hovering the same sentence again reopens the existing thread, no duplicate.
      await sentence.hover();
      await expect(commentBubble).toBeVisible();
      await commentBubble.click();
      await expect(page.locator("#commentDialog")).toBeVisible();
      await expect(page.locator("#commentThread")).toContainText("Hover note on one sentence");
      await expect(page.locator("#commentText")).toHaveValue("");
      expect((await (await fetch(base + "/project.json")).json()).comments).toHaveLength(1);
    }, context.projectRoot);
  } finally {
    context.cleanup();
  }
});
