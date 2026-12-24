#!/bin/sh
# Before/after report of the fixes, produced by the tool on a disposable copy. Run after "pnpm build".
set -eu
here=$(cd "$(dirname "$0")" && pwd)
cli="$here/../../packages/cli/dist/bin.js"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R "$here/app/." "$work"
cd "$work"
commit() {
  git add -A -- . ':!.foker'
  git -c user.name=bench -c user.email=bench@example.invalid -c commit.gpgsign=false commit -qm "$1"
}
git init -q
commit base
node "$cli" optimize --baseline >/dev/null || true
echo '$ foker optimize --fix'
node "$cli" optimize --fix >/dev/null || true
git diff --stat -- . ':!.foker'
commit safe
echo
echo '$ foker optimize --fix --only PERF-SEO-007 --only PERF-SEO-005 --only PERF-INF-003 --only PERF-DEP-001'
node "$cli" optimize --fix --only PERF-SEO-007 --only PERF-SEO-005 --only PERF-INF-003 --only PERF-DEP-001 || true
