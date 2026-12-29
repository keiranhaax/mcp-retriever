#!/usr/bin/env bash
# Runs the checks of .github/workflows/ci.yml on the checkout around the
# current directory: offline, on the Node version that is first on PATH.
# Ends with GATE PASSED, or with GATE NOT PASSED and exit code 1. Linux only.
set -euo pipefail

self=$(realpath "${BASH_SOURCE[0]}")
root=$(git rev-parse --show-toplevel)
cd "$root"

# The build replaces dist/, so never run under a live server.
for process in /proc/[0-9]*; do
  [[ "$(readlink "$process/cwd" 2>/dev/null)" == "$root" ]] || continue
  [[ "$(readlink "$process/exe" 2>/dev/null)" == */node* ]] || continue
  if tr '\0' ' ' 2>/dev/null <"$process/cmdline" | grep -qE 'dist/(guard|index)\.js'; then
    echo "GATE NOT PASSED: process ${process##*/} runs a server from $root. Use a worktree or a clone."
    exit 1
  fi
done

# One gate at a time, at low priority: the VPS also serves production.
exec 9>"/tmp/retriever-gate-$UID.lock"
if ! flock -n 9; then
  echo "Waiting for another gate to finish"
  flock 9
fi
renice -n 10 -p $$ >/dev/null

logs=$(mktemp -d "${TMPDIR:-/tmp}/retriever-gate-XXXXXX")
failed=0

check() {
  local name=$1 log="$logs/$1.log" started=$SECONDS
  shift
  if "$@" >"$log" 2>&1 9>&-; then
    printf 'ok      %-15s %3ss\n' "$name" "$((SECONDS - started))"
  else
    printf 'FAILED  %-15s %3ss  %s\n' "$name" "$((SECONDS - started))" "$log"
    failed=1
  fi
}

# Changes to tracked files, and the content of untracked ones.
fingerprint() {
  {
    git rev-parse HEAD
    git diff --binary HEAD
    git ls-files -z --others --exclude-standard | xargs -0r sha256sum 2>/dev/null || true
  } | sha256sum
}

changes=$(git status --porcelain | wc -l)
echo "Checkout: $root, $(git rev-parse --short HEAD), $changes changed files, Node $(node --version)"
before=$(fingerprint)

check format-lint-types ./node_modules/.bin/vp check
check tests ./node_modules/.bin/vp test
sed -nE 's/^ *(Tests .*)/        \1/p' "$logs/tests.log"
check build ./node_modules/.bin/vp pack
check discovery node src/server/fixtures/evolution-discovery/capture.mjs
check smoke node scripts/smoke-mcp.mjs
check tool-groups node scripts/smoke-tool-groups.mjs
check groups-http node scripts/smoke-group-http.mjs
check search-workflow node scripts/smoke-search-workflow.mjs
check p1b-fixtures node src/server/fixtures/evolution-p1b/smoke.mjs
check p2-fixtures node src/server/fixtures/evolution-p2/smoke.mjs
check shellcheck shellcheck start-server.sh brave-key-rotation.sh
check docker-launcher python3 -B -m unittest discover -s docker -p 'test_*.py'

while read -r script; do
  if ! grep -qF "$script" "$self"; then
    echo "NOT RUN  $script: ci.yml runs it, this gate does not"
    failed=1
  fi
done < <(grep -oE 'node [^ ]+\.mjs' .github/workflows/ci.yml)

if [[ "$(fingerprint)" != "$before" ]]; then
  echo "CHANGED  files changed during the run"
  failed=1
fi

if ((failed)); then
  echo "GATE NOT PASSED"
  exit 1
fi
echo "GATE PASSED"
