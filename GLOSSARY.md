# read-to-me

Language specific to the read-to-me spoken-document player and its comment
threads.

## Language

**Sentence actions**:
The floating bookmark and comment controls that appear when the user points at
a sentence.
_Avoid_: Hover buttons, sentence controls

**Target sentence**:
The sentence the sentence actions belong to, which is distinct from the
sentence currently highlighted during playback.
_Avoid_: Hovered sentence, active sentence

**Voice**:
A specific synthesized speaker (a Kokoro voice id such as `af_heart`). The
unit of audio generation: each voice has its own audio for a session,
stored under `voices/<voice_id>/`.
_Avoid_: Language, speaker

**Language (picker)**:
A grouping of voices by the language they speak (e.g. English (US),
French). Switching language is a voice switch into that language's voice;
the last-used voice is remembered per language.
_Avoid_: Locale, region

**Active voice**:
The voice whose audio the session currently serves, recorded as
`active_voice` in `session.json` and flipped only at swap time.
_Avoid_: Current voice, selected voice

**Preserved (saved) voice**:
A voice with complete audio kept on disk after switching away, enabling an
instant switch back at any position.
_Avoid*: Archived voice, cached voice

**Priority window**:
The chunk covering the playhead where reprocessing starts, so the new
voice's first ready audio begins near the listener's current position
rather than at the document start.
_Avoid*: Fast path, head start

**Backfill**:
Synthesis of chunks before the priority window, completed after the
priority window has been generated forward to the document end.
_Avoid*: Catch-up, fill-in
