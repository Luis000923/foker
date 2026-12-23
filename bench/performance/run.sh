#!/bin/sh
# Before/after report of the safe fixes, produced by the tool on a disposable copy. Run after "pnpm build".
set -eu
here=$(cd "$(dirname "$0")" && pwd)
cli="$here/../../packages/cli/dist/bin.js"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R "$here/app/." "$work"
cd "$work"
git init -q
git add -A
git -c user.name=bench -c user.email=bench@example.invalid -c commit.gpgsign=false commit -qm base
node "$cli" optimize --baseline >/dev/null || true
node "$cli" optimize --fix || true
