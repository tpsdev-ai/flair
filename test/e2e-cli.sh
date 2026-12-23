#!/usr/bin/env bash
# E2E CLI test — verifies CLI commands work against a running Flair instance.
set -euo pipefail

FLAIR_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# The shipped package bin runs Node ("#!/usr/bin/env node"), so run the built CLI
# under Node here too to match the shipped runtime.
FLAIR=(node "${FLAIR_DIR}/dist/cli.js")

AGENT_ID="e2e-test-$$"
PORT="${FLAIR_PORT:-9926}"
ADMIN_PASS="${FLAIR_ADMIN_PASS:-admin123}"
export FLAIR_URL="http://localhost:${PORT}"

# retry_until <description> <check_fn> <cmd...>
#
# Runs <cmd...> and hands its captured output to <check_fn> as $1, retrying
# on failure. This absorbs eventual-consistency lag between a write and its
# read-visibility in live Harper (indexing/commit lag) — a single immediate
# read after a write is a race, not a guarantee, no matter how long a fixed
# `sleep` before it is. Passes as soon as check_fn succeeds; only fails once
# every attempt is exhausted, dumping the last output for debugging.
#
# Output is captured into a variable rather than piped into the checker
# (e.g. `echo "$out" | grep -q ...`) on purpose: grep -q exits the instant it
# finds a match, closing its end of the pipe while the producer may still be
# writing — the shell then delivers SIGPIPE to the writer ("write error:
# Broken pipe"). Capturing to a variable first and testing that removes the
# concurrent pipe entirely.
#
# Tunable via RETRY_ATTEMPTS (default 10) / RETRY_DELAY seconds (default 1).
retry_until() {
  local description="$1"; shift
  local check_fn="$1"; shift
  local attempts="${RETRY_ATTEMPTS:-10}"
  local delay="${RETRY_DELAY:-1}"
  local output="" attempt
  for ((attempt = 1; attempt <= attempts; attempt++)); do
    if output="$("$@" 2>&1)" && "$check_fn" "$output"; then
      echo "$output"
      echo "PASS: ${description} (attempt ${attempt}/${attempts})"
      return 0
    fi
    [ "$attempt" -lt "$attempts" ] && sleep "$delay"
  done
  echo "FAIL: ${description} — condition not met after ${attempts} attempts (${delay}s apart)"
  echo "--- last output ---"
  echo "$output"
  echo "--- end output ---"
  return 1
}

contains_quick_brown_fox() {
  grep -q "quick brown fox" <<< "$1"
}

echo "=== E2E CLI Test ==="

# Wait for Harper
for i in $(seq 1 60); do
  if curl -sf -u "admin:${ADMIN_PASS}" "http://localhost:${PORT}/Health" > /dev/null 2>&1; then
    echo "Harper ready (${i}s)"
    break
  fi
  [ "$i" -eq 60 ] && { echo "FAIL: Harper not ready"; docker logs harper-flair 2>&1 | tail -10; exit 1; }
  sleep 1
done

echo "--- embedding readiness ---"
# flair#3052: a test Harper's FIRST embedding can exceed the provider's own
# ~20 s bound and answer 503 memory_provider_timeout (nothing written), so this
# wait runs before the first write. Elapsed time and a hard attempt cap
# (MAX_READINESS_ATTEMPTS) govern its retries and acceptance (a client-side
# policy: an in-flight request or sleep can settle later), and, on success
# (readiness confirmed and its cleanup done), records its duration in the job's
# step summary when GITHUB_STEP_SUMMARY is set to a non-empty path.
FLAIR_ADMIN_PASS="$ADMIN_PASS" node "${FLAIR_DIR}/scripts/ci/embedding-readiness.mjs" \
  --base-url "http://localhost:${PORT}" \
  --label "Integration Tests (E2E CLI)" \
  --deadline-ms "${EMBEDDING_READY_DEADLINE_MS:-180000}"
echo "PASS: embedding readiness"
if [[ -n "${FLAIR_E2E_CONTAINER:-}" ]]; then
  # The job fetches the model before it starts the container, which reads it through
  # FLAIR_MODELS_DIR. A copy under ROOTPATH is the container's own download, and then
  # this wait depends on how fast Hugging Face answers.
  model="$(docker exec "$FLAIR_E2E_CONTAINER" sh -c \
    'if ls "${ROOTPATH:?}"/models/*.gguf* >/dev/null 2>&1; then echo own; else echo fetched; fi')"
  if [[ "$model" != fetched ]]; then
    echo "FAIL: the container downloaded its own embedding model"
    exit 1
  fi
  echo "PASS: the container reads the fetched model"
fi

echo "--- status ---"
"${FLAIR[@]}" status
echo "PASS: status"

echo "--- agent add ---"
# Listener proof needs Harper's process namespace. Keep the signing key there.
if [[ -n "${FLAIR_E2E_CONTAINER:-}" ]]; then
  container_home="$(docker exec "$FLAIR_E2E_CONTAINER" mktemp -d)"
  trap 'docker exec "$FLAIR_E2E_CONTAINER" rm -rf -- "$container_home"' EXIT
  FLAIR=(docker exec --env HOME="$container_home" --env FLAIR_URL="http://127.0.0.1:$PORT"
    --env HDB_ADMIN_PASSWORD= --env FLAIR_ADMIN_PASS= --env FLAIR_TOKEN=
    "$FLAIR_E2E_CONTAINER" node /flair/dist/cli.js)
else
  HOME="$(mktemp -d)"
  export HOME
  trap 'rm -rf -- "$HOME"' EXIT
fi
"${FLAIR[@]}" agent add "$AGENT_ID" --name "E2E Bot" --admin-pass "$ADMIN_PASS" --port "$PORT"
unset FLAIR_ADMIN_PASS HDB_ADMIN_PASSWORD FLAIR_TOKEN
echo "PASS: agent add"

echo "--- memory add ---"
"${FLAIR[@]}" memory add --agent "$AGENT_ID" --content "The quick brown fox jumps over the lazy dog"
echo "PASS: memory add"

echo "--- memory list ---"
retry_until "memory list (content found)" contains_quick_brown_fox \
  "${FLAIR[@]}" memory list --agent "$AGENT_ID"

echo "--- memory search ---"
retry_until "memory search (content found)" contains_quick_brown_fox \
  "${FLAIR[@]}" memory search --agent "$AGENT_ID" --q "animals jumping"

echo "=== E2E CLI Test PASSED ==="
