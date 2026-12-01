#!/usr/bin/env bash
# Smoke-check a built CLI: it must exit 0 from --version and print the release
# version (surrounding whitespace is trimmed). Usage: release-cli-version-check.sh <expected-version> <cli-command...>
set -uo pipefail

if [[ $# -lt 2 ]]; then
  echo "Usage: release-cli-version-check.sh <expected-version> <cli-command...>" >&2
  exit 2
fi

expected="$1"
shift

output="$("$@" --version)"
rc=$?

trimmed="${output#"${output%%[![:space:]]*}"}"
trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"

if [[ $rc -ne 0 ]]; then
  echo "❌ Smoke check failed: the built CLI exited ${rc} on --version (printed '${trimmed}')."
  exit 1
fi

if [[ -z "$trimmed" ]]; then
  echo "❌ Smoke check failed: the built CLI printed no version."
  exit 1
fi

if [[ "$trimmed" != "$expected" ]]; then
  echo "❌ Smoke check failed: expected v${expected}, the built CLI printed '${trimmed}'."
  exit 1
fi

echo " ✓ Built CLI reports v${expected}"
