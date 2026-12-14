# ChatGPT offline setup

Download `read-to-me-chatgpt.py` from the matching GitHub release.
With Python 3.10+ and pip installed, run:

```sh
python3 read-to-me-chatgpt.py
```

On Windows use `py read-to-me-chatgpt.py`. An optional positional argument
sets the output path. The generator embeds the exact release skill source
and downloads the third-party wheels and pinned INT8 model and voices from
their upstream distributors. No repository clone is needed. It targets
Linux x86_64 CPython 3.13, regardless of the builder's host. Network access
and sufficient disk space are required on the builder. Wheel availability
may vary. Transitive versions are not yet locked.

Developers can build the same archive from a checkout:

```sh
sh tools/package-chatgpt.sh read-to-me-chatgpt.tar.gz
```

Upload the generated archive to ChatGPT and ask it to install read-to-me.
Extract into a private directory using a safe archive extractor (reject
links and paths outside the destination). Read the included SKILL.md and
run from the extracted skill directory:

```sh
python3 scripts/chatgpt_setup.py install /path/to/read-to-me-chatgpt.tar.gz
```

The installer validates the manifest and pinned models, installs packages
without an index and runs a synthesis smoke test. Keep the printed RTT_DATA
value for subsequent rtt.py commands. FFmpeg and ffprobe are required for
MP3 library output. Use library mode, not the localhost player.

Only install bundles you built yourself or obtained from a trusted source.
Checksums verify integrity, not publisher authenticity. Version 1 engine
bundles remain supported with a matching separately obtained skill.
The older FP32 proof-of-concept archive is not supported.

The release publishes only the generator and standard skill ZIP, not the
third-party offline runtime. A new ChatGPT sandbox may require restoring
the archive and repeating installation. Cross-chat persistence and inline
HTML publishing are not guaranteed.
