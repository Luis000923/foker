#!/usr/bin/env bash
# Publishes the verified tarballs in a registry of this runner only (127.0.0.1) and installs the beta from it.
set -euo pipefail
tarballs=$1; port=4877; V=0.1.6-beta.4.1; url=http://127.0.0.1:$port/
work=$(mktemp -d); [ "${RUNNER_OS:-}" = Windows ] && work=$(cygpath -m "$work")
say() { echo "::notice title=$RUNNER_OS-$RUNNER_ARCH::$*"; }
mkdir -p "$work/reg/app"; cd "$work/reg"
cat > config.yaml <<Y
storage: ./storage
max_body_size: 100mb
uplinks: { npmjs: { url: https://registry.npmjs.org/ } }
packages:
  '@foker/*': { access: \$all, publish: \$all }
  '**': { access: \$all, proxy: npmjs }
log: { type: stdout, format: pretty, level: warn }
Y
(cd app && echo '{"private":true}' > package.json && npm install --ignore-scripts --no-audit --no-fund "verdaccio@$VERDACCIO" >/dev/null)
node app/node_modules/verdaccio/bin/verdaccio --config config.yaml --listen 127.0.0.1:$port > out.log 2>&1 &
server=$!; trap 'kill $server 2>/dev/null || true' EXIT
for _ in $(seq 60); do curl -sf "$url-/ping" >/dev/null && break; sleep 1; done
printf 'registry=%s\n//127.0.0.1:%s/:_authToken=local\n' "$url" "$port" > "$work/npmrc"
# "file:" tells npm that it is a file; a bare "D:/..." would be read as something else.
for f in "$tarballs"/*.tgz; do npm publish "file:$f" --tag beta --access public --userconfig "$work/npmrc" --registry "$url" >/dev/null 2>"$work/pub.log" || { cat "$work/pub.log"; exit 1; }; done
say "published $(ls "$tarballs"/*.tgz | wc -l) verified tarballs in the registry of the runner"

git config --global user.name t; git config --global user.email t@example.invalid; git config --global core.autocrlf false
mkdir "$work/app"; cd "$work/app"; git init -q
printf 'registry=%s\n' "$url" > .npmrc; printf 'node_modules/\n' > .gitignore
echo '{"name":"beta-check","version":"1.0.0","private":true,"type":"module","scripts":{"test":"node --test"}}' > package.json
mkdir src; echo 'export const total = (a, b) => a + b;' > src/total.js
printf '<?php\n$n = $_GET["n"] ?? "";\necho "hola " . htmlspecialchars($n);\n' > index.php
git add -A; git commit -qm base
npx --yes @foker/install@beta --host claude-code
F() { node node_modules/@foker/cli/dist/bin.js "$@"; }
[ "$(F --version)" = $V ]; say "installed and runs: $(F --version)"
# What npm installed is what was published: the lockfile holds the sha512 of each tarball.
node - "$tarballs" <<'JS'
const { createHash } = require('node:crypto'); const { readFileSync, existsSync } = require('node:fs');
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages; let n = 0, native = '';
for (const [path, p] of Object.entries(lock)) {
  const name = path.replace(/^.*node_modules\//, ''); if (!name.startsWith('@foker/') || !existsSync(path)) continue;
  const file = `${process.argv[2]}/${name.slice(1).replace('/', '-')}-${p.version}.tgz`;
  const sum = `sha512-${createHash('sha512').update(readFileSync(file)).digest('base64')}`;
  if (sum !== p.integrity) throw new Error(`${name}: ${p.integrity} is not ${sum}`);
  n++; if (/core-/.test(name)) native = name;
}
if (!native) throw new Error('no native package installed');
console.log(`::notice title=${process.env.RUNNER_OS}-${process.env.RUNNER_ARCH}::${n} installed packages match the verified tarballs; native: ${native}`);
JS
F doctor; F sync --check; F map > /dev/null; F context "add two numbers" --budget 1000 > /dev/null; say "doctor, sync --check, map and context: ok"
git add -A; git commit -qm foker
F autofoker --tasks "Build the api; Build the web" >/dev/null; F autofoker checkpoint >/dev/null; F autofoker pause U01 >/dev/null
code=0; F autofoker unpause U01 </dev/null || code=$?; [ $code = 6 ]; say "resuming a pause without a person is refused (exit 6)"
last=$(ls .foker/autofoker/checkpoints/*.json | tail -1); printf '{"tru' > "$last"
F autofoker checkpoint >/dev/null; F autofoker --resume --json | grep -q '"resumed":true'; say "a damaged checkpoint is skipped and the run resumes"
f=$(git ls-files .claude/skills | head -1); echo "text of a person" >> AGENTS.md; F sync; grep -q "text of a person" AGENTS.md; say "sync keeps the text of a person ($f present)"
git add -A; git commit -qm tasks
F migrate "PHP a Laravel" >/dev/null; git add -A; git commit -qm plan
F migrate --start >/dev/null; ws=$(git worktree list --porcelain | sed -n 's/^worktree //p' | tail -1); bin="$work/app/node_modules/@foker/cli/dist/bin.js"
cd "$ws"; echo one > note.txt; node "$bin" migrate --checkpoint one >/dev/null; echo two > note.txt
id=$(node "$bin" migrate --status | grep -oE 'CP-[0-9]+' | tail -1); node "$bin" migrate --restore "$id" >/dev/null
[ "$(cat note.txt)" = one ]; node "$bin" migrate --rollback >/dev/null; [ -f note.txt ]; cd "$work/app"; git diff --quiet HEAD -- index.php
say "migration: start, checkpoint, restore and rollback ok; the original did not change"
npx --yes @foker/install@beta uninstall; [ ! -e .mcp.json ]; say "uninstall: ok"
