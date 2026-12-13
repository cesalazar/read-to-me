// Thread UI behavior: durable stars, navigation rail bounds/guards, genuine
// revision history, empty-thread state, and reply-audio lifecycle gating.
// Visual/markup details are proven in the browser by the maintainer; these
// tests pin consumer-visible state transitions and error/bounds behavior.
import { test, expect } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { ensureFixture, startServer, freePort, createProjectContext, REPO } from "./helpers.mjs";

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

async function createComment(base, units, text) {
  const response = await request(base, "/comments", { units, text });
  expect(response.ok).toBe(true);
  return (await response.json()).comment;
}

async function addReply(projectRoot, commentId, text, dir, extraArgs = []) {
  const replyFile = join(dir, `reply-${commentId}-${Math.random().toString(36).slice(2)}.md`);
  writeFileSync(replyFile, text, "utf8");
  const result = spawnSync("python3", [join(REPO, "scripts", "rtt.py"), "reply", commentId, "--file", replyFile, "--project", projectRoot, ...extraArgs], { encoding: "utf8" });
  expect(result.status).toBe(0);
}

function runRtt(projectRoot, args) {
  return spawnSync("python3", [join(REPO, "scripts", "rtt.py"), ...args, "--project", projectRoot], { encoding: "utf8" });
}

function acknowledgeReceipt(projectRoot, commentId, eventId) {
  const result = runRtt(projectRoot, ["received", commentId, "--event", eventId]);
  expect(result.status).toBe(0);
}

async function commentEvent(base, commentId, type) {
  const events = await (await fetch(base + "/events")).json();
  const matches = events.filter((event) => event.type === type && event.commentId === commentId);
  return matches[matches.length - 1];
}

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "rtt-thread-ui-"));
}

async function openThread(page, base, comment) {
  await page.goto(base);
  await page.waitForSelector(".sentence");
  await page.locator("#marksBtn").click();
  await page.locator(`#marksList .comment-badge[data-thread-id="${comment.threadId}"]`).click();
  await expect(page.locator("#commentDialog")).toBeVisible();
  await expect(page.locator("#commentThread")).toContainText(comment.text);
  await page.locator("#marksClose").click();
}

/* Capture native Audio elements (construction only — playback and synthesis
   stay real) so tests can assert actual reply-audio playback state. */
async function instrumentAudio(page) {
  await page.addInitScript(() => {
    window.__capturedAudio = [];
    const NativeAudio = window.Audio;
    const Captured = function (...args) {
      const el = new NativeAudio(...args);
      // Real-playback evidence that survives the player releasing the media
      // URL (the app clears src on end/blocked): track the clock per source
      // so a short real clip that already finished still proves it played.
      const track = () => {
        if (el.src && el.src !== el.__trackedSrc) {
          el.__trackedSrc = el.src;
          el.__maxTime = 0;
          el.__playedSrc = el.src;
        }
        el.__maxTime = Math.max(el.__maxTime || 0, el.currentTime);
        if (el.src) el.__playedSrc = el.src;
      };
      el.addEventListener("playing", track);
      el.addEventListener("timeupdate", track);
      el.addEventListener("ended", () => {
        // natural end: currentTime is the real clock position; never
        // manufacture playback proof from duration alone
        el.__maxTime = Math.max(el.__maxTime || 0, el.currentTime || 0);
      });
      window.__capturedAudio.push(el);
      return el;
    };
    Captured.prototype = NativeAudio.prototype;
    window.Audio = Captured;
  });
}

function replyAudioState(page) {
  return page.evaluate(() => {
    const list = (window.__capturedAudio || []).filter((a) => ((a.src || a.__playedSrc || "")).includes("/reply-audio/"));
    const el = list[list.length - 1];
    if (!el) return { kind: "none" };
    return {
      kind: "captured", paused: el.paused, ended: el.ended, time: el.currentTime,
      src: el.__playedSrc || el.src, trackedSrc: el.__trackedSrc || "", maxTime: el.__maxTime || 0,
    };
  });
}

/* Wait for the reply-audio job to reach a terminal captured state: real
   playback underway ("playing"), a real clip already finished ("played" —
   clock evidence preserved above), or the explicit-Play fallback ("blocked")
   when the browser rejects gesture-expired autoplay. Cold TTS generation
   gets a real budget; "Preparing…"/error states keep waiting, never pass. */
function waitForPlaybackOutcome(page, timeout, buttonSelector) {
  return page.waitForFunction((sel) => {
    const list = (window.__capturedAudio || []).filter((a) => ((a.src || a.__playedSrc || "")).includes("/reply-audio/"));
    const el = list[list.length - 1];
    if (el && !el.paused && !el.ended && el.currentTime > 0) return "playing";
    if (el && (el.__maxTime || 0) > 0 && (!el.src || el.src === el.__trackedSrc)) return "played";
    const btn = sel ? document.querySelector(sel) : null;
    if (btn && !btn.disabled && btn.querySelector(".pc-label")?.textContent === "play") return "blocked";
    return false;
  }, buttonSelector, { timeout, polling: 250 }).then((handle) => handle.jsonValue());
}

test("message stars toggle through the UI and persist via the server", async ({ page }) => {
  const context = createProjectContext();
  const tempRoot = makeTempDir();
  try {
    await withServer(context.projectRoot, async base => {
      const comment = await createComment(base, [1, 1], "Star persistence question");
      await addReply(context.projectRoot, comment.id, "Star persistence answer", tempRoot);
      await openThread(page, base, comment);

      // the question star lives in the article's own header; reply stars are
      // nested inside .comment-reply, so scope to the direct meta row
      const questionStar = page.locator(`#commentThread > article[data-comment-id="${comment.id}"] > .comment-meta .msg-star`);
      const replyStar = page.locator("#commentThread .comment-reply .msg-star").first();
      await expect(questionStar).toHaveAttribute("aria-pressed", "false");
      await replyStar.click();
      await expect(replyStar).toHaveAttribute("aria-pressed", "true");
      await questionStar.click();
      await expect(questionStar).toHaveAttribute("aria-pressed", "true");

      // server snapshot is authoritative and durable
      const saved = (await (await fetch(base + "/project.json")).json()).comments;
      expect(saved).toContainEqual(expect.objectContaining({ id: comment.id, starred: true }));
      expect(saved[0].replies[0].starred).toBe(true);

      // reload restores from server state, not in-memory flags
      await page.reload();
      await page.waitForSelector(".sentence");
      await expect(questionStar).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator("#commentThread .comment-reply .msg-star").first()).toHaveAttribute("aria-pressed", "true");

      // unstar persists too
      await questionStar.click();
      await expect(questionStar).toHaveAttribute("aria-pressed", "false");
      const after = (await (await fetch(base + "/project.json")).json()).comments;
      expect(after[0].starred).toBeUndefined();
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
    context.cleanup();
  }
});

test("rail visibility toggle is captured in the view URL and restored", async ({ page }) => {
  const context = createProjectContext();
  const tempRoot = makeTempDir();
  try {
    await withServer(context.projectRoot, async base => {
      const long = (s) => s + " " + "padding words to make this message tall enough to scroll ".repeat(4);
      const comment = await createComment(base, [1, 1], long("Rail visibility thread question"));
      await addReply(context.projectRoot, comment.id, long("Rail visibility thread answer"), tempRoot);
      await openThread(page, base, comment);
      await expect(page.locator("#dotRail button.stop")).toHaveCount(2);
      await expect(page.locator("#dotRail")).toBeVisible();
      const stars = page.locator("#commentThread .comment-meta .msg-star");
      await stars.nth(0).click();
      await stars.nth(1).click();
      await page.locator("#railToggle").click();
      await expect(page.locator("#dotRail")).toBeHidden();
      await expect(page.locator("#railToggle")).toHaveAttribute("aria-pressed", "false");
      await expect.poll(() => new URL(page.url()).searchParams.get("rail")).toBe("0");
      // rail stays functional while hidden: } moves to the next starred message
      const scrollTops = () => page.locator("#commentThread").evaluate(el => el.scrollTop);
      const initial = await scrollTops();
      await page.keyboard.press("}");
      await expect.poll(scrollTops).not.toBe(initial);
      // copied URL restores the hidden rail
      const hidden = page.url();
      await page.reload();
      await page.waitForSelector(".sentence");
      await expect(page.locator("#dotRail")).toBeHidden();
      expect(new URL(page.url()).searchParams.get("rail")).toBe("0");
      await page.goto(hidden);
      await page.waitForSelector(".sentence");
      await expect(page.locator("#dotRail")).toBeHidden();
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
    context.cleanup();
  }
});

test("star and recency keyboard navigation stop at bounds and yield while typing", async ({ page }) => {
  const context = createProjectContext();
  const tempRoot = makeTempDir();
  try {
    await withServer(context.projectRoot, async base => {
      const long = (s) => s + " " + "padding words to make this message tall enough to scroll ".repeat(4);
      // comments on the same anchor share one thread
      const first = await createComment(base, [1, 1], long("First question for keyboard bounds"));
      const second = await createComment(base, [1, 1], long("Second question for keyboard bounds"));
      await addReply(context.projectRoot, first.id, "Keyboard bounds answer", tempRoot);
      await openThread(page, base, second);

      const messages = page.locator("#commentThread article.comment-message, #commentThread .comment-reply");
      await expect(messages).toHaveCount(3);
      const scrollTops = () => page.locator("#commentThread").evaluate(el => el.scrollTop);

      // typing in the composer never steals { } [ ]
      await page.locator("#commentText").fill("");
      await page.keyboard.press("]");
      await page.keyboard.press("{");
      await expect(page.locator("#commentText")).toHaveValue("]{");
      const scrollBefore = await scrollTops();
      await page.keyboard.press("}");
      expect(await scrollTops()).toBe(scrollBefore);
      await page.locator("#commentText").fill("");

      // star both questions; navigation starts at the first message
      const stars = page.locator("#commentThread article.comment-message > .comment-meta .msg-star");
      await stars.nth(0).click();
      await stars.nth(1).click();

      // Nav consumer invariant: after { } settles, the requested target
      // message header sits ~NAV_TOP_INSET (10px) below the thread top.
      // Raw scrollTop is intentionally NOT pinned here — clicking the Q2
      // star scrolled it into view, so the pre-nav position is incidental.
      // Message order in the thread: Q1, reply, Q2.
      const snap = () => page.evaluate(() => {
        const thread = document.querySelector("#commentThread");
        const t = thread.getBoundingClientRect();
        const rows = [...thread.querySelectorAll("article.comment-message, .comment-reply")];
        return {
          scrollTop: thread.scrollTop,
          tops: rows.map((el) => Math.round((el.getBoundingClientRect().top - t.top) * 100) / 100),
        };
      });
      const snappedTo = async (index) => {
        await expect.poll(async () => Math.abs((await snap()).tops[index] - 10)).toBeLessThanOrEqual(2);
      };

      // } moves through ALL starred messages in thread order, then stops
      const beforeNav = await snap();
      await page.keyboard.press("}"); // -> Q2
      await snappedTo(2);
      expect((await snap()).scrollTop).not.toBe(beforeNav.scrollTop);
      const atSecond = (await snap()).scrollTop;
      await page.keyboard.press("}"); // past the end: no-op
      expect((await snap()).scrollTop).toBe(atSecond);
      // { moves back to the older starred message
      await page.keyboard.press("{"); // -> Q1
      await snappedTo(0);
      const atFirst = (await snap()).scrollTop;
      await page.keyboard.press("{"); // before the first: no-op
      expect((await snap()).scrollTop).toBe(atFirst);

      // [ ] traverse the bounded recency trail (newest 3 distinct visits)
      // WITHOUT recording: ordinary { navigation recorded Q2 then Q1
      await page.keyboard.press("}"); // -> Q2 (recorded, trail [Q2])
      await page.keyboard.press("{"); // -> Q1 (recorded, trail [Q1, Q2])
      await page.keyboard.press("["); // older entry: -> Q2, no record
      await expect.poll(scrollTops).toBe(atSecond);
      await page.keyboard.press("["); // cursor exhausted: no-op
      expect(await scrollTops()).toBe(atSecond);
      await page.keyboard.press("]"); // newer entry: -> Q1, no record
      await expect.poll(scrollTops).toBe(atFirst);
      // recency traversal did not record or promote: } still goes to Q2
      await page.keyboard.press("}");
      expect(await scrollTops()).toBe(atSecond);
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
    context.cleanup();
  }
});

test("edited trigger opens a dated revision picker with one selected diff", async ({ page }) => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async base => {
      const comment = await createComment(base, [1, 1], "Original wording");
      expect((await request(base, `/comments/${comment.id}`, { text: "First edit wording" }, "PATCH")).ok).toBe(true);
      expect((await request(base, `/comments/${comment.id}`, { text: "Second edit wording" }, "PATCH")).ok).toBe(true);
      const edited = (await (await fetch(base + "/project.json")).json()).comments[0];
      await openThread(page, base, edited);

      const trigger = page.locator(`#commentThread article[data-comment-id="${comment.id}"] .edited-trigger`);
      await trigger.click();
      const menu = page.locator(`#commentThread article[data-comment-id="${comment.id}"] .rev-menu`);
      await expect(menu).toBeVisible();
      await expect(menu.locator(".rev-item")).toHaveCount(3);
      await expect(menu.locator(".rev-item").first()).toContainText("original");

      // phone viewport: the reopened picker must stay inside the thread
      // scrollport and the viewport (it clips horizontally otherwise)
      await page.setViewportSize({ width: 390, height: 844 });
      await page.keyboard.press("Escape");
      await expect(menu).toBeHidden();
      await trigger.click();
      await expect(menu).toBeVisible();
      const menuBox = await menu.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const t = document.querySelector("#commentThread").getBoundingClientRect();
        return { left: r.left, right: r.right, threadLeft: t.left, threadRight: t.right, viewportWidth: document.documentElement.clientWidth };
      });
      expect(menuBox.left).toBeGreaterThanOrEqual(menuBox.threadLeft - 1);
      expect(menuBox.right).toBeLessThanOrEqual(menuBox.threadRight + 1);
      expect(menuBox.right).toBeLessThanOrEqual(menuBox.viewportWidth);

      // selecting the LATEST edit diffs it against its predecessor
      // (menu order: original, edit 1, edit 2); removed+context rows must
      // reconstruct the before text, added+context the after text — this
      // catches genuine diff semantics without pinning DOM concatenation
      await menu.locator(".rev-item").last().click();
      await expect(page.locator("#commentThread .diff-view")).toHaveCount(1);
      const diffText = await page.locator("#commentThread .diff-view").evaluate((view) => {
        const pick = (cls) => [...view.querySelectorAll(`.diff-row${cls} .dr-text`)]
          .map((el) => el.textContent).join(" ").replace(/\s+/g, " ").trim();
        return { before: `${pick(".del")} ${pick(".ctx")}`, after: `${pick(".ins")} ${pick(".ctx")}` };
      });
      expect(diffText.before.replace(/\s+/g, " ").trim()).toBe("First edit wording");
      expect(diffText.after.replace(/\s+/g, " ").trim()).toBe("Second edit wording");
      await expect(page.locator("#commentThread .diff-view .diff-row.del")).toHaveCount(1);

      // selecting the original shows it verbatim (no diff rows)
      await trigger.click();
      await menu.locator(".rev-item").first().click();
      await expect(page.locator("#commentThread .diff-view")).toHaveCount(1);
      await expect(page.locator("#commentThread .diff-view")).toContainText("Original wording");
      await expect(page.locator("#commentThread .diff-view .diff-row")).toHaveCount(0);

      // Escape closes the revision view first; the dialog, draft and thread
      // stay put; the second Escape closes the dialog
      await page.locator("#commentText").fill("draft before escape");
      await page.keyboard.press("Escape");
      await expect(page.locator("#commentThread .diff-view")).toHaveCount(0);
      await expect(page.locator("#commentText")).toHaveValue("draft before escape");
      await page.keyboard.press("Escape");
      await expect(page.locator("#commentDialog")).toBeHidden();
      // reopening the thread shows the current wording with no diff view
      await page.locator("#marksBtn").click();
      await page.locator(`#marksList .comment-badge[data-thread-id="${comment.threadId}"]`).click();
      await expect(page.locator("#commentDialog")).toBeVisible();
      await expect(page.locator("#commentThread .diff-view")).toHaveCount(0);
      await expect(page.locator("#commentThread")).toContainText("Second edit wording");
    });
  } finally {
    context.cleanup();
  }
});

test("edited control appears while the thread dialog stays open", async ({ page }) => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async base => {
      const comment = await createComment(base, [1, 1], "Open dialog wording");
      await openThread(page, base, comment);
      const article = page.locator(`#commentThread article[data-comment-id="${comment.id}"]`);
      await expect(article.locator(".edited-trigger")).toHaveCount(0);

      // external edit learned by polling: the control appears while the
      // dialog remains open — no close/reopen needed
      expect((await request(base, `/comments/${comment.id}`, { text: "Polled edit wording" }, "PATCH")).ok).toBe(true);
      const trigger = article.locator(".edited-trigger");
      await expect(trigger).toBeVisible({ timeout: 10000 });
      await trigger.click();
      await expect(article.locator(".rev-menu")).toBeVisible();
      await expect(article.locator(".rev-menu .rev-item")).toHaveCount(2);

      // in-dialog PATCH save refreshes the cached history: a third revision
      // arrives while the dialog stays open and the diff still works
      await page.keyboard.press("Escape");
      await article.locator("[data-edit-comment-id]").click();
      await article.locator(".comment-edit").fill("In-dialog edit wording");
      await article.locator(".comment-edit-actions button[type='submit']").click();
      await expect(article).toContainText("In-dialog edit wording");
      await expect(trigger).toBeVisible({ timeout: 10000 });
      await trigger.click();
      await expect(article.locator(".rev-menu .rev-item")).toHaveCount(3);
      await article.locator(".rev-menu .rev-item").last().click();
      await expect(article.locator(".diff-view")).toHaveCount(1);
      // diff rows are separate blocks: reconstruct the "after" text from
      // added+context rows instead of contiguous textContent
      const afterText = await article.locator(".diff-view").evaluate((view) => {
        const pick = (cls) => [...view.querySelectorAll(`.diff-row${cls} .dr-text`)]
          .map((el) => el.textContent).join(" ").replace(/\s+/g, " ").trim();
        return `${pick(".ins")} ${pick(".ctx")}`.replace(/\s+/g, " ").trim();
      });
      expect(afterText).toBe("In-dialog edit wording");
    });
  } finally {
    context.cleanup();
  }
});

test("agent receipt spinner tracks the real received/reply lifecycle", async ({ page }) => {
  const context = createProjectContext();
  const tempRoot = makeTempDir();
  try {
    await withServer(context.projectRoot, async base => {
      const comment = await createComment(base, [1, 1], "Receipt lifecycle question");
      await openThread(page, base, comment);
      const article = page.locator(`#commentThread article[data-comment-id="${comment.id}"]`);
      const spinner = article.locator(".agent-receipt");

      // saving/creating alone never shows a processing spinner
      await expect(spinner).toHaveCount(0);

      // explicit receipt acknowledgement for the current created event
      const created = await commentEvent(base, comment.id, "comment.created");
      acknowledgeReceipt(context.projectRoot, comment.id, created.id);
      await expect(spinner).toBeVisible({ timeout: 10000 });
      await expect(spinner).toHaveAttribute("role", "status");

      // a reply answering the same observed event completes it: spinner goes
      await addReply(context.projectRoot, comment.id, "Receipted answer", tempRoot, ["--observed-event", created.id]);
      await expect(article).toContainText("Receipted answer");
      await expect(spinner).toHaveCount(0, { timeout: 10000 });

      // an edit moves the revision past the old receipt: no lingering spinner
      expect((await request(base, `/comments/${comment.id}`, { text: "Receipt lifecycle question v2" }, "PATCH")).ok).toBe(true);
      const updated = await commentEvent(base, comment.id, "comment.updated");
      await expect(article).toContainText("Receipt lifecycle question v2");
      await expect(spinner).toHaveCount(0);

      // receipt acknowledged for the NEW revision brings the spinner back
      acknowledgeReceipt(context.projectRoot, comment.id, updated.id);
      await expect(spinner).toBeVisible({ timeout: 10000 });

      // an unqualified manual reply must NOT clear a newer active receipt:
      // the reply appears but processing stays visible
      await addReply(context.projectRoot, comment.id, "Unqualified late answer", tempRoot);
      await expect(article).toContainText("Unqualified late answer");
      await expect(spinner).toBeVisible();

      // only a reply carrying the matching observed event completes it
      await addReply(context.projectRoot, comment.id, "Observed follow-up answer", tempRoot, ["--observed-event", updated.id]);
      await expect(article).toContainText("Observed follow-up answer");
      await expect(spinner).toHaveCount(0, { timeout: 10000 });
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
    context.cleanup();
  }
});

test("empty thread centers the empty state and keeps the composer usable", async ({ page }) => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async base => {
      await page.goto(base);
      await page.waitForSelector(".sentence");
      const sentence = page.locator(".sentence").nth(4);
      await sentence.scrollIntoViewIfNeeded();
      await sentence.hover();
      await page.getByRole("button", { name: "Comment on passage" }).click();
      await expect(page.locator("#commentDialog")).toBeVisible();
      await expect(page.getByText("No comments yet. Your comment will be saved to this passage.")).toBeVisible();
      // quote header present (same-session units) and centered empty state
      await expect(page.locator("#commentThread .passage-quote")).toBeVisible();
      const centered = await page.locator("#commentThread .empty-state").evaluate(el => {
        const thread = el.parentElement.getBoundingClientRect();
        const box = el.getBoundingClientRect();
        return box.top >= thread.top - 1 && box.top <= thread.top + thread.height * 0.75;
      });
      expect(centered).toBe(true);
      await page.locator("#commentText").fill("First comment in the thread");
      await page.locator("#commentText").press("Control+Enter");
      await expect.poll(async () =>
        (await (await fetch(base + "/project.json")).json()).comments.length).toBe(1);
      await expect(page.locator("#commentThread .empty-state")).toHaveCount(0);
    });
  } finally {
    context.cleanup();
  }
});

test("reply audio: manual play is one real job with real playback; auto-read is opt-in and never poll-driven", async ({ page }) => {
  const context = createProjectContext();
  const tempRoot = makeTempDir();
  try {
    await withServer(context.projectRoot, async base => {
      const comment = await createComment(base, [1, 1], "Reply audio gating question");
      await instrumentAudio(page);

      const sessionId = (await (await fetch(base + "/session")).text()).trim();
      const preparePath = "POST /session/" + encodeURIComponent(sessionId) + "/reply-audio";
      const prepares = [];
      page.on("request", (request) => {
        if (request.method() === "POST" && new URL(request.url()).pathname === preparePath.slice(5)) {
          prepares.push({ url: request.url(), body: JSON.parse(request.postData() || "{}") });
        }
      });
      const prepareCount = () => prepares.length;

      // --- default off: an unread reply arrives while the page is open ---
      await page.goto(base);
      await page.waitForSelector(".sentence");
      // Baseline readiness: the page has processed the existing project
      // state (marks badge rendered from project.json). A reply already
      // present at first load is correctly NOT marked new, so the initial
      // reply is delivered by CLI only after this point.
      await page.locator("#marksBtn").click();
      await expect(page.locator("#marksList .comment-badge")).toContainText("1");
      await page.locator("#marksClose").click();
      await addReply(context.projectRoot, comment.id, "Reply audio gating answer", tempRoot);
      const pill = page.locator(".response-pill");
      await expect(pill).toHaveCount(1); // real unread pill, no waiting on polls
      await expect(pill).toHaveAccessibleName(/1 New response/);
      // polling alone must never generate audio
      await page.waitForTimeout(5200);
      expect(prepareCount()).toBe(0);

      // opening the thread acknowledges but (default off) does not speak
      await pill.click();
      await expect(page.locator("#commentDialog")).toBeVisible();
      expect(prepareCount()).toBe(0);

      // --- manual Play creates exactly one real job with real playback ---
      const playControl = page.locator("#commentThread .comment-reply .play-control").first();
      await playControl.click();
      await expect.poll(prepareCount).toBe(1);
      expect(prepares[0].body).toMatchObject({ commentId: comment.id });
      expect(typeof prepares[0].body.replyId).toBe("string");
      // cold TTS generation gets a real budget: wait for actual playback, or
      // the explicit-Play fallback when the browser rejects gesture-expired
      // autoplay. A short real clip may already have finished ("played") —
      // the clock evidence survives the player releasing the media URL.
      const outcome = await waitForPlaybackOutcome(page, 90_000, "#commentThread .comment-reply .play-control");
      if (outcome === "blocked") {
        // the control is an explicit Play: a real user gesture starts playback
        await playControl.click();
        expect(await waitForPlaybackOutcome(page, 30_000)).not.toBe("blocked");
      }
      // real playback proof: the captured element's clock actually ran
      await expect.poll(() => replyAudioState(page).then((s) => s.kind === "captured" && (s.maxTime > 0 || (!s.paused && !s.ended)))).toBe(true);
      const played = await replyAudioState(page);
      expect(played.maxTime).toBeGreaterThan(0);
      expect(played.src).toContain("/reply-audio/");
      expect(played.src).toContain(".wav");
      // client retention proof under default save=true: the played ACK must
      // retain THIS observed artifact — its status URL is the observed WAV
      // URL minus the extension. A wrong-key ACK or a premature temp release
      // shows up here as a 404 or retained:false.
      const statusHref = played.src.replace(/\.wav$/, "");
      await expect.poll(async () => {
        const r = await fetch(statusHref);
        return r.ok && (await r.json()).retained === true;
      }, { timeout: 10_000 }).toBe(true);
      if (outcome === "playing") {
        // still audible: the clock must keep advancing (or the clip ends)
        const advanced = await page.evaluate(() => new Promise((resolve) => {
          const list = (window.__capturedAudio || []).filter((a) => ((a.src || a.__playedSrc || "")).includes("/reply-audio/"));
          const el = list[list.length - 1];
          const t0 = el.__maxTime || 0;
          const deadline = Date.now() + 3000;
          const tick = () => {
            if ((el.__maxTime || 0) > t0) return resolve("advanced");
            if (el.paused || el.ended) return resolve("ended");
            if (Date.now() > deadline) return resolve("stalled");
            setTimeout(tick, 100);
          };
          setTimeout(tick, 400);
        }));
        expect(advanced).not.toBe("stalled");
      }

      // closing the thread stops reply playback (a clip that already ended
      // naturally also leaves nothing playing)
      await page.locator("#commentClose").click();
      await expect(page.locator("#commentDialog")).toBeHidden();
      // genuine closed state, not just stopped media: the close is DOM-
      // synchronous but the canonical closed-thread URL lands on a short
      // capture debounce — reloading before it would restore the just-closed
      // thread from the stale URL
      await expect.poll(() => new URL(page.url()).searchParams.get("thread")).toBe("");
      await expect.poll(() => replyAudioState(page).then((s) => s.kind !== "captured" || s.paused || s.ended)).toBe(true);

      // --- opt-in: reload with pref true and the thread CLOSED ---
      expect((await request(base, "/settings", { reply_audio_auto_read: true })).ok).toBe(true);
      await page.reload();
      await page.waitForSelector(".sentence");
      // Baseline readiness after the second reload, same as the first phase:
      // wait until the existing one-comment thread is rendered from the
      // processed project state BEFORE new replies are appended, or they are
      // swallowed into the initial historical baseline instead of arriving
      // as live unread notifications.
      await page.locator("#marksBtn").click();
      await expect(page.locator("#marksList .comment-badge")).toContainText("1");
      await page.locator("#marksClose").click();
      await expect(page.locator("#commentDialog")).toBeHidden();
      const preparesBefore = prepareCount();
      // deliver TWO new replies while the page is open; the pill (not a
      // timeout) proves the poll observed them
      await addReply(context.projectRoot, comment.id, "Second reply audio gating answer", tempRoot);
      await addReply(context.projectRoot, comment.id, "Third reply audio gating answer", tempRoot);
      await expect(pill).toHaveAccessibleName(/2 New responses/);
      // arrival alone still never generates audio
      await page.waitForTimeout(5200);
      expect(prepareCount()).toBe(preparesBefore);

      // user opens the thread: exactly one prepare, choosing the LATEST unread
      await pill.click();
      await expect(page.locator("#commentDialog")).toBeVisible();
      await expect.poll(prepareCount).toBe(preparesBefore + 1);
      const latest = (await (await fetch(base + "/project.json")).json()).comments
        .find((c) => c.id === comment.id).replies.at(-1);
      expect(prepares.at(-1).body.replyId).toBe(String(latest.id ?? `${latest.createdAt}:${latest.text}`));
      // fresh evidence window: the previous clip's clock proof must not leak
      // into this job's playback assertions
      await page.evaluate(() => {
        const el = (window.__capturedAudio || [])[0];
        if (el) el.__maxTime = 0;
      });

      // auto playback starts (or falls back to explicit Play on gesture);
      // the blocked check is scoped to the LATEST reply's control — the
      // older replies' idle buttons also read "play"
      const targetControl = "#commentThread .comment-reply:last-of-type .play-control";
      const autoOutcome = await waitForPlaybackOutcome(page, 90_000, targetControl);
      if (autoOutcome === "blocked") {
        await page.locator("#commentThread .comment-reply .play-control").last().click();
        expect(await waitForPlaybackOutcome(page, 30_000, targetControl)).not.toBe("blocked");
      }
      await expect.poll(() => replyAudioState(page).then((s) => s.kind === "captured" && s.maxTime > 0)).toBe(true);
      const autoSrc = (await replyAudioState(page)).src;
      expect(autoSrc).toContain("/reply-audio/");
      expect(autoSrc).toContain(".wav");
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
    context.cleanup();
  }
});

test("dot navigation top-snaps the last message inside the thread", async ({ page }) => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async base => {
      // comments on the same anchor share one thread; the thread must overflow
      for (let i = 0; i < 6; i++) {
        await createComment(base, [3, 3], `Snap target message ${i} with ${"enough words ".repeat(10)}to overflow the dialog`);
      }
      const state = await (await fetch(base + "/project.json")).json();
      const threadId = state.comments[0].threadId;
      expect(state.comments).toHaveLength(6);
      await page.goto(base);
      await page.setViewportSize({ width: 900, height: 640 });
      await page.waitForSelector(".sentence");
      await page.locator("#marksBtn").click();
      await page.locator(`#marksList .comment-badge[data-thread-id="${threadId}"]`).click();
      await expect(page.locator("#commentDialog")).toBeVisible();
      await expect(page.locator("#dotRail button.stop")).toHaveCount(6);

      const threadTop = await page.locator("#commentThread").evaluate(el => el.getBoundingClientRect().top);
      await page.locator("#dotRail button.stop").last().click();
      const geometry = await page.evaluate(() => {
        const thread = document.querySelector("#commentThread").getBoundingClientRect();
        const last = document.querySelector("#commentThread article.comment-message:last-of-type").getBoundingClientRect();
        return { threadTop: thread.top, messageTop: last.top };
      });
      expect(geometry.threadTop).toBeCloseTo(threadTop, 0);
      expect(geometry.messageTop - geometry.threadTop).toBeGreaterThanOrEqual(8);
      expect(geometry.messageTop - geometry.threadTop).toBeLessThanOrEqual(14);
    });
  } finally {
    context.cleanup();
  }
});

test("question rail hint is scoped to the question and stops before its replies", async ({ page }) => {
  const context = createProjectContext();
  const tempRoot = makeTempDir();
  try {
    await withServer(context.projectRoot, async base => {
      const comment = await createComment(base, [1, 1],
        "Question for hint scope with enough words to be a real question body");
      await addReply(context.projectRoot, comment.id, "First reply for hint scope", tempRoot);
      await addReply(context.projectRoot, comment.id, "Second reply for hint scope", tempRoot);
      await openThread(page, base, comment);
      const dots = page.locator("#dotRail button.stop");
      await expect(dots).toHaveCount(3);

      /* Read the DRAWN ::after hint box from computed style while the
         nav-flash is live. This is the effective geometry a user sees, not
         an equality check against the temporary --nav-flash-h variable the
         source happens to use. */
      const hintGeometry = () => page.evaluate(() => {
        const thread = document.querySelector("#commentThread");
        const read = (el, box) => {
          const cs = getComputedStyle(el, "::after");
          const top = box.top + (parseFloat(cs.top) || 0);
          return {
            flashing: el.classList.contains("nav-flash"),
            top,
            bottom: top + (parseFloat(cs.height) || 0),
            boxTop: box.top,
            boxBottom: box.bottom,
          };
        };
        const question = thread.querySelector("article.comment-message");
        const questionBox = question.getBoundingClientRect();
        const body = question.querySelector(":scope > p").getBoundingClientRect();
        const firstReplyEl = question.querySelector(":scope > .comment-reply");
        const firstReplyBox = firstReplyEl.getBoundingClientRect();
        return {
          question: read(question, questionBox),
          questionBodyTop: body.top,
          questionBodyBottom: body.bottom,
          firstReplyTop: firstReplyBox.top,
          firstReply: read(firstReplyEl, firstReplyBox),
        };
      });

      // question target: the drawn hint covers the question body but ends
      // at/before the first nested reply — never outlining the whole article
      await dots.nth(0).click();
      await expect.poll(async () => (await hintGeometry()).question.flashing, { timeout: 5000 }).toBe(true);
      let g = await hintGeometry();
      expect(g.question.top).toBeLessThanOrEqual(g.questionBodyTop + 1);
      expect(g.question.bottom).toBeGreaterThanOrEqual(g.questionBodyBottom - 1);
      expect(g.question.bottom).toBeLessThanOrEqual(g.firstReplyTop + 1);
      // regression guard for the old inset:0 whole-article outline
      expect(g.question.bottom).toBeLessThan(g.question.boxBottom - 8);

      // reply target (leaf): the hint still spans the reply's full box
      await dots.nth(1).click();
      await expect.poll(async () => (await hintGeometry()).firstReply.flashing, { timeout: 5000 }).toBe(true);
      g = await hintGeometry();
      expect(g.firstReply.top).toBeLessThanOrEqual(g.firstReply.boxTop + 1);
      expect(g.firstReply.bottom).toBeGreaterThanOrEqual(g.firstReply.boxBottom - 2);
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
    context.cleanup();
  }
});

test("empty thread disables the rail without clobbering the stored preference", async ({ page }) => {
  const context = createProjectContext();
  try {
    await withServer(context.projectRoot, async base => {
      const sessionId = (await (await fetch(base + "/session")).text()).trim();
      // direct URL: rail=1 requested on a thread anchor with zero messages
      const threadAnchor = `${sessionId}:6:7`;
      await page.goto(`${base}?v=1&session=${encodeURIComponent(sessionId)}`
        + `&thread=${encodeURIComponent(threadAnchor)}&rail=1`);
      await page.waitForSelector(".sentence");
      await expect(page.locator("#commentDialog")).toBeVisible();
      await expect(page.getByText("No comments yet. Your comment will be saved to this passage.")).toBeVisible();
      // effective state: closed rail (no cap/border/width), disabled toggle,
      // inactive aria-pressed — even though rail=1 was requested
      await expect(page.locator("#dotRail")).toBeHidden();
      await expect(page.locator("#dotRail .rail-cap")).toHaveCount(0);
      expect(await page.locator("#dotRail").evaluate(el => el.getBoundingClientRect().width)).toBe(0);
      await expect(page.locator("#railToggle")).toBeDisabled();
      await expect(page.locator("#railToggle")).toHaveAttribute("aria-pressed", "false");

      // populate the thread (HTTP, same anchor): rail opens per preference
      await createComment(base, [6, 7], "First message in the empty-availability thread");
      await expect(page.locator("#commentThread .empty-state")).toHaveCount(0);
      await expect(page.locator("#dotRail")).toBeVisible();
      await expect(page.locator("#railToggle")).toBeEnabled();
      await expect(page.locator("#railToggle")).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator("#dotRail button.stop")).toHaveCount(1);

      // explicit user-off must survive the empty round trip
      await page.locator("#railToggle").click();
      await expect(page.locator("#dotRail")).toBeHidden();
      await expect(page.locator("#railToggle")).toHaveAttribute("aria-pressed", "false");
      page.once("dialog", (dialog) => dialog.accept());
      await page.getByRole("button", { name: "Delete comment" }).click();
      await expect(page.locator("#commentThread .empty-state")).toBeVisible();
      await expect(page.locator("#dotRail")).toBeHidden();
      await expect(page.locator("#railToggle")).toBeDisabled();
      await expect(page.locator("#railToggle")).toHaveAttribute("aria-pressed", "false");

      // a new message reopens per the STORED preference (still off)
      await createComment(base, [6, 7], "Second message in the empty-availability thread");
      await expect(page.locator("#commentThread .empty-state")).toHaveCount(0);
      await expect(page.locator("#dotRail")).toBeHidden();
      await expect(page.locator("#railToggle")).toBeEnabled();
      await expect(page.locator("#railToggle")).toHaveAttribute("aria-pressed", "false");
    });
  } finally {
    context.cleanup();
  }
});
