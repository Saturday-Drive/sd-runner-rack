#!/usr/bin/env bash
# The WordPress versions baked into the wp image flavor, pinned by our own
# SHA-256 (docs/WP-TESTING.md 2.5; the pin file is images/wp/versions.txt).
#
#   wp-pins.sh check   <versions.txt>
#       offline: the pin file is well-formed (exactly the three roles, full
#       hashes, a full commit SHA, no duplicates). Every other command runs
#       this first.
#   wp-pins.sh fetch   <versions.txt> <out-dir>
#       build time (the `fetch` stage of images/flavors.Dockerfile): for each
#       row, download the core archive and the wordpress-develop tarball,
#       refuse unless each matches its pinned SHA-256 (and core its pinned
#       SHA-1), refuse any archive member that isn't a plain file or directory
#       under the archive's one top directory, check that both trees say they
#       are <version> (wp-includes/version.php), then unpack
#         <out>/<version>/core/            WordPress itself
#         <out>/<version>/tests/includes/  tests/phpunit/includes
#         <out>/<version>/tests/data/      tests/phpunit/data
#       and write <out>/versions ("<role> <version>" per line).
#   wp-pins.sh pin     <versions.txt> <role> <version> [<develop-commit>]
#       run by a PERSON at pin time (network): download the core archive,
#       compute its SHA-256 and SHA-1, refuse unless wordpress.org's published
#       SHA-1 and MD5 (<url>.sha1, <url>.md5) agree, resolve the
#       wordpress-develop tag <version> to its commit (GitHub API) unless one
#       is given, download that tarball, check both trees' version.php, then
#       rewrite that one row (verified afterwards). A refusal changes nothing.
#   wp-pins.sh verify  <versions.txt>
#       a reviewer's check: re-download every row and compare (writes nothing).
#   wp-pins.sh suggest
#       the newest release of the two newest branches, from
#       api.wordpress.org/core/version-check/1.7 (minimum stays a decision).
#
# wordpress.org publishes only MD5 and SHA-1 for release archives, and no
# signature we can check (WP-TESTING 2.5): our SHA-256 is the control.
# Never runs install-wp-tests.sh. Never pipes a download into a shell.
#
# Download bases can be overridden for tests (file:// works with curl):
#   SDRR_WP_CORE_DIST     default https://wordpress.org
#   SDRR_WP_DEVELOP_DIST  default https://codeload.github.com/WordPress/wordpress-develop/tar.gz
#   SDRR_WP_DEVELOP_API   default https://api.github.com/repos/WordPress/wordpress-develop/commits
#   SDRR_WP_VERSION_API   default https://api.wordpress.org/core/version-check/1.7/
set -euo pipefail
shopt -s inherit_errexit

CORE_DIST="${SDRR_WP_CORE_DIST:-https://wordpress.org}"
DEVELOP_DIST="${SDRR_WP_DEVELOP_DIST:-https://codeload.github.com/WordPress/wordpress-develop/tar.gz}"
DEVELOP_API="${SDRR_WP_DEVELOP_API:-https://api.github.com/repos/WordPress/wordpress-develop/commits}"
VERSION_API="${SDRR_WP_VERSION_API:-https://api.wordpress.org/core/version-check/1.7/}"
ROLES=(latest previous minimum)

die() { printf 'wp-pins: %s\n' "$*" >&2; exit 1; }

# HTTPS only (also on redirects); file:// only when a test overrides a base.
fetch() {
	local url="$1" out="$2"
	case "$url" in
		https://*) curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 --retry 3 -o "$out" "$url" ;;
		file://*) curl -fsSL -o "$out" "$url" ;;
		*) die "refusing non-HTTPS URL: $url" ;;
	esac
}

sha256_of() { sha256sum "$1" | cut -d' ' -f1; }
sha1_of() { sha1sum "$1" | cut -d' ' -f1; }
md5_of() { md5sum "$1" | cut -d' ' -f1; }

# The data rows of a pin file: comments and blank lines dropped.
rows() { grep -vE '^[[:space:]]*(#|$)' "$1" || true; }

# check <file>: every row well-formed, exactly one row per role, in order.
check() {
	local f="$1" n=0 seen="" role version c256 c1 commit d256 extra
	[ -f "$f" ] || die "no pin file $f"
	while read -r role version c256 c1 commit d256 extra; do
		[ -z "${extra:-}" ] || die "$f: too many columns in the $role row"
		[ "$role" = "${ROLES[$n]:-}" ] || die "$f: row $((n + 1)) must be role ${ROLES[$n]:-<none: only ${#ROLES[@]} rows>}, got '$role'"
		[[ "$version" =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ ]] || die "$f: $role: version '$version' isn't x.y or x.y.z"
		[[ "$c256" =~ ^[0-9a-f]{64}$ ]] || die "$f: $role: core_sha256 must be 64 lowercase hex"
		[[ "$c1" =~ ^[0-9a-f]{40}$ ]] || die "$f: $role: core_sha1 must be 40 lowercase hex"
		[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || die "$f: $role: develop_commit must be a full 40-hex commit SHA"
		[[ "$d256" =~ ^[0-9a-f]{64}$ ]] || die "$f: $role: develop_sha256 must be 64 lowercase hex"
		case " $seen " in *" $version "*) die "$f: version $version is pinned twice" ;; esac
		seen="$seen $version"; n=$((n + 1))
	done < <(rows "$f")
	[ "$n" = "${#ROLES[@]}" ] || die "$f: expected ${#ROLES[@]} rows (${ROLES[*]}), found $n"
}

# Refuse an archive unless every member is a plain file or directory under
# exactly <top>/, with no '..' component (prints nothing on success).
members_ok() {
	local tarball="$1" top="$2" listing
	listing="$(tar -tvzf "$tarball")" || die "$tarball: not a readable gzip tar"
	if awk '{ t = substr($1, 1, 1); if (t != "-" && t != "d") { print; exit 1 } }' <<< "$listing" >/dev/null; then :; else
		die "$tarball: holds a member that isn't a plain file or directory (link, device, fifo)"
	fi
	local names; names="$(tar -tzf "$tarball")"
	if grep -vE "^${top//./\\.}/" <<< "$names" | grep -q .; then die "$tarball: a member lies outside $top/"; fi
	if grep -qE '(^|/)\.\.(/|$)' <<< "$names"; then die "$tarball: a member has a '..' component"; fi
}

# The $wp_version a version.php declares.
wp_version_in() { sed -nE "s/^\\\$wp_version = '([^']+)';$/\\1/p" "$1"; }

# Download and verify one row's two archives into <work>; prints nothing.
get_core() { # <version> <sha256> <sha1> <work>
	local v="$1" want256="$2" want1="$3" w="$4" got
	fetch "$CORE_DIST/wordpress-$v.tar.gz" "$w/core.tar.gz"
	got="$(sha256_of "$w/core.tar.gz")"
	[ "$got" = "$want256" ] || die "wordpress-$v.tar.gz: SHA-256 $got, pinned $want256: refusing"
	got="$(sha1_of "$w/core.tar.gz")"
	[ "$got" = "$want1" ] || die "wordpress-$v.tar.gz: SHA-1 $got, pinned $want1: refusing"
	members_ok "$w/core.tar.gz" wordpress
}
get_develop() { # <version> <commit> <sha256> <work>
	local v="$1" commit="$2" want="$3" w="$4" got
	fetch "$DEVELOP_DIST/$commit" "$w/develop.tar.gz"
	got="$(sha256_of "$w/develop.tar.gz")"
	[ "$got" = "$want" ] || die "wordpress-develop@$commit: SHA-256 $got, pinned $want: refusing"
	members_ok "$w/develop.tar.gz" "wordpress-develop-$commit"
	mkdir -p "$w/dv"
	tar -xzf "$w/develop.tar.gz" -C "$w/dv" --no-same-owner "wordpress-develop-$commit/src/wp-includes/version.php" \
		|| die "wordpress-develop@$commit: no src/wp-includes/version.php"
	# wordpress-develop's tags say "<version>-src" (the build drops the suffix).
	got="$(wp_version_in "$w/dv/wordpress-develop-$commit/src/wp-includes/version.php")"
	[ "$got" = "$v-src" ] || die "wordpress-develop@$commit is WordPress '$got', not $v: wrong commit"
}

fetch_all() {
	local f="$1" out="$2" role v c256 c1 commit d256 w
	check "$f"
	mkdir -p "$out"
	[ -z "$(ls -A "$out")" ] || die "$out must be empty"
	while read -r role v c256 c1 commit d256; do
		w="$(mktemp -d -p "$TMPROOT")"
		get_core "$v" "$c256" "$c1" "$w"
		get_develop "$v" "$commit" "$d256" "$w"
		mkdir -p "$out/$v/core" "$out/$v/tests"
		tar -xzf "$w/core.tar.gz" -C "$out/$v/core" --strip-components=1 --no-same-owner
		[ "$(wp_version_in "$out/$v/core/wp-includes/version.php")" = "$v" ] || die "wordpress-$v.tar.gz doesn't say it is $v"
		tar -xzf "$w/develop.tar.gz" -C "$out/$v/tests" --strip-components=3 --no-same-owner \
			"wordpress-develop-$commit/tests/phpunit/includes" "wordpress-develop-$commit/tests/phpunit/data" \
			|| die "wordpress-develop@$commit: no tests/phpunit/includes or data"
		[ -f "$out/$v/tests/includes/bootstrap.php" ] || die "wordpress-develop@$commit: no tests/phpunit/includes/bootstrap.php"
		printf '%s %s %s\n' "$role" "$v" "$commit" >> "$out/versions"
		rm -rf "$w"
		echo "verified WordPress $v ($role): core sha256 $c256, tests from wordpress-develop@$commit"
	done < <(rows "$f")
}

verify_all() {
	local f="$1" role v c256 c1 commit d256 w
	check "$f"
	while read -r role v c256 c1 commit d256; do
		w="$(mktemp -d -p "$TMPROOT")"
		get_core "$v" "$c256" "$c1" "$w"
		get_develop "$v" "$commit" "$d256" "$w"
		rm -rf "$w"
		echo "OK $role $v"
	done < <(rows "$f")
}

pin() {
	local f="$1" role="$2" v="$3" commit="${4:-}" w c256 c1 md5 pub d256 tmp line
	check "$f"
	case " ${ROLES[*]} " in *" $role "*) ;; *) die "role must be one of: ${ROLES[*]}" ;; esac
	[[ "$v" =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ ]] || die "version '$v' isn't x.y or x.y.z"
	if rows "$f" | awk -v r="$role" -v v="$v" '$1 != r && $2 == v { found = 1 } END { exit !found }'; then
		die "$v is already pinned under another role"
	fi
	w="$(mktemp -d -p "$TMPROOT")"
	fetch "$CORE_DIST/wordpress-$v.tar.gz" "$w/core.tar.gz"
	c256="$(sha256_of "$w/core.tar.gz")" c1="$(sha1_of "$w/core.tar.gz")" md5="$(md5_of "$w/core.tar.gz")"
	# wordpress.org's own checksums: a transport check, from the same origin.
	fetch "$CORE_DIST/wordpress-$v.tar.gz.sha1" "$w/sha1"
	pub="$(tr -d '[:space:]' < "$w/sha1")"
	[ "$pub" = "$c1" ] || die "wordpress-$v.tar.gz: SHA-1 $c1, wordpress.org publishes '${pub:0:40}': refusing"
	fetch "$CORE_DIST/wordpress-$v.tar.gz.md5" "$w/md5"
	pub="$(tr -d '[:space:]' < "$w/md5")"
	[ "$pub" = "$md5" ] || die "wordpress-$v.tar.gz: MD5 $md5, wordpress.org publishes '${pub:0:32}': refusing"
	members_ok "$w/core.tar.gz" wordpress
	mkdir -p "$w/c"; tar -xzf "$w/core.tar.gz" -C "$w/c" --no-same-owner wordpress/wp-includes/version.php
	[ "$(wp_version_in "$w/c/wordpress/wp-includes/version.php")" = "$v" ] || die "wordpress-$v.tar.gz doesn't say it is $v"
	if [ -z "$commit" ]; then
		fetch "$DEVELOP_API/$v" "$w/commit.json"
		commit="$(jq -r '.sha // empty' "$w/commit.json")"
	fi
	[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || die "wordpress-develop commit for $v must be a full 40-hex SHA (got '${commit:0:60}')"
	fetch "$DEVELOP_DIST/$commit" "$w/develop.tar.gz"
	d256="$(sha256_of "$w/develop.tar.gz")"
	get_develop "$v" "$commit" "$d256" "$w"
	line="$(printf '%-8s %-6s %s %s %s %s' "$role" "$v" "$c256" "$c1" "$commit" "$d256")"
	tmp="$(mktemp -p "$TMPROOT")"
	awk -v r="$role" -v l="$line" '!/^[[:space:]]*(#|$)/ && $1 == r { print l; next } { print }' "$f" > "$tmp"
	( check "$tmp" ) || { rm -f "$tmp"; die "the rewritten pin file doesn't check (this is a bug)"; }
	[ "$(rows "$tmp" | awk -v r="$role" '$1 == r')" = "$line" ] || { rm -f "$tmp"; die "row not rewritten (this is a bug)"; }
	cat "$tmp" > "$f"; rm -f "$tmp"
	echo "pinned $role WordPress $v: core sha256 $c256 (published SHA-1 and MD5 match), wordpress-develop@$commit sha256 $d256"
	echo "Update the date and source note at the top of $f, then open a reviewed PR."
}

suggest() {
	local w; w="$(mktemp -d -p "$TMPROOT")"
	fetch "$VERSION_API" "$w/v.json"
	# The newest release of each branch, newest branch first.
	jq -r '[.offers[].version] | unique | map(select(test("^[0-9]+\\.[0-9]+(\\.[0-9]+)?$")))
		| group_by(split(".")[0:2] | join("."))
		| map(max_by(split(".") | map(tonumber)))
		| sort_by(split(".")[0:2] | map(tonumber)) | reverse | .[0:2]
		| "latest " + .[0], "previous " + .[1]' "$w/v.json"
}

main() {
	# Every temp file lives here and goes on any exit, refusals included.
	TMPROOT="$(mktemp -d)"; trap 'rm -rf "$TMPROOT"' EXIT
	local cmd="${1:-}"; shift || true
	case "$cmd" in
		check) [ "$#" = 1 ] || die "usage: check <versions.txt>"; check "$1"; echo "ok" ;;
		fetch) [ "$#" = 2 ] || die "usage: fetch <versions.txt> <out-dir>"; fetch_all "$@" ;;
		verify) [ "$#" = 1 ] || die "usage: verify <versions.txt>"; verify_all "$1" ;;
		pin) [ "$#" -ge 3 ] && [ "$#" -le 4 ] || die "usage: pin <versions.txt> <role> <version> [<develop-commit>]"; pin "$@" ;;
		suggest) [ "$#" = 0 ] || die "usage: suggest"; suggest ;;
		*) die "usage: wp-pins.sh check|fetch|verify|pin|suggest ..." ;;
	esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
