#!/usr/bin/env bash
# Register an already-verified toolchain in the image's read-only tool cache,
# so actions/setup-node finds it offline instead of downloading it (CACHING.md
# layer 2, "Tool cache for setup-* actions").
#
# Nothing is downloaded here: the toolchain is one the fetch stage already
# verified (images/fetch-toolchains.sh) and copied to /opt/<name>. This only
# adds the layout @actions/tool-cache's find() looks for:
#
#   $RUNNER_TOOL_CACHE/<tool>/<x.y.z>/<arch>            -> /opt/<name>  (symlink)
#   $RUNNER_TOOL_CACHE/<tool>/<x.y.z>/<arch>.complete   (empty marker file)
#
# find() lists <tool>/*, keeps explicit semver names whose <arch> path and
# <arch>.complete both exist, and picks the highest one that satisfies the
# requested range. setup-node then puts <arch>/bin on PATH and fails unless
# `node --version` prints exactly v<x.y.z> (verifyNodeVersion: the version is
# the <x.y.z> directory's name). So the directory name must be the binary's
# real version; `add` refuses otherwise. (actions/setup-node v7.1.0, commit
# 949feb2413d6458794dcd2491c4babbbce0c15c1: dist/setup/index.js find,
# findAllVersions, _getCacheDirectory; src/distributions/base-distribution.ts
# and official_builds.ts setupNodeJs.)
#
# Everything is root's and not writable by the job, so a job can't plant a
# toolchain for a later step, and a requested version that isn't baked fails
# the setup step (tool-cache's cacheDir can't write here): fail closed, no
# silent download into the image.
#
# Usage (as root, at image build time):
#   toolcache.sh add <cache-root> <tool> <version> <docker-arch> <install-dir>
#     tool        node (the only one the image registers today)
#     version     x.y.z (no leading v)
#     docker-arch amd64 | arm64 (Docker's TARGETARCH; stored as x64 | arm64,
#                 Node's os.arch(), which setup-node uses)
#     install-dir absolute path of the verified install, e.g. /opt/node22
#   toolcache.sh verify <cache-root>
#     every entry is complete, matches its binary's version, and nothing under
#     the cache (or the installs it points at) is writable by group/other or
#     owned by anyone but root (SDRR_TOOLCACHE_OWNER overrides the uid, tests only).
# Tests: bash images/test-toolcache.sh

set -euo pipefail
shopt -s inherit_errexit

die() { printf 'toolcache: %s\n' "$*" >&2; exit 1; }

node_arch() { # docker arch -> Node's os.arch()
	case "$1" in amd64) echo x64 ;; arm64) echo arm64 ;; *) die "bad arch '$1' (amd64 or arm64)" ;; esac
}

# The version a tool binary reports, without the leading v.
tool_version() { # <tool> <install-dir>
	local out
	case "$1" in
		node) out="$("$2/bin/node" --version 2>/dev/null)" || die "$2/bin/node does not run" ;;
		*) die "unknown tool '$1' (only node)" ;;
	esac
	printf '%s\n' "${out#v}"
}

add() {
	local root="$1" tool="$2" version="$3" arch dir="$5" got entry
	arch="$(node_arch "$4")"
	[[ "$root" == /* && "$dir" == /* ]] || die "cache root and install dir must be absolute"
	[[ "$tool" =~ ^[a-z][a-z0-9-]*$ ]] || die "bad tool name '$tool'"
	[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "bad version '$version' (x.y.z, no v)"
	[ -d "$dir" ] && [ ! -L "$dir" ] || die "install dir $dir is not a directory"
	got="$(tool_version "$tool" "$dir")"
	[ "$got" = "$version" ] || die "$dir/bin/$tool is $got, not $version: setup-node would refuse it"
	entry="$root/$tool/$version/$arch"
	[ ! -e "$entry" ] && [ ! -L "$entry" ] || die "$entry already exists"
	install -d -m 0755 "$root/$tool/$version"
	ln -s "$dir" "$entry"
	install -m 0644 /dev/null "$entry.complete"
	echo "toolcache: $tool $version ($arch) -> $dir"
}

verify() {
	local root="$1" owner="${SDRR_TOOLCACHE_OWNER:-0}" n=0 entry rel tool version arch target got bad
	[ -d "$root" ] || die "no tool cache at $root"
	# Nothing the job could change, in the cache or the installs it points at.
	bad="$(find "$root" \( ! -user "$owner" -o \( ! -type l -perm /022 \) \) -print -quit)"
	[ -z "$bad" ] || die "$bad is writable by the job or not owned by uid $owner"
	while IFS= read -r entry; do
		rel="${entry#"$root"/}"
		IFS=/ read -r tool version arch <<< "$rel"
		[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "$entry: '$version' is not an explicit x.y.z (find() would skip it)"
		[[ "$arch" =~ ^(x64|arm64)$ ]] || die "$entry: arch '$arch' is not x64 or arm64"
		[ -f "$entry.complete" ] || die "$entry has no .complete marker (find() would skip it)"
		target="$(readlink -f "$entry")"
		[ -d "$target" ] || die "$entry points at nothing"
		bad="$(find "$target" \( ! -user "$owner" -o \( ! -type l -perm /022 \) \) -print -quit)"
		[ -z "$bad" ] || die "$bad (under $entry) is writable by the job or not owned by uid $owner"
		got="$(tool_version "$tool" "$target")"
		[ "$got" = "$version" ] || die "$entry runs $got, not $version: setup-node would refuse it"
		n=$((n + 1))
	done < <(find "$root" -mindepth 3 -maxdepth 3 ! -name '*.complete' | sort)
	[ "$n" -gt 0 ] || die "tool cache $root is empty"
	# No marker without its entry (a half-registered version).
	while IFS= read -r entry; do
		[ -e "${entry%.complete}" ] || die "$entry has no entry next to it"
	done < <(find "$root" -mindepth 3 -maxdepth 3 -name '*.complete')
	echo "toolcache: $n entries verified in $root"
}

main() {
	local cmd="${1:-}"; shift || true
	case "$cmd" in
		add) [ "$#" = 5 ] || die "usage: add <cache-root> <tool> <version> <amd64|arm64> <install-dir>"; add "$@" ;;
		verify) [ "$#" = 1 ] || die "usage: verify <cache-root>"; verify "$@" ;;
		*) die "usage: toolcache.sh add|verify ..." ;;
	esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
