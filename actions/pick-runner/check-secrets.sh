#!/usr/bin/env bash
# The secrets guard of pick-runner (docs/WP-TESTING.md 2.2, THREAT-MODEL rule 3).
#
# A rack workflow never references secrets.*, but a caller can still pass
# `secrets: inherit`, and then every org/repo secret is in the called
# workflow's secrets context. This check runs on the HOSTED pick job, which
# the rack job `needs:`, so the run fails before any rack runner is asked.
#
# Input: SDRR_SECRETS_JSON = the calling workflow's ${{ toJSON(secrets) }}.
# GitHub always puts `github_token` in that context (contexts reference:
# "is always included in the secrets context"), so the only accepted value
# is a JSON object whose one key is github_token. Anything else fails:
# another key, no key, an empty or malformed value, a non-object. Fail closed.
#
# Only key NAMES are ever printed, never values (GitHub masks secret values
# in logs too, but we don't rely on it).
#
# Tests: bash actions/pick-runner/test-pick-runner.sh
set -uo pipefail

fail() {
	printf '::error title=sd-runner-rack secrets guard::%s\n' "$1"
	printf 'pick-runner: refused: %s\n' "$1" >&2
	exit 1
}

command -v jq >/dev/null 2>&1 || fail "jq is not available on this runner (the check can't run, so the run stops)"

raw="${SDRR_SECRETS_JSON-}"
[ -n "$raw" ] || fail "secrets-json is empty: pass exactly toJSON(secrets) in a \${{ }} expression"

# jq -e: exit 0 only when the expression is true. A parse error exits non-zero.
if ! printf '%s' "$raw" | jq -e 'type == "object"' >/dev/null 2>&1; then
	fail "secrets-json is not a JSON object: pass exactly toJSON(secrets) in a \${{ }} expression"
fi
if printf '%s' "$raw" | jq -e 'keys == ["github_token"]' >/dev/null 2>&1; then
	echo "pick-runner: secrets guard passed (only github_token)"
	exit 0
fi
# Name the extra keys (names only), sorted, at most 20, sanitised to a safe charset.
extra="$(printf '%s' "$raw" | jq -r '[keys[] | select(. != "github_token")] | .[:20] | map(gsub("[^A-Za-z0-9_-]"; "?")) | join(", ")' 2>/dev/null)"
if [ -z "$extra" ]; then
	fail "the secrets context has no github_token key: pass exactly toJSON(secrets) in a \${{ }} expression"
fi
fail "secrets were passed to a workflow that may run on the rack: ${extra}. Rack workflows take no secrets (THREAT-MODEL rule 3); remove 'secrets: inherit' or the secrets: block from the caller."
