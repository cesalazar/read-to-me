# The read-to-me player

The player is a page served by read-to-me on your computer (127.0.0.1). Your
agent opens it when it starts reading a document. The page works while the
audio is still being made: you can start listening right away.

## Listening

- The current sentence is highlighted and subtitles follow the audio. Follow
  mode keeps the highlighted sentence in view.
- The skip buttons and the ←/→ keys move ±10 s. With **Match scrubbing to
  playback speed** on (the default), the distance scales with the playback
  rate: at 1.5× a skip is ±15 s. A one-time hint explains this the first time
  it happens. Turn it off in Settings for fixed ±10 s jumps.
- `-` and `+` step through playback rates and `=` returns to 1×. The rate
  applies to the existing audio, without re-synthesis, and is restored before
  the first playback. These keys do nothing while you type, or with Ctrl,
  Meta or Alt held.
- Refreshing the page resumes from where you were.

## Bookmarks and comments

Pointing at a sentence shows its bookmark and comment buttons together, each
outlined, and the sentence keeps an outline even while it plays. Moving into
either button, or between them, keeps that sentence as the target. Pointing at
another sentence moves the buttons to it. Leaving them hides them after a short
delay (coming back cancels it), and scrolling or resizing hides them at once.

- **Comment on selection**: select text and choose it to open a comment
  thread anchored to every sentence the selection touches.
- The comment button with nothing selected opens an empty comment for that one
  sentence.
- The **Marks** drawer groups bookmarks and comments by passage. A comment's
  count badge opens its thread.

## Comment threads

The thread dialog does not pause playback, and Escape closes it. It updates
from the project as replies arrive, without interrupting playback.

- The anchored passage is quoted at the top in your reading font. Long quotes
  are clamped, with **Show more** / **Show less** shown only when the text
  actually overflows. An empty thread shows "No comments yet" with the
  composer ready.
- Comments can be edited, or deleted after a confirmation. An **edited** label
  opens the revision history, one diff at a time against the previous version.
  History comes from the session's event log; older sessions without recorded
  edits say history is unavailable rather than inventing one.
- Every message has a star. The optional navigation rail (the toggle beside
  the dialog title) shows each message as a dot, shaded for the three most
  recent visits, with a one-line preview on hover or keyboard focus. It stays
  hidden, with its toggle disabled, in a thread with no messages.
- `{` and `}` jump to the previous or next starred message. `[` and `]` walk
  back and forth through recently visited messages. They work while the rail
  is hidden and never while you type. The destination snaps to the top of the
  thread with a brief accent border (no animation with reduced motion).
- Comment text and replies are shown as plain text.

## Replies from your agent

While a session is open, your agent waits for new comments in the background
and answers in the thread. A spinner shows that the agent has picked up your
comment; a later edit clears it. How fast a reply arrives depends on your
agent, since some only check between turns.

Replies can be read aloud with the **play** control on each reply, in the
current voice. Playing a reply pauses the document, which resumes afterwards
if you did not change playback meanwhile. If the browser blocks automatic
playback, the control shows Play instead of working around the browser.

- **Auto-read latest reply** (`reply_audio_auto_read`, off by default) reads
  the latest unread reply once when you open a thread. Replies that arrive
  while the thread is open are never read automatically.
- **Save reply audio** (`reply_audio_save`, on by default) keeps reply audio
  once playback starts, so it replays instantly, even after a restart. Turning
  it off never deletes audio already saved. Audio is made on demand and tied
  to the reply text and voice, so an edit or voice change never replays stale
  audio.
- The settings menu shows how much space reply audio uses (about 48 kB per
  second of speech) and offers **Clear saved reply audio**, after a
  confirmation. It never touches document audio, comments or bookmarks.

## Dictation

With Dictation installed, the microphone in the comment box listens
continuously and adds each phrase to your draft when you pause. Speech is
turned into text on your computer by Whisper small, in about 99 languages,
detecting the language of every phrase. Sound notes such as "(bell dings)" are
skipped. Nothing is posted until you send.

- Saying the send phrase (`dictation_send_phrase`, default "okay, send",
  editable in Settings) posts the comment without the phrase and releases the
  microphone. An empty phrase turns this off.
- The **→EN** toggle (off by default) translates dictation to English.
- **Live preview** (an optional extra install) shows your words faintly under
  the draft as you speak, until each phrase's final text lands.
- Without Dictation installed, clicking the microphone explains how to get it,
  without asking for microphone access.
- Browsers allow the microphone only on 127.0.0.1, so it is hidden when the
  player is opened over the local network.

## Voices

The voice menu groups voices by language: American and British English,
Spanish, French, Hindi, Italian, Portuguese and Mandarin. It remembers your
last voice per language, and voices that already have audio saved are marked.

Confirming a new voice saves it for future recordings and starts making the
current recording in that voice from where you are. Playback continues in the old
voice while a pill above the player shows progress, with a **Revert** choice.
The switch lands at a sentence boundary when the new audio is ready: no
reload, no pause, same position. If making the audio fails, the pill shows the
error with Retry.

- The previous voice's audio is kept by default, so switching back is
  instant. **Delete previous voice audio when switching** removes it once a
  switch lands. Settings shows the space used per recording and can clear it.
- An opt-in setting also remakes reply audio in the new voice. It warns first,
  because every switch then creates a second set of reply audio.
- Changing the preferred voice elsewhere never changes existing recordings:
  each keeps the voice it was made with.

## Share on the local network

**Share on local network** in Settings is off every time the player starts.
Turning it on opens a second address on your computer's real network
interface (not VPN or virtual ones) and shows the exact URL to open on a
phone on the same network. Anyone on that network can then open the project
and comment; there is no password. Only the computer that started the player
can change this setting. read-to-me never changes firewall or network
settings, and if sharing cannot start, it stays off and shows the error.

## Links and restoring a view

The page address records what you are looking at: the recording, whether it
was playing, scroll positions, follow mode, the marks drawer and filter, the
open thread and its layout, and an open settings or voices menu. Refresh,
opening the link directly, and Back/Forward bring that view back.

- To share a view, copy the address from the browser bar.
- Links never carry your playback position, comment text or unsent drafts;
  those stay in your browser. Theme, font, width, voice and speed are
  preferences, not part of the link.
- Opening a link never posts, bookmarks or completes anything.
- The browser may keep playback paused until you click, and the player does
  not mute audio to get around that.
- A link to a recording that was deleted, or that belongs to another project,
  shows an error instead of opening a different recording.

## Recordings and project data

Each project keeps its recordings, comments and bookmarks in
`<project>/.read-to-me/`, which Git ignores automatically:

- `read-to-me.json`: the list of recordings, bookmarks, comments and replies.
- `sessions/<id>/`: one recording, with its narration text, audio per voice,
  subtitles and an event log (`events.jsonl`).
- `reply-audio/<session>/`: saved reply audio; temporary files are removed
  after 24 hours.

The player can open any recording of the same project. To replay one later,
ask your agent; it runs `rtt.py serve` on the recording's folder, without
needing the original document.
