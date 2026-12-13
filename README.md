# read-to-me

An agent skill that reads documents aloud. Ask your agent to read a plan, a
spec or a web page to you; it opens a player in your browser that highlights
each sentence as it is spoken. Pause, scrub and change speed as you listen.
Comment on any passage and your agent answers in the thread. The voice and the
optional dictation run on your own computer.

- Works with any agent that supports skills: Claude Code, Cursor, Codex CLI,
  omp and others, and in claude.ai chats (see [Use it in
  claude.ai](#use-it-in-claudeai)).
- Version 0.1.0. Tested on Linux. macOS and Windows are experimental: reports
  are welcome.

## Install

```sh
npx skills add cesalazar/read-to-me
```

Or just ask your agent: *"Install the read-to-me skill from
github.com/cesalazar/read-to-me"*.

**Agents installing on a user's behalf:** if you have no skills folder on the
user's machine (a cloud chat such as claude.ai), clone this repository over
HTTPS, run `sh tools/package-skill.sh dist/read-to-me.skill`, and send that
file to the user so they can save it as a skill. Install nothing else: the
voice is set up the first time they ask for something to be read.
Otherwise run the installer without prompts, naming your own agent id:

```sh
npx skills add cesalazar/read-to-me -g -y -a claude-code   # or cursor, codex, ...
```

Without Node, clone it into your agent's skills folder instead:

```sh
git clone https://github.com/cesalazar/read-to-me.git ~/.claude/skills/read-to-me
```

| agent | skills folder |
|---|---|
| Claude Code | `~/.claude/skills/` |
| Cursor | `~/.cursor/skills/` |
| other agents | `~/.agents/skills/` |

You need Python 3.9 or newer, a web browser, and about 600 MB of free disk
(1.1 GB with dictation).

To use it in claude.ai chats instead, see [Use it in
claude.ai](#use-it-in-claudeai).

## First use

Ask your agent: *"Read docs/plan.md to me."* The first time, it asks one
question before downloading anything:

1. **Voice only** (recommended): ~480 MB, a few minutes. Start listening now.
2. **Voice + Dictation**: ~880 MB. Adds a microphone to the comment box.
3. **Voice + Dictation + Live preview**: ~1.5 GB. Your words appear as you speak.
4. **Not now**: nothing is installed.

The agent installs your choice itself, once, into a private folder; you never
run a script. If a system package is missing (on Debian/Ubuntu,
`python3-venv`), it shows you the one command to run. Then the player opens in
your browser.

To add dictation later, click the microphone in the comment box: it tells you
to ask your agent for it.

## Use

Ask your agent things like:

- "Summarize this page and read it to me: <url>"
- "Read the Phase 2 section of rollout.md to me."
- "Read this RFC aloud, I'll comment as I go."
- "Make an audio version of this note and keep it."

The agent writes a spoken version first: it describes commands and paths
instead of spelling out slashes and backticks, and tells you it did. In the
player you can:

- Follow along: the current sentence is highlighted, and subtitles stay in sync.
- Pause, skip ±10 s, change speed (`-`, `+`, `=`), and resume where you left off.
- Bookmark sentences, or select text and comment on it. Your agent replies in
  the thread, and replies can be read aloud.
- Switch voices mid-recording, in American and British English, Spanish,
  French, Hindi, Italian, Portuguese and Mandarin.
- Dictate comments (optional), and open the player on your phone over the
  local network.

Everything the player does is described in
[references/player.md](references/player.md).

## Use it in claude.ai

In a claude.ai chat the agent runs on a computer in the cloud, so your
browser cannot reach a player on 127.0.0.1. read-to-me then uses **library
mode**: it records each narration as MP3 and publishes a page in your
account, the **read-to-me library**, which plays everything it has recorded
for you. Nothing to install on your computer; it works on any plan that has
skills, phone included.

### Install

Paste this into any claude.ai chat:

> Install the skill from https://github.com/cesalazar/read-to-me

Claude fetches the repository and hands you a **read-to-me.skill** file.
Save it as a skill from the file's card, and you are done. On individual
plans, code execution and internet access for it are on by default.

<details>
<summary>If that does not work</summary>

- **Claude cannot fetch the repository or run code.** Open **Settings >
  Capabilities** and turn on **Code execution and file creation** (or
  **Create and edit files**) and **Use the internet while making files**.
- **The first recording stops while downloading the voice.** The voice comes
  from GitHub's file host: under **Allowed websites**, add
  `release-assets.githubusercontent.com`.
- **Install by hand.** Download
  [read-to-me.zip](https://github.com/cesalazar/read-to-me/releases/latest/download/read-to-me.zip)
  from the latest release, then go to **Customize > Skills**, click **+**,
  **Create skill > Upload a skill**, and pick the zip (newer layout:
  **Plugins > Add > Upload plugin**).

</details>

### Everyday use

Keep one chat for listening, named for example "Read to me", and come back
to it whenever you want something read. In that chat:

- Paste a link: *"Read this to me: https://example.com/some-article"*.
  It reads the article itself, without menus, banners or comments.
- Attach a file (PDF, Word, Markdown, text): *"Summarize this and read it to
  me"*, or *"Read all of it"*.
- Choose the voice or speed in words: *"in a British voice"*, *"a male
  Spanish voice"*, *"a bit faster"*. Ask it to remember your usual voice if
  your account has memory on.
- Type `/read-to-me` before a request to make sure the skill is used.

Each new chat session installs the voice first, which takes under a minute.
Recording runs about one and a half times faster than real time: a
ten-minute article takes about seven minutes, and long texts are recorded in
parts of about four minutes, so the first part is ready to play after about
three. The library page appears in the chat; it stays in your artifacts, so
you can also open it on its own, on any device.

### The library page

- Every recording, in one playlist. Drag ⠿ to reorder it, or focus the handle
  and use the arrow keys; untick the box under the handle to skip an item
  when playing through. The order follows you across devices.
- The Voice section folds away when you don't need it.
- The current sentence is highlighted; click any sentence to jump to it.
  **Autoscroll** follows the reading, **Autoplay** goes on to the next item,
  and playback speed goes from 0.75× to 2×. Each recording remembers where
  you stopped.
- **Another voice**: search the voices by name, language or gender, then
  press **Record in …**. The request goes to Claude in your chat when it can,
  and is saved on the page otherwise, for the next time you use read-to-me.
  Both versions stay, and switching between them carries on at the same
  sentence.
- **Download MP3** saves the recording you are listening to.

Comments on passages, replies read aloud and dictation are only in the
local player. Recordings live in your claude.ai account, in the library
page; your documents are fetched and read by Claude as part of the chat.

## Keep an audio file

"Make an audio version and keep it" produces a WAV file with subtitles instead
of the browser player. This uses two optional tools: ffmpeg to trim long
pauses, and mpv or vlc to play the result.

```sh
sudo apt install ffmpeg mpv     # Debian/Ubuntu
brew install ffmpeg mpv         # macOS
```

Without them you still get the WAV and subtitle files. Set where they are kept
with the `output_dir` preference.

## Preferences

Most preferences live in the player's settings menu. You can also ask your
agent, for example *"make read-to-me read 25% faster"*. They are saved in
`config.json` in your config folder (see below).

| key | default | meaning |
|---|---|---|
| `speed` | `1.0` | speaking rate of new recordings |
| `voice` | `null` | default voice id; `null` uses `af_heart` |
| `pause_cap_s` | `0.35` | longest pause kept in exported audio files; `null` keeps all |
| `output_dir` | `null` | where exported audio files go; `null` means the agent asks |
| `threads` | `4` | CPU threads for the voice; more is faster but uses more CPU |
| `reply_audio_auto_read` | `false` | read the latest unread reply aloud when you open a thread |
| `reply_audio_save` | `true` | keep reply audio after playing it |
| `dictation_send_phrase` | `"okay, send"` | saying this posts your dictated comment; `""` turns it off |

## Where files live

| what | Linux | macOS | Windows |
|---|---|---|---|
| voice and models (0.5–1.5 GB) | `~/.local/share/read-to-me/` | `~/Library/Application Support/read-to-me/` | `%LOCALAPPDATA%\read-to-me\` |
| preferences | `~/.config/read-to-me/config.json` | `~/Library/Application Support/read-to-me/config.json` | `%APPDATA%\read-to-me\config.json` |
| recordings, comments, bookmarks | `<project>/.read-to-me/` | same | same |

`<project>` is the Git repository of the document you listen to (or its
folder). Git ignores `.read-to-me/` automatically, so recordings never end up
in a commit.

## Uninstall

1. `npx skills remove -g read-to-me` (or delete the skill's folder).
2. Delete the voice and preferences folders from the table above. On Linux:
   `rm -rf ~/.local/share/read-to-me ~/.config/read-to-me`
3. Optionally delete `.read-to-me/` in projects you listened in.

Or ask your agent to uninstall it.

## Privacy

- The voice and dictation run on your computer. read-to-me sends no document,
  audio, comment or recording anywhere.
- Your agent reads the document and your comments, as it does with any request
  you give it.
- The network is used only during setup: pypi.org for Python packages,
  github.com and huggingface.co for the models. Every model file is checked
  against a pinned SHA-256.
- The player listens on 127.0.0.1 only. The optional **Share on local network**
  setting (off at every start) opens it to your local network without a
  password: anyone on that network can read and comment while it is on.

## Third-party components

Setup installs these into read-to-me's private folder. None are bundled in this
repository.

| component | license | installed with |
|---|---|---|
| Kokoro-82M voice model | Apache-2.0 | Voice |
| kokoro-onnx, onnxruntime, readalongs | MIT | Voice |
| espeak-ng (via espeakng-loader), phonemizer-fork | GPL-3.0 | Voice |
| num2words | LGPL-2.1 | Voice |
| Whisper small model | MIT | Dictation |
| sherpa-onnx | Apache-2.0 | Dictation |
| Nemotron 3.5 ASR streaming model | OpenMDW-1.1 | Live preview |

read-to-me is an independent project, not affiliated with or endorsed by the
authors of these components, mpv, VLC or skills.sh.

## Development

The tests use Playwright and need the voice installed:

```sh
pnpm install
pnpm test
```

Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

MIT. See [LICENSE](LICENSE).
