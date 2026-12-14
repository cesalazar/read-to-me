"""Embed the standard skill ZIP in a standalone Python generator."""
import argparse
import base64
import hashlib
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("skill_zip", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    data = args.skill_zip.read_bytes()
    template = Path(__file__).with_name("chatgpt-generator.py.in")
    source = template.read_text(encoding="utf-8")
    source = source.replace("__SKILL_ZIP__", base64.b64encode(data).decode())
    source = source.replace("__SKILL_SHA256__", hashlib.sha256(data).hexdigest())
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(source, encoding="utf-8")


if __name__ == "__main__":
    main()
