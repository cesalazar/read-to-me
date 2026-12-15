# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- The library page resumes each recording where you stopped on any device:
  positions are kept in the page's database as well as in the browser.
- Library links: `#g-<group>` opens the part of a recording where you
  stopped, in the voice you picked on the page.
- A Widget section on the library page sets the Android widget's color and
  whether it shows waiting requests.
- `rtt.py library begin` notes a recording about to be made, and
  `rtt.py library widget` writes the Android widget's data.json: recent
  recordings with the picked voice first, and the progress of recordings
  being made.

## [0.2.0] - 2026-12-14

### Added

- Library mode for agents that run remotely, where the user's browser cannot
  reach 127.0.0.1: recordings are saved as MP3 in a folder with a static
  player page (`rtt.py library init|add|split|remove|list`), which the agent
  publishes and updates as one page per user.
- The library page plays every recording newest first, highlights the
  current sentence, keeps headings and paragraphs, remembers each
  recording's position and the playback speed (0.75× to 2×), plays parts in
  order, and offers a request to re-record in another voice.
- Recordings can have several versions (`library add --variant-of`): the
  same narration in another voice or speed, switchable at the same sentence.
- The library page has a playlist you reorder by dragging or with the arrow
  keys, a skip toggle, a voice picker grouped by language with search, a
  button that asks Claude for another version, and MP3 downloads. Order and
  requests are kept in the page's database when it has one.
- The library page has an Autoscroll checkbox, remembered per browser, that
  stops the page from following the current sentence; "Play next" is now
  "Autoplay".
- The voice picker folds away and remembers whether you left it open, and
  each playlist row has a checkbox to play or skip it, replacing the Skip
  button.
- `rtt.py voices` lists voice ids.
- `tools/package-skill.sh` builds `read-to-me.zip` for upload-based
  installs, and a workflow attaches it to every published release.
- README: how to install and use read-to-me in claude.ai chats, starting
  from pasting the repository link into a chat.

### Changed

- On wide screens the library sidebar is pinned above the controls and
  scrolls on its own, without a gap above the controls at the end of the
  page.

## [0.1.0] - 2026-12-13

First public release.

### Added

- Ask your agent to read a document or a web page aloud: a player on
  127.0.0.1 highlights each sentence, with subtitles, speed control, follow
  mode and resume.
- The agent writes a spoken narration first, so commands, paths and tables
  are described instead of spelled out.
- Bookmarks and comment threads anchored to passages. Your agent answers in
  the thread, and replies can be read aloud.
- A local voice (Kokoro-82M, about 1.5× realtime on 4 CPU threads) in
  American and British English, Spanish, French, Hindi, Italian, Portuguese
  and Mandarin, switchable in the middle of a recording.
- Optional dictation in about 99 languages (Whisper small), with an optional
  live preview (Nemotron 3.5 streaming).
- First use asks one question; the agent installs the choice into a private
  folder and checks every model file against a pinned SHA-256.
  `rtt.py status` shows what is installed.
- Share the player on the local network (off at every start).
- Keep an audio file: WAV with trimmed pauses, SRT subtitles, and playback
  in mpv or vlc.
- Preferences in the OS config folder; recordings and comments per project
  in `.read-to-me/`, which Git ignores.
- Linux is supported; macOS and Windows are experimental.

## Pre-release history

Development before the first public release, newest first. None of it was
published, and the internal version numbers are dropped.

### Comments, voice switching, dictation and setup (2026-11-09 to 2026-12-13)

#### Added

- `rtt.py status` lists the installed parts (Voice, Dictation, Live preview),
  the file-export tools (ffmpeg, mpv/vlc) and the folders in use.
- Setup verifies every model download against a pinned SHA-256 and deletes a
  mismatching file. It checks Python and free disk space before creating
  anything, and a network failure names the URL instead of a traceback.
- `engine setup --no-dictation` skips speech-to-text, and the player hides
  the microphone until dictation is installed (`GET /dictation`).
- Live dictation preview: with `engine setup --live` (optional, ~680MB,
  NVIDIA Nemotron 3.5 streaming via sherpa-onnx), a faint line under the
  draft shows the words as you speak. Whisper's final text replaces it at each
  pause. Without the model nothing changes.
- Local speech-to-text: a microphone button in the comment dialog listens
  continuously and appends each phrase to the draft as you pause. Phrases are
  transcribed with multilingual Whisper small (int8, via sherpa-onnx), each
  with its own language detection; Whisper sound annotations such as
  "(bell dings)" are skipped and nothing is sent automatically. Served by
  `POST /transcribe` from a persistent worker that keeps the model loaded and
  stops when idle. `engine setup` now also installs sherpa-onnx and ~370MB of
  model files. The button is hidden where the browser withholds the
  microphone (non-localhost http). An optional "→EN" toggle translates
  dictation to English with Whisper's translate mode; it is off by default.
- Voice send: ending a dictated phrase with the configurable
  `dictation_send_phrase` (default "okay, send", editable in the settings
  menu, empty disables) submits the comment without the phrase and releases
  the microphone. Matching tolerates Whisper's spelling variants.

#### Changed

- Global preferences moved from `~/.read-to-me.json` to the OS user config
  folder (`$XDG_CONFIG_HOME/read-to-me/config.json` on Linux). The engine
  (venv + models) moved from the cache folder to the data folder
  (`$XDG_DATA_HOME/read-to-me`), so cache cleaners no longer wipe it.
  `RTT_DATA` replaces `RTT_CACHE`. Existing files are not migrated.
- `rtt.py setup` replaces `rtt.py engine setup`; `engine` is removed. The
  agent runs setup on first use; users never run a script.
- First use asks one fixed question (the same wording in every agent) before
  any download, recommending Voice only (~480MB) for the fastest start.
  Dictation is never offered again unprompted.
- The player shows the microphone before Dictation is installed; clicking it
  explains how to get Dictation and never requests the microphone.

#### Removed

- The `omp-say` engine. The automatic fallback is now Kokoro, then the OS
  voice on macOS/Windows.

#### Fixed

- `listen --source <url>` keeps the URL as provenance and takes the
  project and title from the narration file, instead of creating a folder
  named `https:`.
- A failed venv creation no longer leaves a half-made venv (python without
  pip) that broke every later setup run.
- `listen` and `serve` print the player URL and session folder at once when
  stdout is a file (an agent's background task), instead of only at exit.
- Voice-switch review round 3: the preserved-voice Clear buttons now act on
  the session on screen (they used the launch session's URL); the delete
  opt-in removes the outgoing voice after the player's swap lands, not when
  activate is accepted; the global voice is set when a voice actually
  becomes active (not on a requested, reverted or failed switch); a
  Reverted switch cannot activate late; a saved-voice pick or a reload
  after a mid-document switch lands on the right unit/chunk; a worker that
  finishes between polls or an already-ended old audio no longer strands
  the pill; a resumed worker keeps reusable chunks in the manifest; voice
  memory saves merge per language; the picker uses the catalog's language
  labels.

- Voice-switch review fixes: the swap now waits for the current chunk to
  end instead of skipping its tail; a backward seek below the new voice's
  start chunk no longer triggers the flip; pending progress counts the
  priority window (`done`/`total`) so the bar and the completion shortcut
  work for mid-document switches; seeks and totals use the anchored
  timeline, the anchor re-syncs to the true offset (down as well as up)
  once earlier chunks arrive, and unit numbering counts a gap inside the
  served manifest. Picking a saved voice abandons a running switch, and a
  refused activate is retried. Server: the active voice's own backfill
  worker survives Revert and newer switches (only the pending voice is
  stopped), activate copies the manifest before flipping, worker reuse is
  keyed by chunk number, text and speed, legacy migration prefers the root
  manifest voice and completes after an interruption.

- Generation-switch stability: the swap boundary is now chosen in index
  space — the chunk after the one the media element is actually playing,
  resolved from its loaded file name — instead of a time/offset search that
  mixed the anchored playhead with a windowed mid-backfill manifest and
  could jump several chunks ahead of the playhead (or never fire) on rapid
  re-switches. The flip is also gated: the old voice keeps playing until
  the new voice has ~15s (or 3 chunks, or full completion) ready past the
  boundary, so post-flip playback no longer starves after a sentence or
  two; the dead-end fallback at the old audio's end is unchanged.

- Voice-switch position sync: a mid-document generation switch no longer
  lands a whole priority window behind the playhead (around the position
  playback was resumed at). The boundary swap resolves the target chunk by
  the numeric index in its zero-padded file name (`chunk_0007.wav`; the old
  substring match never matched the real server) and anchors the clock at
  the pre-flip timeline's offset of the same text boundary; the swap also
  deterministically resumes playback instead of dying paused while the
  chunk loads, and streaming cues are numbered by absolute document unit
  during the backfill window so the highlight names the sentence actually
  being read.
- The voice-audio retention toggle is renamed to **Delete previous voice
  audio when switching** and inverted: default off (preserve everything),
  on = an explicit destructive opt-in that deletes the outgoing voice only
  when a swap lands (never on request, revert, or by toggling alone). The
  old `preserve_voice_audio` config key migrates once, inverted, into
  `delete_voice_audio_on_switch` and is dropped.
- Voice-audio storage settings: the usage label refreshes after clear-all
  and across reloads, the active voice is listed as a reference row with
  deletion disabled (at least one voice must remain), and the settings
  menu scrolls on short viewports so every row stays reachable.

#### Changed

- Voice switching is non-destructive by default: the confirm dialog no
  longer claims audio is re-processed "from scratch", and the previous
  voice's audio is kept on disk. Legacy flat-layout sessions are migrated
  once to the per-voice directory layout on first open.

#### Added

- Voice switching with preservation: every voice's audio lives in its own
  `voices/<voice_id>/` directory under the session, and an `active_voice`
  pointer in `session.json` selects which one is served — files never move
  after migration. Switching back to a preserved voice is instant, at any
  position.
- Priority-ordered reprocessing: when a not-yet-generated voice is picked,
  synthesis starts at the chunk covering the playhead, continues to the end,
  then backfills the beginning; chunks that already exist on disk are
  reused. Playback continues in the current voice and swaps automatically
  at the next sentence boundary once the new audio is ready — no reload, no
  pause, the playhead never moves backwards.
- A switching pill above the player (styled after the restart pill) shows
  generation progress with a **Revert** button while a new voice generates,
  and error + **Retry** on failure; it dismisses on a successful swap.
- Multilingual voice catalog: the picker is organized as a language layer
  (English US/UK, Spanish, French, Hindi, Italian, Portuguese, Mandarin) over
  the existing grouped voice list. The last-used voice is remembered per
  language. Voices with preserved audio carry a saved mark.
- `GET manifest.json` injects a `pending` block
  (`{voice, done, total, error, start_chunk}`) while a switch is
  generating; `voices.json` entries carry `lang` and `saved`; new
  `reprocess/cancel` and `activate` endpoints power revert and the
  swap-time pointer flip.
- Seamless switching playback fixes: the position clock anchors to the
  chunk playing, so backfilled chunks no longer make the highlight and
  progress jump back and forth; when synthesis cannot stay ahead of
  playback, the swap lands at the equivalent sentence (by cue match) when
  the old audio ends instead of stalling with a stuck pill; progress is
  saved with its sentence unit so resuming mid-generation lands exactly.
  Also fixes `playbackRate` assignment aborting pending seeks (snapping
  mapped positions to zero) and a start-overlay double-fire that could
  stomp a user seek.
- Voice-switch correctness fixes: the swap resolves chunks by their real
  zero-padded file names (a substring mismatch previously landed playback a
  whole synthesis window behind the live position, and made streaming cues
  window-relative so the highlight named the wrong sentence); playback
  re-asserts after swap seeks instead of staying paused; the retention
  setting is now "Delete previous voice audio when switching" (off by
  default, so preservation is the default; an existing `preserve_voice_audio`
  config migrates inverted); the settings menu scrolls on short viewports so
  the clear-all row is reachable; the storage label always reflects the
  current state and the active voice appears in the preserved-voices list
  with delete disabled.
- Voice-audio retention settings: a global "delete previous voice audio
  when switching" toggle (default off = preserve everything; turning it on
  deletes the outgoing voice only at swap time, never on revert), with a
  one-time inverted migration from the old `preserve_voice_audio` config
  key; per-session storage usage display (fresh after clear-all and across
  reloads) with the active voice listed but not deletable; and a
  preserved-voices list with explicit per-voice and clear-all actions.
  An opt-in "also reprocess reply audio on voice switch" toggle (default
  off) shows a warning dialog explaining that each switch generates a
  second set of reply audio; regeneration runs in the background on swap
  and existing reply audio is never touched.

- Header theme control now toggles only light/dark (no "system" mode): with
  no explicit choice the initial theme follows `prefers-color-scheme`, a
  click always toggles and persists light or dark, and a legacy stored
  `system` value is treated as no explicit choice. Header and passage-bubble
  controls use inline Phosphor regular (outline-only) SVGs (sun/moon for
  theme, bookmarks-simple for marks/bookmark, chats for comments, gear for
  the settings menu) instead of emoji/unicode glyphs or filled strokes.

- Thread dialog refinements: an idle reply play control is captioned
  `play` and precedes the provider/model attribution in the reply meta; on
  phones the play control and attribution share their own row below the
  date, play first. The question navigation hint is scoped to the
  question's own content so it never outlines its nested replies. A thread
  with zero messages keeps the navigation rail hidden with its toggle
  disabled, without clearing the saved rail preference.

- Icon-only controls (header buttons, rail toggle, message stars, reply
  play, mark-row actions) render borderless; only the voice-list preview
  buttons keep their bordered style (idle speaker, spinner, stop). The
  floating sentence-action buttons (bookmark/comment) are the specific
  accented-border exception: each button keeps its own accent border, and
  the target sentence keeps one even while that sentence is playing.

#### Added

- Thread dialog: whole-sentence passage quote in the user's reading font
  with a right-aligned Show more/less that appears only on real overflow, a
  centered "No comments yet" empty state, and a GitHub-style **edited**
  trigger on user messages opening a dated revision picker (original
  included) that shows ONE diff at a time against its predecessor. History
  is recovered from the session event log; sessions without recorded edits
  report history as unavailable rather than fabricating it.

- Durable per-message stars (questions and replies) toggled from the message
  header; optional left navigation rail behind an icon-only Phosphor Sidebar
  toggle beside the dialog title, with opaque recency shading (newest plus
  -1/-2), a one-line hover/focus snippet preview, and no footer labels.
  `{`/`}` navigate all starred messages in thread order without wrapping;
  `[`/`]` traverse the bounded 3-entry recent-visit trail without recording
  or reordering it; both work while the rail is hidden and never fire while
  typing or with Ctrl/Alt/Meta. Dot and keyboard navigation snap the
  destination to the thread top with a brief contained accent-border hint
  (honoring reduced-motion); oversized messages stay top-aligned and fully
  scrollable.

- On-demand reply audio spoken by the real local Kokoro engine: a manual
  Play control on every reply plus opt-in auto-read of the latest unread
  reply when a thread opens (`reply_audio_auto_read`, default off) — a reply
  arriving via polling alone never triggers audio. Playback pauses the
  document and resumes only when the prior playback intent is unchanged;
  voice-preview arbitration is shared, and a browser-blocked play shows an
  explicit Play state rather than bypassing autoplay policy. Audio is cached
  per reply text + voice identity and retained after playback actually
  starts (`reply_audio_save`, default on; automatic playback counts);
  turning saving off discards new audio but never deletes saved files.
  Storage is the project's private `.read-to-me/reply-audio/<session>/{tmp,saved}/`
  (not the session directory); unretained temporary artifacts are reclaimed
  after 24 hours while saved audio survives restarts until explicitly
  cleared. Settings show the actual cache usage (uncompressed WAV, ~48 kB/s)
  and a confirmed **Clear saved reply audio** scoped to reply audio only.

- LAN sharing: an opt-in **Share on local network** setting in the player,
  off at every server start, opening a second listener on a real physical
  LAN address (VPN/virtual interfaces excluded) with a runtime-chosen port
  and showing the exact phone URL. Anyone on the network can view and
  interact with the shared project — it is neither read-only nor
  authenticated — and only the loopback desktop can toggle it; foreign
  control requests are rejected. Enabling failure stays off with an honest
  error; disabling closes the listener. No firewall/VPN/OS changes and no
  hardcoded addresses.

- Primary source: the approved thread-dialog design prototype is captured on
  local branch `prototype/thread-dialog-approved` (commit
  `0842e683d673cc329acdc2e424f005d9a4fcc681`, artifact
  `docs/prototypes/thread-dialog`). Local branch, not pushed.

- Keyboard feedback in the player: ArrowLeft/ArrowRight flash the #back10/#fwd10
  icons and `-`/`+`/`=` flash the #rateChip text, fading from 100% accent back
  to the normal control color (~500ms); the big play button and background are
  unaffected, presses at clamped rate edges still flash, and repeat presses
  restart the fade.

- URL-driven stable player views: refresh, direct links, and Back/Forward
  restore recording, playback intent, document and panel positions,
  marks/thread/menu state, and dialog layout. Playback position remains
  private browser resume state and may travel with Back/Forward history state,
  but is never shared in a URL. Registered project recordings use session-
  scoped resource routes; unknown recordings fail explicitly. Restoring a URL
  does not submit drafts or create project events, and autoplay policy may
  leave requested playback paused. URLs do not expose comment text, replies,
  private drafts, playback position, or global preference snapshots.

- Project comments: selection-anchored modeless threads with edit/delete,
  appended agent replies, persistent per-thread response pills for unread
  replies, and comment-count badges grouped with marks in the player. Dialog
  interactions leave playback running; playing a spoken reply (below) pauses
  the document until the reply finishes.
- `rtt.py watch <project> [--session <id>] [--after <event-id>]` waits for
  one matching persisted comment or playback-finished event and exits;
  `rtt.py reply <comment-id> --file <utf8-markdown> [--project <root>]`
  appends a reply to the existing thread.
- Reply headers display the explicitly supplied provider and/or model beside
  the timestamp; older replies without attribution remain unchanged.
- Updated the skill workflow for early background watching from the current
  session's `session.created` cursor, freshness/deletion checks, and
  harness-dependent delivery with next-turn inspection as fallback.

- Header controls reordered to theme, bookmarks, settings.
- Content bookmark control stays reachable while moving the pointer toward it.
- Ctrl+Enter submits new comments and saves inline edits; Enter still inserts
  a newline in edit fields.
- Comment composer is compact (3 rows; superseding the earlier 15-row
  composer) beneath a chat-style scrollable thread; an accessible,
  keyboard-operable horizontal splitter resizes the composer up to half the
  dialog body. Expanded comments align with the text column while avoiding
  the marks drawer, playback controls, and notification pills; the floating
  size can be restored without losing the thread or draft. Expanded mode and
  unread replies persist for the current session.
- Comment thread messages are visually separated by a 1px divider and extra
  padding between conversations and replies; inline comment edit Save/Cancel
  actions sit in a right-aligned row beneath the textarea using the existing
  muted text-button skin.

- Durable project-local `listen` sessions with original-document provenance,

  replay through `serve <session-dir>`, and persistent range marks with
  session/project filtering in the player. Project data is self-ignored and
  remains separate from global preferences.

- Settings architecture: player preferences (font, theme, width, highlight,
  rate, autostart, hover menu, voice, synthesis speed) persist server-side
  in `~/.read-to-me.json` via GET/POST `/settings` — the same file
  `rtt.py config` manages, so agents have a first-class settings surface.
- Match scrubbing to playback speed: a persisted `scrub_match_playback_speed`
  setting (default on) scales the player's ±10s relative scrubs (skip buttons
  and ←/→) with the playback rate, so 1.5× scrubs ±15s; a one-time transient
  hint announces the behavior on the first matching scrub at a non-1× rate.

- Sentence hover highlight remains visible while moving to bookmark/comment
  controls, then clears when those actions are dismissed.

- Playback-rate shortcuts: `-` and `+` step through the rate choices, and
  `=` resets to 1×; typing and Ctrl/Meta/Alt combinations are ignored.
- Hover comment control: hovering a sentence shows the bookmark and comment
  bubbles together, and with no selection the comment control opens an empty
  composer for that single sentence; clicking it on a sentence with an
  existing thread reopens the conversation without creating anything.
- Cog settings menu in the header with a slide-in voice page (back button,
  outside-click closes and resets). Voices grouped by nationality with
  single-line rows, Phosphor check on the active voice, warning icon +
  "Switching voice re-processes the audio".
- Island control row: play, volume (hover slider, click mutes), ±10s skip
  buttons, rate chip (cycles 0.75x-2x, pitch-preserving playbackRate —
  no re-synthesis), progress/clock. All icons Phosphor SVGs.
- Voice re-processing works from the UI in serve mode too (shared session
  runtime) — no more "relaunch in a terminal" dead end. Progress resets on
  voice change (old timeline is meaningless).
- Voice previews: on-demand per-voice sentences, cached per session,
  previewing pauses the reading and resumes it afterward.
- Bookmarks groundwork: hover control above sentences (per-session
  storage, marker + click-to-jump), "Menu on text hover" setting disables it.
- "Autostart playback" setting with honest fallback: if the browser blocks
  gesture-less audio, the page stays primed PAUSED and unmuted (no muted
  playback, no hints); one click plays.
- Arrow keys scrub ±10s; scrubbing while paused moves time/highlight only.
- Playwright E2E suite (`pnpm test`, own Chromium, 10 specs): resume
  precision across 5 refresh rounds, per-tab position isolation, primed
  tabs never write, settings persistence, theme restore, paused-scrub
  semantics, speed without re-synthesis. Self-contained fixture session
  and isolated config so user preferences never leak into tests.

- Comment receipt lifecycle: `rtt.py received <comment-id> --event
  <comment-created-or-updated-event-id> [--project <root>]` explicitly
  acknowledges that the agent is handling the delivered comment revision,
  after validating the event is a `comment.created`/`comment.updated` event
  for that comment whose snapshot still matches the current text and
  `updatedAt`. Stale, missing, mismatched, or deleted targets are rejected
  without recording; repeating the same receipt is idempotent; any later user
  edit removes the receipt. `rtt.py reply` gains `--observed-event
  <event-id>` for honest revision provenance: a matching observed event
  clears the active receipt in the same atomic append, while a qualified reply
  for an older event keeps its real provenance but cannot clear a newer
  receipt and an unqualified reply carries none — provenance is never
  guessed. The thread dialog shows processing only from this explicit
  acknowledgement — submitting a comment or watcher output alone never means
  processing — and only while the receipt's stored update timestamp matches
  the comment's current one.

- Thread dialog layout: the dot rail's horizontal padding is 0 in both
  normal and dense rules (vertical padding, reserved star/recency slots, and
  no-resize star toggling preserved); desktop provider/model attribution is
  right-justified in its available metadata space, and at ≤600px it moves to
  its own row below the date, left-aligned with it; the first reply uses the
  same hairline separating it from the question as later replies use between
  themselves.

- The edited revision picker refreshes its history when the thread's comment
  revision signature changes, including an in-dialog PATCH and external
  updates learned by polling, without fetching on every poll, and the control
  appears immediately after a genuine edit while the dialog stays open.

#### Fixed

- Sentence actions (the floating bookmark/comment controls) stay anchored to
  their target: the target sentence keeps its accent border even while that
  sentence is playing, each action button keeps its own accent border, and
  moving the pointer into either button or between them preserves the target
  instead of dismissing and re-showing. A normal hover over a different
  sentence retargets, leaving the group dismisses after a short grace that
  reentry cancels, and scrolling or resizing dismisses immediately rather
  than letting the controls float over another passage; selections continue
  to anchor to the actual selected range.

- Voice changes keep the registered session identity and manifest metadata
  available while the new audio renders: confirming a switch reloads
  immediately into the honest pending state on the same session — no timed
  reload race, no bootstrap 404, and the new audio actually plays.
- The voice-change confirmation renders above every other player surface,
  including a maximized comment dialog, with working hit-testing and Cancel.
- Terminal synthesis failure is surfaced honestly: the player shows the
  published error (`synthesis failed: …`) instead of spinning "synthesizing…"
  forever or reporting a missing recording.

- Marks drawer opens as a fixed overlay without changing the book's
  geometry or line layout; its header button is the first header control.
- A saved multi-sentence range renders one bookmark marker at its first
  sentence, and removing the mark clears that marker.
- First playback waits for saved settings before starting audio, so the saved
  playback rate applies to autoplay and user-initiated playback alike.
- `rtt.py config set` writes valid JSON and preserves unrelated preferences.
- Explicit voice changes persist as the preferred voice for future listens;
  existing recordings continue to use the voice in their manifest.

- **Per-tab progress isolation**: position lives in sessionStorage (never
  shared between tabs, survives in-tab refresh); the cookie is only a
  fallback for brand-new tabs. Previously all open tabs fought over one
  cookie — refresh landed wherever the last-saving tab had been.
- Tab ownership: only tabs that played or were seeked in write progress;
  stale background tabs never clobber.
- Resume no longer rewinds positions < 5s to zero, and the end-of-file
  clamp is 0.1s instead of 1s.
- Theme restore: "system" mode follows the OS `prefers-color-scheme` live;
  a late server pull can no longer revert a just-clicked toggle.
- Session-ID race: progress cookie key resolves before any poll can read
  it (intermittent no-resume).
- Streaming-phase refresh now resumes INTO the chunk sequence at the saved
  time instead of restarting at chunk 1.
- "Resume on refresh" setting removed — landing at the tab's position is
  unconditional behavior, not an option.
- Highlight oscillation: chunk cue cache keyed by filename survives
  manifest replacement (was wiped every poll cycle during streaming).
- Seeks restart playback from zero: media server now honors HTTP Range
  requests (206 Partial Content) — the historical "desync when scrubbing"
  bug.

#### Voice/Language Switching — Quality Gate Result

- Japanese voices shipped by Kokoro v1.0 render ~5× stretched through
  espeak phonemization (all three voices, verified objectively) and were cut
  from the catalog. Revisit with a Kokoro v1.1 upgrade, which also adds
  German.

### Forced alignment (2026-11-07)

#### Added

- **readalongs forced alignment** (NRC ReadAlong-Studio, soundswallower —
  CPU, no PyTorch, MIT): the full file's subtitles are now acoustically
  aligned instead of estimated. Measured against it, the previous
  pause-snap aligner was >3s off on 73/108 sentences (up to 9s in
  table-dense regions — the "reads two lines above the click" bug).
  Alignment runs on a digit-spelled copy of the text and pairs timings back
  to the original units; falls back to the old aligner if unavailable.
  Engine setup now pins readalongs==1.2.2 + num2words (~100MB).
- Header highlight toggle ("▮ highlight: on/off", persisted): active
  sentence unpainted while the done-fade is preserved.
- Complete sessions load the document directly on refresh — no cover; the
  video primes at the saved position, paused (one gesture to play).

#### Fixed

- Resume-on-refresh race: the session-ID fetch wasn't awaited, so a quick
  click could beat it and resume fell back to 0. Verified: refresh
  mid-playback re-primes at the saved tenth-of-a-second position.
- "Ready" no longer appears after the first heading chunk — playback waits
  for a >=15s buffer (or completion), showing progress while synthesizing.

#### Verified

- Managed headless Chromium: the previously failing click ("Or drive the
  pipeline yourself") now lands inside its cue window with audio reading
  the clicked sentence; 6-click sweep across the document — all inside
  their cue windows; highlight toggle, refresh-resume, no-cover prime all
  pass; zero console errors.

### Browser player (2026-11-07)

#### Added

- `listen` subcommand: streaming audiobook in the browser — synthesis emits
  parts as they render; the player queues them, plays from the first part in
  ~20s, and swaps to the full file (with exact subtitles) at the next part
  boundary, carrying the position.
- `serve` subcommand: replay any completed session without re-synthesis.
- Audiobook player (`scripts/player.html`): full document text with
  paragraphs/headings, karaoke highlight, auto-follow that yields to user
  scrolling, click-a-sentence-to-seek, slim bottom player island, header
  controls (voice menu with on-demand previews, serif/sans, theme
  system/light/dark, width S/M/L, resume toggle), space-bar playback,
  progress cookie with refresh-resume and a 10s auto-dismissing restart
  control, SVG icons with processing spinner.
- Voice previews: POST /preview synthesizes one sentence per voice, cached
  per session, never committed to the repo.
- Voice re-processing from the UI with confirmation warning (live listen
  sessions re-synthesize into the same session).

#### Fixed

- Run-on reading: structure-aware chunking — headings get their own chunk,
  paragraph boundaries force breaks, so a heading no longer runs into the
  next sentence.
- Subtitle desync (three causes fixed): cue windows now track speech not
  pauses; chunk aligners use newline-joined unit lists so cue counts are
  exact (space-joined lines re-split on periods and dropped line-wrapped
  units); unit derivation unified on doc_blocks.
- **Seeks restarted playback from zero**: the media server ignored Range
  requests; now serves 206 Partial Content. This was the historical
  "desync when scrubbing" bug.
- Scroll oscillation while paused (re-issued smooth scroll every tick).
- Voice menu rendered one malformed row (stray unary plus in the template).

#### Verified

- End-to-end in a managed headless Chromium: 128 sentences rendered,
  playback + highlight advance in step, pause stability (no oscillation),
  space toggles without scrolling, click-to-seek and 10% scrub land exactly,
  resume off/on behaviors, restart pill auto-dismissal, voice preview
  play/cancel, zero console errors after fixes.

### Narration quality (2026-11-07)

#### Fixed

- Narration quality: structural table cells (`yes`, `no`, `—`, `✓`) are no
  longer spoken (a feature table no longer reads as "yes yes yes"), and
  arrows are spoken as words ("→" → " to ", previously narrated as
  "arrow right"). Verified on the exact cleaned text: zero arrows, zero
  yes/no units.

#### Added

- SKILL.md "Spoken-friendly text" section: agent instructions to write a
  narration file for table/code/symbol-dense docs, and to pass the same
  narration file to both `speak` and `srt`.

### Kokoro engine

#### Added

- `speak` subcommand: engine layer with auto-detection (kokoro → omp say →
  macOS `say` / Windows `System.Speech`) and **announced fallbacks**; markdown
  is cleaned before synthesis so every engine speaks the same content.
- `engine` subcommand: `status` (availability) and `setup` (one-time venv +
  pinned kokoro-onnx 0.4.7 + model-files-v1.0 int8 assets, ~120MB).
- `scripts/kokoro_worker.py`: in-process synthesis worker (model loads once,
  chunks synthesized in one run) writing 16-bit WAV + stats.
- Config `engine` default changed `omp-say` → `auto`.

#### Measured

- kokoro-onnx (Python, int8) at the shipped default (4 threads, niced):
  **1.49× realtime** using 385% CPU — faster than playback at a quarter of
  the all-cores footprint. Uncapped (all ~13 cores, NOT the default) reaches
  1.60× at the cost of an unresponsive machine; `omp say` measures ~0.41×
  per audio-second. All-cores kokoro-js (onnxruntime-node 1.26) is 0.63×.
- Engine setup on a warm connection: 53s total.

### First version

#### Added

- `scripts/rtt.py`: portable tooling with four subcommands:
  - `trim` — cap long inter-sentence pauses in a spoken-audio WAV (ffmpeg
    `silenceremove`), with validation and a clear error when ffmpeg is absent.
  - `srt` — align a source text/markdown file onto a synthesized WAV's
    detected sentence pauses and write an `.srt`; no speech recognition
    required; numpy optional (pure-Python fallback).
  - `play` — launch mpv (preferred) or vlc with subtitles auto-loaded,
    `--start`, and resume-position support; `--dry-run` prints the command.
  - `config` — read/write `~/.read-to-me.json` (or `RTT_CONFIG`), covering
    speed, voice, pause cap, subtitles, output dir, player, and engine.
- `scripts/mpv-input.conf` + `play` wiring: quitting the mpv player is
  Ctrl+C only — Escape and `q` are disabled so accidental presses never
  cancel playback (verified via mpv IPC keypress simulation).
- `SKILL.md`: agent-facing pipeline (omp say first-pass engine), durable
  output-location policy (ask when unsure), engine extension table.
- `README.md`: install (skills.sh CLI, manual per-agent paths), configure,
  use, requirements.
- MIT license.

#### Verified

- End-to-end pipeline on real audio: `omp say` → trim → srt → play.
- Alignment quality on a 38-minute synthesized document: 72% of caption
  starts land exactly on a detected speech-resume point.
- Pure-Python (no numpy) alignment fallback.

[0.1.0]: https://github.com/cesalazar/read-to-me/releases/tag/v0.1.0
