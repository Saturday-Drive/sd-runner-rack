#!/usr/bin/env bash
# pick-runner: choose rack or hosted for the next job (docs/USING-THE-RACK.md
# "Hosted fallback"). Runs on a GitHub-hosted runner only.
#
# Env (from action.yml inputs; never interpolated into code):
#   PICK_LABELS      JSON array of rack labels (must include self-hosted and exactly one of sd-rack, sd-rack-small)
#   PICK_FALLBACK    JSON string or array of strings: GitHub-hosted labels only
#   PICK_TIMEOUT     seconds per HTTP call (1-60, default 10)
#   ACTIONS_ID_TOKEN_REQUEST_URL / _TOKEN  set by GitHub when the job has id-token: write
#
# The broker URL is NOT an input: it is read from config/rack.json
# (`broker_url`) in this action's own checkout, i.e. this repo at the commit
# the caller pinned. A caller, a repo variable or a job `env:` can't point
# the OIDC token at another host. Unpublished rack config (no broker_url):
# the fallback, without asking for a token.
#
# Two kinds of failure, on purpose handled differently:
#   - The CALLER's inputs are wrong (bad labels, a fallback that isn't a
#     GitHub-hosted label): exit 1. A misconfigured workflow should be fixed,
#     not silently routed somewhere.
#   - The BROKER can't answer (no rack config, no OIDC token, network error,
#     timeout, any non-200, a malformed or mismatched answer): pick the
#     fallback and warn. This fail-open path is availability only: it routes
#     the job to a GitHub-hosted runner, which is where it would run without
#     the rack. Only a well-formed 200 with idle > 0 for exactly the requested
#     labels routes a job to the rack.
#
# The OIDC token is passed to curl on stdin (curl -K -), never on a command
# line (visible in the process list), and every answer is held in memory,
# never written to disk. The token is masked in the log first. Redirects are
# not followed, only https is allowed (--proto =https), and answers are
# capped at 64 KiB.
#
# Outputs (to $GITHUB_OUTPUT): runner=<compact JSON>, source=rack|hosted
# Tests: bash actions/pick-runner/test-pick-runner.sh
set -uo pipefail

AUDIENCE="sdrr-broker"
# This repo's rack config, relative to this script (actions/pick-runner/pick.sh).
RACK_CONFIG="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)/config/rack.json"
# The broker's label rule (packages/shared/src/api.ts `label`): lowercase, digits, dashes.
LABEL_RE='^[a-z0-9][a-z0-9-]{0,63}$'
# GitHub-hosted runner labels only: ubuntu-*, windows-*, macos-* (ubuntu-latest,
# ubuntu-24.04, ubuntu-24.04-arm, windows-2025, macos-15, larger runners named
# ubuntu-latest-m, ...). GitHub matches runs-on labels against self-hosted
# runners too, even without "self-hosted", so a bare "linux" or "x64" could
# land on a self-hosted machine: refused.
HOSTED_RE='^(ubuntu|windows|macos)-[a-z0-9][a-z0-9._-]{0,60}$'
# The agent's rule for broker_url (packages/agent/src/config.ts).
BROKER_RE='^https://[a-z0-9.-]+(:[0-9]{1,5})?$'

die() {
	printf '::error title=sd-runner-rack pick-runner::%s\n' "$1"
	printf 'pick-runner: %s\n' "$1" >&2
	exit 1
}
warn() { printf '::warning title=sd-runner-rack pick-runner::%s\n' "$1"; }

out() { # <key> <value>
	if [ -n "${GITHUB_OUTPUT:-}" ]; then printf '%s=%s\n' "$1" "$2" >>"$GITHUB_OUTPUT"; fi
	printf 'pick-runner: %s=%s\n' "$1" "$2"
}

# ---------------------------------------------------------------- inputs (caller errors: exit 1)

command -v jq >/dev/null 2>&1 || die "jq is not available on this runner"
command -v curl >/dev/null 2>&1 || die "curl is not available on this runner"

# Labels: a JSON array of 1-32 unique strings, each matching the broker's rule,
# including self-hosted and exactly one rack label: sd-rack, or sd-rack-small
# for the low-memory machines (otherwise the "rack" answer would route the job
# to some other self-hosted runner, or GitHub would never match it: no
# machine carries both).
labels_json="$(printf '%s' "${PICK_LABELS-}" | jq -ce --arg re "$LABEL_RE" '
	if type == "array" and length >= 1 and length <= 32
	   and all(.[]; type == "string" and test($re))
	   and (unique | length) == length
	   and index("self-hosted") != null
	   and ([.[] | select(. == "sd-rack" or . == "sd-rack-small")] | length) == 1
	then . else error("bad") end' 2>/dev/null)" \
	|| die "labels must be a JSON array of 1-32 unique lowercase labels ([a-z0-9-]) that includes \"self-hosted\" and exactly one of \"sd-rack\" or \"sd-rack-small\""

# The flavor RAM floor (packages/shared/src/labels.ts FLAVOR_MIN_RAM_CLASS_GB):
# img-wp-e2e only exists on machines in the 8 GB RAM class or above, so a set
# that also asks for sd-rack-small or a smaller ram-<n>gb class can never be
# matched by any rack machine: a caller error, fixed in the workflow. (The
# broker's /capacity enforces the floor itself; this only says it early.)
printf '%s' "$labels_json" | jq -e 'index("img-wp-e2e") == null
	or ([.[] | select(. == "sd-rack-small" or . == "ram-1gb" or . == "ram-2gb" or . == "ram-4gb")] | length) == 0' >/dev/null 2>&1 \
	|| die "img-wp-e2e (browser E2E) runs only on machines in the 8 GB RAM class or above: drop sd-rack-small and any ram-1gb/ram-2gb/ram-4gb label (docs/USING-THE-RACK.md)"

# Fallback: a JSON string or a non-empty array of GitHub-hosted labels, none of
# them one of the rack labels.
fallback_json="$(printf '%s' "${PICK_FALLBACK-}" | jq -ce --arg re "$HOSTED_RE" --argjson rack "$labels_json" '
	(if type == "string" then [.] elif type == "array" then . else error("bad") end) as $l
	| if ($l | length) >= 1 and ($l | length) <= 16
	     and all($l[]; type == "string" and test($re) and (. as $x | $rack | index($x)) == null)
	  then . else error("bad") end' 2>/dev/null)" \
	|| die "fallback must be a JSON string or array of GitHub-hosted runner labels (ubuntu-*, windows-*, macos-*), none of them a rack label (e.g. '\"ubuntu-latest\"')"

timeout="${PICK_TIMEOUT:-10}"
[[ "$timeout" =~ ^[0-9]{1,2}$ ]] && [ "$timeout" -ge 1 ] && [ "$timeout" -le 60 ] || die "timeout-seconds must be 1-60"

# ---------------------------------------------------------------- the broker (failures: fallback)

hosted() { # <why>
	warn "using the hosted fallback: $1"
	out runner "$fallback_json"
	out source hosted
	exit 0
}

broker="$(jq -er --arg re "$BROKER_RE" '.broker_url | select(type == "string" and test($re))' "$RACK_CONFIG" 2>/dev/null)" \
	|| hosted "the rack configuration (config/rack.json) has no broker_url yet: the rack is not published"

if [ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] || [ -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ]; then
	hosted "no OIDC token available (the pick job needs permissions: id-token: write)"
fi

# get <url> <header line> [extra curl args...]: one GET, the header from
# stdin (curl -K -). Sets $code (HTTP status, "000" on a network error) and
# $body (held in memory only).
get() {
	local url="$1" header="$2" resp; shift 2
	code=000 body=""
	# The config line quotes the header; a value with a quote or backslash
	# would break out of it, so refuse those (tokens are base64url / JWT).
	case "$header" in *'"'* | *'\'* | *$'\n'* | *$'\r'*) return ;; esac
	resp="$(printf 'header = "%s"\n' "$header" | curl -K - -sS -o - -w '\n%{http_code}' \
		--connect-timeout "$timeout" --max-time "$timeout" --max-filesize 65536 \
		--proto '=https' --proto-redir '=https' --max-redirs 0 \
		-H 'accept: application/json' "$@" "$url" 2>/dev/null)" || { code=000; return; }
	code="${resp##*$'\n'}"
	body="${resp%$'\n'*}"
	[ "${#body}" -le 65536 ] || code=000
}

# 1. The OIDC token for our audience. The request URL comes from the runner
#    (GitHub's documented flow: GET it with "&audience=..." and the request
#    token as a bearer). It already has a query string.
get "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${AUDIENCE}" "Authorization: Bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}"
[ "$code" = 200 ] || hosted "could not get an OIDC token (HTTP ${code:0:3})"
token="$(printf '%s' "$body" | jq -er '.value | select(type == "string" and test("^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$"))' 2>/dev/null)" \
	|| hosted "the OIDC token answer was malformed"
body=""
echo "::add-mask::$token"

# 2. GET /capacity?labels=a,b,c. Labels are already checked against the
#    broker's rule; --data-urlencode encodes them anyway.
labels_csv="$(printf '%s' "$labels_json" | jq -r 'join(",")')"
get "$broker/capacity" "Authorization: Bearer $token" -G --data-urlencode "labels=$labels_csv"
unset token
case "$code" in
	200) ;;
	000) hosted "the broker did not answer in time (network error, timeout or an oversized answer)" ;;
	*) hosted "the broker answered HTTP ${code:0:3}" ;;
esac

# The answer must be exactly {labels: <what we asked>, idle: <int 0..100000>}
# (packages/shared/src/api.ts capacityResponse).
idle="$(printf '%s' "$body" | jq -er --argjson want "$labels_json" '
	if type == "object" and (.idle | type) == "number" and .idle == (.idle | floor)
	   and .idle >= 0 and .idle <= 100000 and .labels == $want
	then .idle else error("bad") end' 2>/dev/null)" \
	|| hosted "the broker's answer was malformed or for other labels"

if [ "$idle" -gt 0 ]; then
	out runner "$labels_json"
	out source rack
else
	echo "pick-runner: no idle rack runner with these labels"
	out runner "$fallback_json"
	out source hosted
fi
