# ChatGPT offline setup

ChatGPT's execution sandbox may not have network access. Build an engine
bundle on a network-enabled machine, then attach it to the conversation.
No dictation or local HTTP server is needed.

From the repository root, with Python and pip installed:

```sh
sh tools/package-chatgpt.sh kokoro-offline.tar.gz
```

This targets Linux x86_64 CPython 3.13, not the builder's host platform.
The script uses the current read-to-me engine pins, including the INT8
model and alignment dependencies. It fails if binary wheels are unavailable.
Only upload a bundle you built yourself or obtained from a trusted source;
the manifest checks integrity, not publisher authenticity.

In ChatGPT, obtain the matching read-to-me source files and the uploaded
archive in the execution environment. Run from the skill directory:

```sh
python3 scripts/chatgpt_setup.py install /path/to/kokoro-offline.tar.gz
```

The installer validates the archive, installs without an index, verifies
dependencies and runs a real synthesis smoke test. Use the printed
RTT_DATA path for subsequent rtt.py commands. Set RTT_DATA explicitly
if the default home directory is unsuitable. FFmpeg and ffprobe are
required separately for MP3 library output.

The original proof-of-concept archive (FP32, no manifest or alignment
dependencies) is not compatible with this new bundle format. Rebuild
using the matching branch.

Use library mode for remote narration. A self-contained downloadable
HTML adapter is planned separately; the ordinary library output needs
a static web server. A new sandbox may need the archive restored from
the user's Library and the installation repeated. Cross-chat persistence
is not guaranteed.
