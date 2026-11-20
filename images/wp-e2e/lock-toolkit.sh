#!/usr/bin/env bash
# Write images/wp-e2e/toolkit.package-lock.json: the exact dependency tree the
# wp-e2e flavor installs for the E2E toolkit snapshot (wp/e2e/toolkit,
# docs/WP-TESTING.md 2.5). Run by a person after a toolkit sync PR changes
# wp/e2e/toolkit/package.json, then reviewed in the same PR; the image build
# only ever runs `npm ci --ignore-scripts` against the committed file.
#
#   bash images/wp-e2e/lock-toolkit.sh [--before YYYY-MM-DD] [--out <file>]
#
# Why a separate file: the snapshot is byte-for-byte the source repo
# (wp/e2e/sync.sh verify), and the source has no lockfile, so ours lives here,
# in the image build context that uses it. packages/mirrors/test/wp-e2e-flavor.test.ts
# fails CI when it no longer matches the snapshot's package.json.
#
# What it does: copies ONLY package.json to an empty temp dir (no toolkit code
# runs, and no install script: --package-lock-only resolves the tree without
# installing anything), resolves against the public npm registry with a clean
# npm config, and takes only versions published before --before (default 14
# days ago), so a release pulled for being malicious in its first days isn't
# locked in. npm records each tarball's sha512 `integrity`; `npm ci` checks
# every download against it (CACHING.md C9).
#
# Reviewing the diff: every changed `version`, `resolved` (must stay on
# registry.npmjs.org) and `hasInstallScript` entry. A NEW install-script
# package fails wp-e2e-flavor.test.ts until its EXPECTED_INSTALL_SCRIPTS list
# names it (none of them run: the image installs with --ignore-scripts).
set -euo pipefail
shopt -s inherit_errexit

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
PKG="$REPO/wp/e2e/toolkit/package.json"
OUT="$HERE/toolkit.package-lock.json"
REGISTRY="https://registry.npmjs.org/"
before="$(date -u -d '14 days ago' +%F)"

die() { printf 'lock-toolkit: %s\n' "$*" >&2; exit 1; }

while [ "$#" -gt 0 ]; do
	case "$1" in
		--before) [ "$#" -ge 2 ] || die "--before needs a date"; before="$2"; shift 2 ;;
		--out) [ "$#" -ge 2 ] || die "--out needs a file"; OUT="$2"; shift 2 ;;
		*) die "usage: lock-toolkit.sh [--before YYYY-MM-DD] [--out <file>]" ;;
	esac
done
[[ "$before" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || die "--before must be YYYY-MM-DD, got '$before'"
[ -f "$PKG" ] || die "no $PKG"
command -v npm >/dev/null || die "npm missing"

# On disk next to the output, not in /tmp (a small tmpfs on dev boxes).
tmp="$(mktemp -d -p "$(dirname "$OUT")" .lock-toolkit.XXXXXX)"
trap 'rm -rf "$tmp"' EXIT
cp "$PKG" "$tmp/package.json"
: > "$tmp/user.npmrc"; : > "$tmp/global.npmrc"
(
	cd "$tmp"
	# No user or global .npmrc (a private registry or auth must never reach
	# the lock), the public registry only.
	NPM_CONFIG_USERCONFIG="$tmp/user.npmrc" NPM_CONFIG_GLOBALCONFIG="$tmp/global.npmrc" \
		npm install --package-lock-only --ignore-scripts --no-audit --no-fund \
		--registry "$REGISTRY" --before "$before" >&2
)
cp "$tmp/package-lock.json" "$OUT"
echo "lock-toolkit: wrote $OUT (versions published before $before)" >&2
