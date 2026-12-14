#!/usr/bin/env sh
# Build read-to-me.zip: the skill's runtime files under a top folder named
# after the skill, which is what skill uploads expect. Tests and Node tooling
# are left out.
#
#   tools/package-skill.sh [output.zip]    (default: dist/read-to-me.zip)
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
out=${1:-"$root/dist/read-to-me.zip"}
case $out in /*) ;; *) out="$PWD/$out" ;; esac

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

mkdir "$stage/read-to-me"
cd "$root"
cp -R SKILL.md README.md CHANGELOG.md GLOSSARY.md LICENSE scripts references \
  "$stage/read-to-me/"
find "$stage" -name __pycache__ -prune -exec rm -rf {} +
find "$stage" -name '*.pyc' -delete

mkdir -p "$(dirname "$out")"
rm -f "$out"
cd "$stage"
zip -qr "$out" read-to-me
echo "$out"
