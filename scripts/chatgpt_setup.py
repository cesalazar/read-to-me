"""Build and install an offline read-to-me voice engine for ChatGPT."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile

import rtt

TARGET = (3, 13)
LIMIT = 2 * 1024**3
ASSETS = {
    "model": ("kokoro-v1.0.int8.onnx", "model"),
    "voices": ("voices-v1.0.bin", "voices"),
}


def run(*args, **kwargs):
    subprocess.run([str(x) for x in args], check=True, **kwargs)


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_asset(path, key):
    pin = rtt.KOKORO_PINNED
    if (path.stat().st_size != pin[key + "_bytes"]
            or digest(path) != pin[key + "_sha256"]):
        raise ValueError(f"Invalid pinned asset: {path.name}")


def bundle(output):
    output = Path(output).resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / "kokoro-offline"
        wheels = root / "wheels"
        wheels.mkdir(parents=True)
        run(sys.executable, "-m", "pip", "download",
            "--platform", "manylinux2014_x86_64",
            "--platform", "manylinux_2_28_x86_64",
            "--platform", "manylinux_2_17_x86_64",
            "--python-version", "3.13", "--implementation", "cp",
            "--abi", "cp313", "--only-binary=:all:",
            "--dest", wheels, *rtt.KOKORO_PINNED["packages"])
        for key, (name, _) in ASSETS.items():
            pin = rtt.KOKORO_PINNED
            rtt.download(pin[key + "_url"], str(root / name),
                         pin[key + "_bytes"], pin[key + "_sha256"])
            verify_asset(root / name, key)
        skill = root / "read-to-me"
        project = Path(__file__).resolve().parent.parent
        skill.mkdir()
        for name in ("SKILL.md", "README.md", "LICENSE", "CHANGELOG.md",
                     "GLOSSARY.md", "scripts", "references"):
            src = project / name
            if src.is_dir():
                shutil.copytree(src, skill / name,
                                ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
            else:
                shutil.copyfile(src, skill / name)
        manifest = {
            "version": 2,
            "target": "linux-x86_64-cp313",
            "packages": rtt.KOKORO_PINNED["packages"],
            "files": {
                p.relative_to(root).as_posix(): digest(p)
                for p in sorted(root.rglob("*")) if p.is_file()
            },
        }
        (root / "manifest.json").write_text(
            json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        partial = output.with_name(output.name + ".partial")
        try:
            with tarfile.open(partial, "w:gz") as archive:
                archive.add(root, arcname=root.name)
            os.replace(partial, output)
        finally:
            partial.unlink(missing_ok=True)
    print(output)


def unpack(archive, dest):
    """Extract regular files only, with strict paths and a size ceiling."""
    seen = set()
    total = 0
    with tarfile.open(archive, "r:gz") as tar:
        for member in tar:
            parts = member.name.split("/")
            if (parts[0] != "kokoro-offline"
                    or any(p in ("", ".", "..") for p in parts)
                    or "\\" in member.name
                    or not (member.isfile() or member.isdir())
                    or member.name in seen):
                raise ValueError(f"Unsafe archive member: {member.name}")
            seen.add(member.name)
            total += member.size
            if total > LIMIT or len(seen) > 2000:
                raise ValueError("Archive exceeds extraction limit")
            path = dest.joinpath(*parts)
            if member.isdir():
                path.mkdir(parents=True, exist_ok=True)
            else:
                path.parent.mkdir(parents=True, exist_ok=True)
                with tar.extractfile(member) as src, path.open("xb") as dst:
                    shutil.copyfileobj(src, dst)
    return dest / "kokoro-offline"


def validate(root):
    manifest = json.loads((root / "manifest.json").read_text())
    if (manifest["version"] not in (1, 2)
            or manifest["target"] != "linux-x86_64-cp313"
            or manifest["packages"] != rtt.KOKORO_PINNED["packages"]):
        raise ValueError("Bundle version, target or engine pins differ")
    actual = {
        p.relative_to(root).as_posix(): digest(p)
        for p in root.rglob("*")
        if p.is_file() and p != root / "manifest.json"
    }
    if actual != manifest["files"]:
        raise ValueError("Bundle checksum or file list mismatch")
    allowed = {name for name, _ in ASSETS.values()}
    for name in actual:
        if (manifest["version"] == 2 and name.startswith("read-to-me/")):
            continue
        if name not in allowed and not (
                name.startswith("wheels/") and name.endswith(".whl")
                and name.count("/") == 1):
            raise ValueError(f"Unexpected bundle file: {name}")
    if manifest["version"] == 2:
        for name in ("SKILL.md", "LICENSE", "scripts/rtt.py",
                     "scripts/chatgpt_setup.py"):
            if not (root / "read-to-me" / name).is_file():
                raise ValueError(f"Missing skill file: {name}")
    for key, (name, _) in ASSETS.items():
        verify_asset(root / name, key)


def install(archive):
    if (sys.platform != "linux" or platform.machine() != "x86_64"
            or sys.version_info[:2] != TARGET):
        raise ValueError("Installer requires Linux x86_64 CPython 3.13")
    # Keep cloud installs separate from an existing local engine.
    os.environ.setdefault("RTT_DATA", str(
        Path.home() / ".local/share/read-to-me-chatgpt"))
    paths = rtt.kokoro_paths()
    env = dict(os.environ, PIP_NO_INDEX="1",
               PIP_DISABLE_PIP_VERSION_CHECK="1",
               PIP_CONFIG_FILE=os.devnull)
    env.pop("PIP_FIND_LINKS", None)
    with tempfile.TemporaryDirectory() as tmp:
        root = unpack(archive, Path(tmp))
        validate(root)
        run(sys.executable, "-m", "venv", paths["venv"])
        run(paths["python"], "-m", "pip", "install", "--no-index",
            "--only-binary=:all:", "--find-links", root / "wheels",
            *rtt.KOKORO_PINNED["packages"], env=env)
        run(paths["python"], "-m", "pip", "check", env=env)
        for key, (name, _) in ASSETS.items():
            dest = Path(paths[key])
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(root / name, dest)
        narration = Path(tmp) / "smoke.md"
        narration.write_text("Read to me is ready.", encoding="utf-8")
        audio = Path(tmp) / "smoke.wav"
        run(sys.executable, Path(rtt.__file__), "speak", narration,
            "--out", audio, "--voice", "af_heart", env=env)
        if audio.stat().st_size <= 44:
            raise ValueError("Smoke test produced no audio")
    print("Offline voice setup passed.")
    print("Set RTT_DATA=" + os.environ["RTT_DATA"] + " for later commands.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    build = sub.add_parser("bundle")
    build.add_argument("output", nargs="?", default="kokoro-offline.tar.gz")
    setup = sub.add_parser("install")
    setup.add_argument("archive")
    args = parser.parse_args()
    if args.command == "bundle":
        bundle(args.output)
    else:
        install(args.archive)


if __name__ == "__main__":
    main()
