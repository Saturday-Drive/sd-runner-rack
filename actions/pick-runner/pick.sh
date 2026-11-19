#!/usr/bin/env bash
# pick-runner: choose rack or hosted for the next job (docs/USING-THE-RACK.md
# "Hosted fallback"). Runs on a GitHub-hosted runner only.
#
# Env (from action.yml inputs; never interpolated into code):
#   PICK_LABELS      JSON array of rack labels (must include self-hosted, sd-rack)
#   PICK_FALLBACK    JSON string or array of strings: a hosted runner (never self-hosted)
#   PICK_BROKER_URL  https base URL of the broker
#   PICK_TIMEOUT     seconds per HTTP call (1-60, default 10)
#   ACTIONS_ID_TOKEN_REQUEST_URL / _TOKEN  set by GitHub when the job has id-token: write
#
# Two kinds of failure, on purpose handled differently:
#   - The CALLER's inputs are wrong (bad labels, a self-hosted or malformed
#     fallback, a non-https broker URL): exit 1. A misconfigured workflow
#     should be fixed, not silently routed somewhere.
#   - The BROKER can't answer (no OIDC token, network error, timeout, any
#     non-200, a malformed or mismatched answer): pick the fallback and warn.
#     This fail-open path is availability only: it routes the job to a
#     GitHub-hosted runner, which is where it would run without the rack.
#     It never routes a job TO the rack; only a well-formed 200 with idle > 0
#     for exactly the requested labels does.
#
# The OIDC token is passed to curl on stdin (curl -K -), never on the command
# line (visible in the process list) and never written to disk. It is masked
# in the log first. Redirects are not followed (no -L), only https is allowed
# (--proto =https), and answers are capped at 64 KiB.
#
# Outputs (to $GITHUB_OUTPUT): runner=<compact JSON>, source=rack|hosted
# Tests: bash actions/pick-runner/test-pick-runner.sh
set -uo pipefail

AUDIENCE="sdrr-broker"
# The broker's label rule (packages/shared/src/api.ts `label`): lowercase, digits, dashes.
LABEL_RE='^[a-z0-9][a-z0-9-]{0,63}$'
# A hosted runner label (ubuntu-latest, ubuntu-24.04, ubuntu-latest-m, windows-2025, ...).
HOSTED_RE='^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$'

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
# including self-hosted and sd-rack (otherwise the "rack" answer would route
# the job to some other self-hosted runner, or GitHub would never match it).
labels_json="$(printf '%s' "${PICK_LABELS-}" | jq -ce --arg re "$LABEL_RE" '
	if type == "array" and length >= 1 and length <= 32
	   and all(.[]; type == "string" and test($re))
	   and (unique | length) == length
	   and index("self-hosted") != null and index("sd-rack") != null
	then . else error("bad") end' 2>/dev/null)" \
	|| die "labels must be a JSON array of 1-32 unique lowercase labels ([a-z0-9-]) that includes \"self-hosted\" and \"sd-rack\""

# Fallback: a JSON string or a non-empty array of strings, hosted labels only.
fallback_json="$(printf '%s' "${PICK_FALLBACK-}" | jq -ce --arg re "$HOSTED_RE" '
	(if type == "string" then [.] elif type == "array" then . else error("bad") end) as $l
	| if ($l | length) >= 1 and ($l | length) <= 16
	     and all($l[]; type == "string" and test($re) and (ascii_downcase != "self-hosted") and (ascii_downcase != "sd-rack"))
	  then . else error("bad") end' 2>/dev/null)" \
	|| die "fallback must be a JSON string or array of GitHub-hosted runner labels, never self-hosted or sd-rack (e.g. '\"ubuntu-latest\"')"

broker="${PICK_BROKER_URL-}"
broker="${broker%/}"
[[ "$broker" =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$ ]] \
	|| die "broker-url must be an https:// URL with no query, user or fragment (got a value that isn't)"

timeout="${PICK_TIMEOUT:-10}"
[[ "$timeout" =~ ^[0-9]{1,2}$ ]] && [ "$timeout" -ge 1 ] && [ "$timeout" -le 60 ] || die "timeout-seconds must be 1-60"

# ---------------------------------------------------------------- the broker (failures: fallback)

hosted() { # <why>
	warn "using the hosted fallback: $1"
	out runner "$fallback_json"
	out source hosted
	exit 0
}

if [ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] || [ -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ]; then
	hosted "no OIDC token available (the pick job needs permissions: id-token: write)"
fi

tmp="$(mktemp -d)" || hosted "no temp dir"
trap 'rm -rf "$tmp"' EXIT
chmod 700 "$tmp"

# curl_k <out file> <url> <header line> [extra curl args...]: one GET, header
# from stdin (curl -K -), prints the HTTP status ("000" on a network error).
curl_k() {
	local o="$1" url="$2" header="$3"; shift 3
	# The config line quotes the header; a value with a quote or backslash
	# would break out of it, so refuse those (tokens are base64url / JWT).
	case "$header" in *'"'* | *'\'* | *$'\n'* | *$'\r'*) echo 000; return ;; esac
	printf 'header = "%s"\n' "$header" | curl -K - -sS -o "$o" -w '%{http_code}' \
		--connect-timeout "$timeout" --max-time "$timeout" --max-filesize 65536 \
		--proto '=https' --proto-redir '=https' --max-redirs 0 \
		-H 'accept: application/json' "$@" "$url" 2>/dev/null || true
}

# 1. The OIDC token for our audience. The request URL comes from the runner
#    (GitHub's documented flow: GET it with "&audience=..." and the request
#    token as a bearer). It already has a query string.
code="$(curl_k "$tmp/tok" "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${AUDIENCE}" "Authorization: Bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}")"
[ "$code" = 200 ] || hosted "could not get an OIDC token (HTTP ${code:0:3})"
token="$(jq -er '.value | select(type == "string" and test("^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$"))' "$tmp/tok" 2>/dev/null)" \
	|| hosted "the OIDC token answer was malformed"
rm -f "$tmp/tok"
echo "::add-mask::$token"

# 2. GET /capacity?labels=a,b,c. Labels are already checked against the
#    broker's rule; --data-urlencode encodes them anyway.
labels_csv="$(printf '%s' "$labels_json" | jq -r 'join(",")')"
code="$(curl_k "$tmp/cap" "$broker/capacity" "Authorization: Bearer $token" -G --data-urlencode "labels=$labels_csv")"
unset token
case "$code" in
	200) ;;
	000) hosted "the broker did not answer in time (network error or timeout)" ;;
	*) hosted "the broker answered HTTP ${code:0:3}" ;;
esac

# The answer must be exactly {labels: <what we asked>, idle: <int 0..100000>}
# (packages/shared/src/api.ts capacityResponse).
idle="$(jq -er --argjson want "$labels_json" '
	if type == "object" and (.idle | type) == "number" and .idle == (.idle | floor)
	   and .idle >= 0 and .idle <= 100000 and .labels == $want
	then .idle else error("bad") end' "$tmp/cap" 2>/dev/null)" \
	|| hosted "the broker's answer was malformed or for other labels"

if [ "$idle" -gt 0 ]; then
	out runner "$labels_json"
	out source rack
else
	echo "pick-runner: no idle rack runner with these labels"
	out runner "$fallback_json"
	out source hosted
fi
