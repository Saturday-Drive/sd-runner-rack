#!/usr/bin/env bash
# Keep the flavors on a current actions/runner (docs/ARCHITECTURE.md "Runner
# version lifecycle": GitHub stops sending jobs to a runner version 63 days
# after a newer one ships). Used by .github/workflows/images.yml (watch-runner).
#
#   update-runner.sh pick <releases.json> <now-epoch> [cooldown-days]
#       newest non-prerelease, non-draft release published at least
#       cooldown-days ago (default 14: new releases get two weeks before we
#       pin them). Prints the version without the "v", or nothing.
#   update-runner.sh current <flavors.json>
#       the version the flavors are on now.
#   update-runner.sh apply <version> <index-digest> <flavors.Dockerfile> <flavors.json>
#       rewrite the RUNNER_IMAGE pin and runnerVersion. The digest must be the
#       image INDEX digest (sha256:<64 hex>), resolved by the caller from
#       ghcr.io/actions/actions-runner:<version>.
#
# Plain bash + jq; edits are exact and verified afterwards (a failed match is
# an error, never a silent no-op).
set -euo pipefail
shopt -s inherit_errexit

die() { printf 'update-runner: %s\n' "$*" >&2; exit 1; }

pick() {
	local releases="$1" now="$2" cooldown="${3:-14}"
	[[ "$now" =~ ^[0-9]+$ ]] || die "now must be epoch seconds"
	jq -r --argjson now "$now" --argjson cd "$cooldown" '
		[ .[]
		  | select(.prerelease == false and .draft == false)
		  | select(.tag_name | test("^v[0-9]+\\.[0-9]+\\.[0-9]+$"))
		  | select((.published_at | fromdateiso8601) <= ($now - $cd * 86400))
		  | .tag_name | ltrimstr("v") ]
		| sort_by(split(".") | map(tonumber)) | last // empty' "$releases"
}

current() { jq -er '.runnerVersion' "$1"; }

apply() {
	local version="$1" digest="$2" dockerfile="$3" flavors="$4" tmp
	[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "bad version '$version'"
	[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "bad digest '$digest'"
	grep -qE '^ARG RUNNER_IMAGE=ghcr\.io/actions/actions-runner:[0-9.]+@sha256:[0-9a-f]{64}$' "$dockerfile" \
		|| die "no RUNNER_IMAGE pin line in $dockerfile"
	tmp="$(mktemp)"
	sed -E "s#^ARG RUNNER_IMAGE=ghcr\.io/actions/actions-runner:[0-9.]+@sha256:[0-9a-f]{64}\$#ARG RUNNER_IMAGE=ghcr.io/actions/actions-runner:${version}@${digest}#" "$dockerfile" > "$tmp"
	# The comment line above the pin names the version too.
	sed -E -i "s#^\# actions/runner v[0-9.]+ \([^)]*\),#\# actions/runner v${version} (pinned by images.yml watch-runner),#" "$tmp"
	grep -qxF "ARG RUNNER_IMAGE=ghcr.io/actions/actions-runner:${version}@${digest}" "$tmp" || { rm -f "$tmp"; die "pin not rewritten"; }
	cat "$tmp" > "$dockerfile"; rm -f "$tmp"
	tmp="$(mktemp)"
	jq --arg v "$version" '.runnerVersion = $v' "$flavors" > "$tmp"
	[ "$(jq -r .runnerVersion "$tmp")" = "$version" ] || { rm -f "$tmp"; die "runnerVersion not rewritten"; }
	cat "$tmp" > "$flavors"; rm -f "$tmp"
	echo "pinned actions/runner $version ($digest)"
}

main() {
	local cmd="${1:-}"; shift || true
	case "$cmd" in
		pick) [ "$#" -ge 2 ] || die "usage: pick <releases.json> <now-epoch> [cooldown-days]"; pick "$@" ;;
		current) [ "$#" = 1 ] || die "usage: current <flavors.json>"; current "$@" ;;
		apply) [ "$#" = 4 ] || die "usage: apply <version> <digest> <dockerfile> <flavors.json>"; apply "$@" ;;
		*) die "usage: update-runner.sh pick|current|apply ..." ;;
	esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
