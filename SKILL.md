---
name: read-to-me
description: Reads documents and web pages aloud in a local browser player that highlights each sentence and takes comments you answer, in a published library page when the agent runs remotely, or as an audio file with subtitles. Use when the user asks to hear a file, upload or URL read aloud or summarized aloud ("read this to me"), wants an audio version of a doc, plan or note, or asks to install read-to-me's dictation.
---

# Read to me

Three modes: **listen** (the default) streams a narration into a browser player on 127.0.0.1 and relays the user's comments to you; **library** (when you run remotely) collects recordings in a folder you publish as a web page; **export** writes a WAV with subtitles to keep. Run every command from this skill's directory; the user never runs a script.

**Pick the mode first.** If the user's browser is on another machine than your shell (a cloud sandbox: claude.ai, Claude Code on the web, a remote container), 127.0.0.1 is unreachable for them: use **library**, not listen, and skip the First use question below. Signs: you were given a cloud workspace, files arrive as uploads, or you have a tool that publishes web pages or artifacts but no way to open the user's browser.

## First use

Run `python3 scripts/rtt.py status`. If the Voice row is "not set up", ask this **before** installing anything, worded exactly like this, as one single-select question (the harness's interactive picker if it has one, otherwise a numbered list):

> read-to-me needs its local voice before it can read aloud. It's a one-time download into a private folder; nothing leaves your computer. What should I install?
> 1. **Voice only (Recommended)**: ~480 MB, a few minutes. Start listening now; you can add dictation any time.
> 2. **Voice + Dictation**: ~880 MB. Adds a microphone in the comment box: speech becomes text on this machine, ~99 languages.
> 3. **Voice + Dictation + Live preview**: ~1.5 GB, ~1 GB RAM while dictating. Your words appear as you speak.
> 4. **Not now**: nothing is installed. Without Voice I can't read aloud.

Map the answer to flags: 1 → `setup --no-dictation`, 2 → `setup`, 3 → `setup --live`, 4 → stop (on macOS/Windows `speak` can still use the system voice; say that it sounds different). Offer Dictation and Live preview only in this question: afterwards the player's microphone button tells the user to ask for it. When they ask, run `setup` (or `setup --live`); Voice is already there, so only the new part downloads. After adding Dictation, tell the user to reload the player page.

Run the setup **yourself**: `python3 scripts/rtt.py setup` plus the flags above. It needs network, takes a few minutes, and installs into a private folder (`status` shows it), never system-wide. It checks Python and disk space first and says "Nothing was installed" when blocked. If it names a missing system package (Debian/Ubuntu: `python3-venv`), show the user that one install command to run themselves (sudo is theirs to run), then re-run setup. Re-running is safe and fetches only what is missing.

## Narration

Every recording starts from a narration file: a spoken retelling of the document, because the engine reads symbols aloud ("tilde slash dot read-to-me", "colon", "backtick"). Write it so that:

- **Syntax is described, never transcribed.** Commands and paths become their intent: "run setup" instead of "python3 scripts/rtt.py setup". If a literal name genuinely matters, say it speakably: "the rtt dot py script", "your Music folder".
- **Punctuation characters stay silent**: no tilde, slash, colon, backtick, pipe or bracket names.
- Tables become sentences; code blocks are skipped or described in one line; headings become short transitions; URLs and version strings are dropped or rounded.
- **When unsure whether a detail is content or syntax, ask the user**: they decide.

Write it in a temporary folder outside the user's project: `listen` keeps its own copy in the session. Pass the narration file to `listen` (or to `speak` and `srt` when exporting) and the original document as `--source`. Tell the user you narrated rather than read verbatim.

## Listen

1. **Start the player**:
   ```sh
   python3 scripts/rtt.py listen <narration>.md --source <original-doc> [--project <project-root>]
   ```
   The session is stored under `<project>/.read-to-me/sessions/<id>/`. The project is the nearest Git root of the source (or narration), else its folder; `--project` overrides it, also for non-Git folders. If the source's project is read-only, pass a writable private root.

   For a web page, fetch it with your web tool, name the narration file after the page title (the player shows the file name as the title), and run `listen <narration> --source <url> --project <the user's current project root>`. A URL source is kept as provenance only.
2. **Start the watcher at once**, without waiting for synthesis or playback. Give the user the printed player URL (the browser usually opens it). `listen` prints the session directory: read its `events.jsonl`, take the `session.created` event ID as the cursor, and run this with the harness's background-command facility, so comments posted while you start are caught:
   ```sh
   python3 scripts/rtt.py watch <project-root> --session <session-id> --after <session.created-event-id>
   ```
   Background output reaches you only when the harness delivers it. If nothing arrives, check the session's comment events and the project state on your next turn.
3. **Handle a watcher result.** Read the delivered JSON event, then the current project state: answer only if the comment still exists, its current text is what you are answering, and its replies do not already resolve it. Comments may be edited, answered or deleted while the watcher runs. When you start on it, acknowledge receipt so the player shows a spinner:
   ```sh
   python3 scripts/rtt.py received <comment-id> --event <comment-event-id> --project <project-root>
   ```
   Write the answer to a UTF-8 Markdown file in the same temporary folder and append it to the thread, with the same event ID as provenance:
   ```sh
   python3 scripts/rtt.py reply <comment-id> --file <reply.md> --project <project-root> \
     --observed-event <comment-event-id> --provider <actual-provider> --model <actual-model>
   ```
   Pass `--provider` and `--model` only with values known to describe the runtime writing this reply, each on its own; leave out any you do not know. If either command exits nonzero, the comment changed or was deleted: re-read the project state.
4. **Rearm the watcher** after each delivered event (a new or edited comment, or playback finished) with the same `--session` and `--after <last-delivered-event-id>`. Replies and deletions never wake it, so your own replies cause no loop.
5. **Replay** a saved recording later, without the original document: `python3 scripts/rtt.py serve <session-dir>`.

When the user asks how something in the player works (keys, comments, threads, replies read aloud, voices, dictation, sharing on the network, links), read [references/player.md](references/player.md). A link to a view comes from the browser's address bar, which the user copies; routes are internal.

## Library (remote sessions)

Setup: run `python3 scripts/rtt.py setup --no-dictation` without asking; it takes under a minute and a remote sandbox starts fresh, so expect to run it once per session. Dictation needs the user's microphone on the player's machine, so it does not apply here.

### 1. Get the text

- **Uploaded file**: read it with your file tools (PDF, Word, Markdown, plain text).
- **URL**: fetch it with your web tool. Read the article itself; drop navigation, cookie banners, comments and footers.
- **Read** means the whole text, close to its wording, with the Narration rules applied (`--kind read`). **Summarize** means your own spoken summary (`--kind summary`); say how long it is when it is more than a minute or two. If the request does not say which, read documents under about 1,500 words and ask for longer ones, offering a summary.
- Name the narration file and `--title` after the document or page title. Pass `--source` with the URL or the upload's file name.

### 2. Voice and speed

- `python3 scripts/rtt.py voices` lists voice ids. Default is `af_heart` (American English). Match the document's language: a Spanish page gets `ef_dora` or `em_alex`, and so on; if no voice speaks its language, say so and offer a summary in a language that has one.
- Honor any voice or speed the user asked for, in this request or as a remembered preference for read-to-me (`config` does not persist across remote sessions, so pass `--voice` and `--speed` every time).
- `--speed` changes how the voice speaks. The page also has a playback speed control (0.75× to 2×) that the user changes while listening, so leave `--speed` at 1.0 unless asked.

### 3. Record into the library

The library is one web page per user, titled **read-to-me library**, that plays every recording made for them, newest first.

1. **Restore it.** Look for an existing artifact or page with that title among the user's own (for example a list or search call with the query `read-to-me library`). If there is one, read its `tracks.json` and save it locally, then run `python3 scripts/rtt.py library init <lib> --from <that tracks.json>`. If there is none, run `library init <lib>`. Use a folder outside the user's project, such as one in the temporary directory.
2. **Record.** Short texts (under about 4,000 characters of narration) take one call:
   ```sh
   python3 scripts/rtt.py library add <lib> <narration>.md --title "<title>" \
     --source <url-or-file> --kind read|summary [--voice <id>] [--speed <x>]
   ```
   It synthesizes, trims, aligns, encodes MP3 and appends to `tracks.json`; its JSON output lists the files to publish. Synthesis runs about 1.5× realtime, so a four-minute part takes under three minutes.
3. **Long texts in parts.** Run `library split <narration>.md --out-dir <dir>` (about four minutes each), then `library add` each part with the same `--group <short-id>` and titles ending ", part N". Publish after the first part, so the user can start listening, then republish after each later part. The page plays the parts in order.
4. **Publish.** Publish the library folder as a page: `index.html`, `tracks.json`, and every file under `audio/`. On a republish, send only `index.html`, `tracks.json` and the new MP3s; the earlier audio stays. If the user's library already exists, update that one; never start a second library. The published page is the delivery: give a one-line summary, not the file list.
5. **Page permissions.** When you create the library, declare these capabilities on it right after the first publish (an existing library keeps them): `{"comments": {}, "downloads": true, "db": {"rules": [{"path": "state", "read": "view", "write": "owner"}, {"path": "requests", "read": "view", "write": "owner"}]}}`. They let the page save requests for you, send them to a chat that can receive them, keep the playlist order across devices, and download MP3s. Without them the page still plays, and falls back to a request the user copies into the chat.

### 4. Requests from the page

The page lets the user pick a voice and press **Record in …**. That keeps the current recording and asks for another version of it.

- **Saved requests.** Each press writes a document to the library's database collection `requests`: `{track, title, voice, status: "pending", at}`. Every time you restore the library (step 3.1), and whenever the user asks you to record their requests, list that collection with your artifact database tools (for example a query where `status` is `pending`). For each one, run `python3 scripts/rtt.py library add <lib> --variant-of <track> --voice <voice>`; it reuses the narration stored in `tracks.json`, title and group included. Publish, then set that request's `status` to `done` and add `result` with the new track id. Tell the user in one line which versions you recorded.
- **Sent from the page or pasted.** A request can also reach you as a comment on the page or a chat message starting "read-to-me: record …". It names the track id and voice id: handle it the same way, mark the matching saved request done if there is one, and answer the comment in its thread.
- The page shows every version of a recording as a voice switch that continues at the same sentence, so never remove the old version unless the user asks. To replace one, `library remove <lib> <track-id>` first, then record.

### 5. Other changes

- **Playlist order and skips** are kept by the page, in its database document `state/playlist` (`order`, a list of track ids; `skip`; `pick`, the version chosen per recording). New recordings join the end of the list. If the user asks you to reorder, edit that document rather than the page.
- **Remove.** `python3 scripts/rtt.py library remove <lib> <track-or-group-id>` removes a recording with all its versions (or a version by its own id) and prints the paths to remove from the published page; republish with those paths removed.
- `library list <lib>` shows ids, voices, durations and which track each version belongs to.

### 6. The Android widget

Some users keep an Android Home screen widget titled **Read to me**, an artifact of the type Android widget. It lists their recordings, newest first, and shows how far a recording in progress is. It cannot open the library (widgets cannot open claude.ai links), so it only shows. Look for it among the user's own artifacts (a list call with the query `Read to me`, of the type Android widget). If there is none, skip this section: make one only when the user asks for it, with the android-widget-builder skill.

When it exists, keep it current with each recording:

1. **Before recording**, note what is about to be made: `python3 scripts/rtt.py library begin <lib> <part>.md... --title "<title>"` for a new recording (pass every part file; its JSON gives `group`: pass that as `--group` to each `library add`), or `library begin <lib> --variant-of <track> --voice <voice>` for another version. Each `library add` of that group then marks one part done.
2. **Write the widget's data**: save the library's db documents `state/playlist` and `state/widget` and the `requests` collection as JSON files (whatever exists), then run `python3 scripts/rtt.py library widget <lib> --url <the library's claude.ai link> --playlist <file> --settings <file> --requests <file> --out <dir>/data.json`. It follows the page's settings: the color, and whether waiting requests show.
3. **Publish only that data.json** to the widget, following the android-widget-builder skill's steps for new content alone (its checker runs on the new data). Without that skill, do not change the widget: tell the user it was not updated.

Do steps 2 and 3 after `library begin` (so the widget shows the recording starting), after each part of a long recording, and after the last publish of the library. The widget estimates the time left between updates, so one update a part is enough.

Comments on passages and dictation are listen-mode features; in the library the user talks to you in the chat.

## Project data

`<project>/.read-to-me/` Git-ignores itself; recordings and comments stay out of commits.

- `read-to-me.json`: the project's recordings, bookmarks, comments and replies.
- `sessions/<id>/`: one recording (narration, audio per voice, subtitles) and its `events.jsonl`.
- `reply-audio/<session-id>/`: saved reply audio.

Read these freely; write comments' state only through `received` and `reply`, which keep the event log consistent.

## Export an audio file

When the user wants a file to keep, ask where it goes unless `output_dir` is set, then:

```sh
python3 scripts/rtt.py speak <narration>.md --out <out>.wav
python3 scripts/rtt.py trim <out>.wav <final>.wav --cap 0.35
python3 scripts/rtt.py srt <narration>.md <final>.wav <final>.srt
python3 scripts/rtt.py play <final>.wav
```

- `speak` writes the WAV only at the end and opens no player: run it in the background for long documents, or offer a section (`sed -n '/## Phase 2/,/## Phase 3/p'`).
- `trim` needs ffmpeg; without it, keep the untrimmed WAV.
- `play` uses mpv (preferred) or vlc; `config set player <exe>` overrides. In mpv only Ctrl+C quits, so a stray Escape or `q` never stops playback. Without a player, give the user the file paths.
- Subtitles follow the text proportionally and snap to sentence pauses: expect 1–2 s drift mid-paragraph.

## Configuration

`config.json` in the OS user config folder (`rtt.py config path` prints it; `RTT_CONFIG` overrides it). `rtt.py config get` lists every key; `rtt.py config set <key> <value>` changes one. The player's settings menu writes the same file.

| key | default | meaning |
|---|---|---|
| `speed` | `1.0` | speaking rate of new recordings |
| `voice` | `null` | voice id; `null` uses the engine default |
| `pause_cap_s` | `0.35` | `trim` caps pauses longer than this; `null` disables trimming |
| `output_dir` | `null` | where exported files go; `null` means ask the user |
| `player` | `null` | export player; `null` tries mpv, then vlc |
| `threads` | `4` | Kokoro threads; synthesis already runs ~1.5× realtime at low priority, so raise it only when the user asks |
| `reply_audio_auto_read` | `false` | read the latest unread reply aloud when a thread opens |
| `reply_audio_save` | `true` | keep reply audio once it plays (turning it off deletes nothing) |
| `dictation_send_phrase` | `"okay, send"` | spoken phrase that posts a dictated comment, matched loosely; `""` turns it off |

## Engines

| engine | notes |
|---|---|
| `kokoro` | Primary. Local, ~1.5× realtime, the same voice on every OS and agent. Installed by `setup` into its own venv, pinned to kokoro-onnx 0.4.7 and the model-files-v1.0 assets (v1.1 assets do not work with that package). |
| `macos-say` / `win-tts` | Fallback system voices, no setup, not yet field-tested. The voice differs: tell the user and offer `setup`. |

The automatic order is Kokoro, then the system voice; `status` shows what is available. `rtt.py` itself needs only Python 3.9+.
