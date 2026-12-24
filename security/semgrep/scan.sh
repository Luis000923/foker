#!/bin/sh
# SAST with the rules of this directory. It uses no account, no remote rules and no metrics.
#   security/semgrep/scan.sh [OUTPUT_DIR]        BASE_SHA=<commit> also checks what changed since that commit
set -eu
cd "$(dirname "$0")/../.."
rules=security/semgrep
out=${1:-target/semgrep}
mkdir -p "$out"
SEMGREP_SETTINGS_FILE=$(mktemp -d)/settings.yml
export SEMGREP_SETTINGS_FILE SEMGREP_SEND_METRICS=off SEMGREP_ENABLE_VERSION_CHECK=0

echo '== 1. Every rule finds its samples and accepts the correct code'
# The samples are kept as text, so no other tool reads them as code of Foker.
samples=$(mktemp -d)
cp "$rules"/*.yml "$samples"
cp "$rules/samples/typescript.ts.txt" "$samples/typescript.ts"
cp "$rules/samples/rust.rs.txt" "$samples/rust.rs"
sample_token="ghp_$(printf 'A%.0s' $(seq 36))"
sed "s/@GITHUB_TOKEN_SAMPLE@/$sample_token/" "$rules/samples/repository.yml.txt" > "$samples/repository.test.yml"
semgrep scan --test --config "$samples" "$samples"

scan() {
  semgrep scan --config "$rules" --error --exclude "$rules/samples" --exclude '*.test.ts' --exclude 'packages/*/test' \
    --exclude bench/migrations --exclude spec "$@" .
}
echo '== 2. The whole repository: an ERROR fails'
scan --severity ERROR --text --sarif-output "$out/full.sarif" --json-output "$out/full.json"

if [ -n "${BASE_SHA:-}" ]; then
  echo '== 3. What the change adds: a WARNING fails too'
  scan --baseline-commit "$BASE_SHA" --text --sarif-output "$out/diff.sarif" --json-output "$out/diff.json"
fi
