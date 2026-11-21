#!/usr/bin/env bash
# The WordPress versions baked into the wp image flavor, pinned by our own
# SHA-256 (docs/WP-TESTING.md 2.5; the pin file is images/wp/versions.txt).
#
# A pin file has one row per role, in this order: latest, previous, minimum;
# then zero or more `golden` rows (newest first, at most MAX_GOLDEN): the
# exact versions the Ninja Forms golden E2E matrix pins
# (Saturday-Drive/nf-workflows templates/golden/e2e-matrix.json) that no
# role already bakes. Every version is pinned once.
#
#   wp-pins.sh check   <versions.txt>
#       offline: the pin file is well-formed (the three roles in order, then
#       the golden rows, full hashes, a full commit SHA, no duplicates).
#       Every other pin-file command runs this first.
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
#       and write <out>/versions ("<role> <version> <commit>" per line).
#   wp-pins.sh pin     <versions.txt> <role|golden> <version> [<develop-commit>]
#       run by a PERSON at pin time (network): download the core archive,
#       compute its SHA-256 and SHA-1, refuse unless wordpress.org's published
#       SHA-1 and MD5 (<url>.sha1, <url>.md5) agree, resolve the
#       wordpress-develop tag <version> to its commit (GitHub API) unless one
#       is given, download that tarball, check both trees' version.php, then
#       rewrite that one row (verified afterwards). `golden` adds a golden
#       row, or re-pins one, and keeps them newest first. A refusal changes
#       nothing.
#   wp-pins.sh unpin   <versions.txt> <version>
#       offline: remove one golden row (never a role row: re-pin a role).
#   wp-pins.sh verify  <versions.txt>
#       a reviewer's check: re-download every row and compare (writes nothing).
#   wp-pins.sh suggest [<versions.txt>] [--golden <e2e-matrix.json>]
#       what to bake, on stdout as "<role> <version>" lines: the newest
#       release of the two newest branches from
#       api.wordpress.org/core/version-check/1.7 (latest, previous); with
#       <versions.txt>, its minimum (that stays a decision); with --golden, a
#       copy of the golden matrix the PERSON fetched (this script never
#       fetches from nf-workflows), one `golden` line per exact version its
#       `matrix.include[].wpVersion` pins that isn't already latest, previous
#       or minimum (`current` is latest). Only "current" and
#       "WordPress/WordPress#x.y[.z]" are understood: anything else, or a
#       file that isn't that JSON, is refused. On stderr: wordpress.org's
#       status of each version (api.wordpress.org/core/stable-check/1.0:
#       latest, outdated or insecure) and, with <versions.txt>, the
#       unpin/pin commands that would get there. Writes nothing.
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
#   SDRR_WP_STABLE_API    default https://api.wordpress.org/core/stable-check/1.0/
set -euo pipefail
shopt -s inherit_errexit
export LC_ALL=C

CORE_DIST="${SDRR_WP_CORE_DIST:-https://wordpress.org}"
DEVELOP_DIST="${SDRR_WP_DEVELOP_DIST:-https://codeload.github.com/WordPress/wordpress-develop/tar.gz}"
DEVELOP_API="${SDRR_WP_DEVELOP_API:-https://api.github.com/repos/WordPress/wordpress-develop/commits}"
VERSION_API="${SDRR_WP_VERSION_API:-https://api.wordpress.org/core/version-check/1.7/}"
STABLE_API="${SDRR_WP_STABLE_API:-https://api.wordpress.org/core/stable-check/1.0/}"
ROLES=(latest previous minimum)
# Each golden version is 104 to 138 MB unpacked (core, test library,
# database); a patch release sharing most files with a baked one adds only
# 10 to 15 MB once linked (link_identical; WP-TESTING 2.5), one that shares
# little up to about 110 MB. The matrix pins two today. The cap means a
# matrix gone wrong can't balloon the image until someone raises it here,
# by review.
MAX_GOLDEN=4
VERSION_RE='^[0-9]+\.[0-9]+(\.[0-9]+)?$'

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

# newer <a> <b>: version a sorts after version b (x.y is x.y.0).
newer() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -n 1)" = "$1" ]; }

# check <file>: every row well-formed, exactly one row per role, in order,
# then at most MAX_GOLDEN golden rows, newest first; no version twice.
check() {
	local f="$1" n=0 g=0 seen="" last_golden="" role version c256 c1 commit d256 extra
	[ -f "$f" ] || die "no pin file $f"
	while read -r role version c256 c1 commit d256 extra; do
		[ -z "${extra:-}" ] || die "$f: too many columns in the $role row"
		if [ "$n" -lt "${#ROLES[@]}" ]; then
			[ "$role" = "${ROLES[$n]}" ] || die "$f: row $((n + 1)) must be role ${ROLES[$n]}, got '$role'"
		else
			[ "$role" = golden ] || die "$f: row $((n + 1)) must be a golden row (after the ${#ROLES[@]} rows ${ROLES[*]}), got '$role'"
		fi
		[[ "$version" =~ $VERSION_RE ]] || die "$f: $role: version '$version' isn't x.y or x.y.z"
		[[ "$c256" =~ ^[0-9a-f]{64}$ ]] || die "$f: $role: core_sha256 must be 64 lowercase hex"
		[[ "$c1" =~ ^[0-9a-f]{40}$ ]] || die "$f: $role: core_sha1 must be 40 lowercase hex"
		[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || die "$f: $role: develop_commit must be a full 40-hex commit SHA"
		[[ "$d256" =~ ^[0-9a-f]{64}$ ]] || die "$f: $role: develop_sha256 must be 64 lowercase hex"
		case " $seen " in *" $version "*) die "$f: version $version is pinned twice" ;; esac
		if [ "$role" = golden ]; then
			g=$((g + 1))
			[ "$g" -le "$MAX_GOLDEN" ] || die "$f: more than $MAX_GOLDEN golden rows (MAX_GOLDEN in wp-pins.sh)"
			[ -z "$last_golden" ] || newer "$last_golden" "$version" || die "$f: golden rows must be newest first ($last_golden, then $version)"
			last_golden="$version"
		fi
		seen="$seen $version"; n=$((n + 1))
	done < <(rows "$f")
	[ "$n" -ge "${#ROLES[@]}" ] || die "$f: expected ${#ROLES[@]} rows (${ROLES[*]}) before any golden row, found $n"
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
	link_identical "$out"
}

# link_identical <out>: hard-link every file that is byte-for-byte identical
# (same SHA-256), with the same mode, to its first copy across the unpacked
# versions. Patch releases share most of their files (7.0.4 and 7.0.9: 86 of
# 99 MiB), and a hard link is stored once in the image layer (BuildKit's COPY
# keeps hard links). Safe because nothing writes to these files after this:
# the image makes them root's and read-only (images/flavors.Dockerfile), the
# build only adds new files next to them, and a job copies the core it uses
# to its scratch first (wp-test-setup).
link_identical() {
	local out="$1" path hash mode size key line n=0 saved=0
	local -A modes=() hashes=() first=()
	while IFS=$'\t' read -r -d '' mode size path; do modes["$path"]="$mode $size"; done \
		< <(find "$out" -mindepth 2 -type f -links 1 -printf '%m\t%s\t%p\0')
	[ "${#modes[@]}" -gt 0 ] || return 0
	while IFS= read -r -d '' line; do
		hash="${line%%  *}"; path="${line#*  }"
		[[ "$hash" =~ ^[0-9a-f]{64}$ ]] || die "link_identical: unreadable sha256sum line"
		hashes["$path"]="$hash"
	done < <(printf '%s\0' "${!modes[@]}" | xargs -0 -r sha256sum -z --)
	while IFS= read -r -d '' path; do
		key="${hashes[$path]} ${modes[$path]}"
		if [ -n "${first[$key]:-}" ]; then
			ln -f -- "${first[$key]}" "$path"
			n=$((n + 1)); saved=$((saved + ${modes[$path]#* }))
		else
			first["$key"]="$path"
		fi
	done < <(printf '%s\0' "${!modes[@]}" | sort -z)
	echo "linked $n identical files across versions ($((saved / 1048576)) MiB stored once)"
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
	case " ${ROLES[*]} golden " in *" $role "*) ;; *) die "role must be one of: ${ROLES[*]} golden" ;; esac
	[[ "$v" =~ $VERSION_RE ]] || die "version '$v' isn't x.y or x.y.z"
	if rows "$f" | awk -v r="$role" -v v="$v" '$1 != r && $2 == v { found = 1 } END { exit !found }'; then
		die "$v is already pinned under another role"
	fi
	# A new golden row past the cap is refused before any download.
	if [ "$role" = golden ] && ! rows "$f" | awk -v v="$v" '$1 == "golden" && $2 == v { found = 1 } END { exit !found }' \
		&& [ "$(rows "$f" | awk '$1 == "golden"' | wc -l)" -ge "$MAX_GOLDEN" ]; then
		die "already $MAX_GOLDEN golden rows (MAX_GOLDEN in wp-pins.sh): unpin one first"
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
	if [ "$role" = golden ]; then
		# Every line but the golden rows stays where it is; the golden rows
		# (this version's replaced or added) follow, newest first.
		{
			awk '!/^[[:space:]]*(#|$)/ && $1 == "golden" { next } { print }' "$f"
			{ rows "$f" | awk -v v="$v" '$1 == "golden" && $2 != v'; printf '%s\n' "$line"; } | sort -k2,2Vr
		} > "$tmp"
	else
		awk -v r="$role" -v l="$line" '!/^[[:space:]]*(#|$)/ && $1 == r { print l; next } { print }' "$f" > "$tmp"
	fi
	( check "$tmp" ) || { rm -f "$tmp"; die "the rewritten pin file doesn't check (this is a bug)"; }
	[ "$(rows "$tmp" | awk -v r="$role" -v v="$v" '$1 == r && (r != "golden" || $2 == v)')" = "$line" ] || { rm -f "$tmp"; die "row not rewritten (this is a bug)"; }
	cat "$tmp" > "$f"; rm -f "$tmp"
	echo "pinned $role WordPress $v: core sha256 $c256 (published SHA-1 and MD5 match), wordpress-develop@$commit sha256 $d256"
	echo "Update the date and source note at the top of $f, then open a reviewed PR."
}

unpin() {
	local f="$1" v="$2" r tmp
	check "$f"
	[[ "$v" =~ $VERSION_RE ]] || die "version '$v' isn't x.y or x.y.z"
	r="$(rows "$f" | awk -v v="$v" '$2 == v { print $1 }')"
	[ -n "$r" ] || die "WordPress $v isn't pinned in $f"
	[ "$r" = golden ] || die "WordPress $v is the $r pin, not a golden one: unpin removes golden rows only (re-pin $r instead)"
	tmp="$(mktemp -p "$TMPROOT")"
	awk -v v="$v" '!/^[[:space:]]*(#|$)/ && $1 == "golden" && $2 == v { next } { print }' "$f" > "$tmp"
	( check "$tmp" ) || { rm -f "$tmp"; die "the rewritten pin file doesn't check (this is a bug)"; }
	cat "$tmp" > "$f"; rm -f "$tmp"
	echo "unpinned golden WordPress $v. Update the note at the top of $f, then open a reviewed PR."
}

# golden_versions <e2e-matrix.json>: the exact WordPress versions the golden
# E2E matrix pins, one per line, unique, newest first. A file the person
# fetched; it is data: only "current" (= latest, so no line) and
# "WordPress/WordPress#x.y[.z]" are understood, and anything else is refused.
golden_versions() {
	local m="$1" vals val v
	[ -f "$m" ] || die "no matrix file $m"
	# Exactly one JSON document (jq reads several in a row, and every later
	# check would only judge the last one).
	[ "$(jq -s length "$m" 2>/dev/null)" = 1 ] || die "$m: not valid JSON (want exactly one JSON document)"
	jq -e '(.matrix.include | type) == "array" and (.matrix.include | length) > 0' "$m" >/dev/null 2>&1 \
		|| die "$m: no non-empty .matrix.include list (want nf-workflows templates/golden/e2e-matrix.json)"
	# Each value as JSON (-c), so a control character or quote in it stays
	# escaped in an error message.
	vals="$(jq -c '.matrix.include[] | .wpVersion' "$m")"
	while IFS= read -r val; do
		case "$val" in
			'"current"') ;;
			'"WordPress/WordPress#'*'"')
				v="${val#\"WordPress/WordPress#}"; v="${v%\"}"
				[[ "$v" =~ $VERSION_RE ]] || die "$m: wpVersion ${val:0:80} isn't WordPress/WordPress#x.y or #x.y.z"
				printf '%s\n' "$v" ;;
			*) die "$m: unknown wpVersion form ${val:0:80} (understood: \"current\" and \"WordPress/WordPress#x.y.z\")" ;;
		esac
	done <<< "$vals" | sort -urV
}

suggest() {
	local pins="" matrix="" w golden="" latest previous minimum="" v line status
	while [ "$#" -gt 0 ]; do
		case "$1" in
			--golden) [ "$#" -ge 2 ] || die "--golden needs a file"; matrix="$2"; shift ;;
			-*) die "unknown option $1" ;;
			*) [ -z "$pins" ] || die "usage: suggest [<versions.txt>] [--golden <e2e-matrix.json>]"; pins="$1" ;;
		esac
		shift
	done
	# Both inputs are checked before any download.
	[ -z "$pins" ] || check "$pins"
	[ -z "$matrix" ] || golden="$(golden_versions "$matrix")"
	w="$(mktemp -d -p "$TMPROOT")"
	fetch "$VERSION_API" "$w/v.json"
	# The newest release of each branch, newest branch first.
	{ read -r latest; read -r previous; } < <(jq -r '[.offers[].version] | unique | map(select(test("^[0-9]+\\.[0-9]+(\\.[0-9]+)?$")))
		| group_by(split(".")[0:2] | join("."))
		| map(max_by(split(".") | map(tonumber)))
		| sort_by(split(".")[0:2] | map(tonumber)) | reverse | .[0:2] | .[]' "$w/v.json")
	[[ "${latest:-}" =~ $VERSION_RE ]] && [[ "${previous:-}" =~ $VERSION_RE ]] || die "$VERSION_API: no two release branches in its offers"
	[ -z "$pins" ] || minimum="$(rows "$pins" | awk '$1 == "minimum" { print $2 }')"
	{
		echo "latest $latest"
		echo "previous $previous"
		[ -z "$minimum" ] || echo "minimum $minimum"
		# A golden version a role already bakes needs no row of its own.
		while IFS= read -r v; do
			[ -n "$v" ] || continue
			case " $latest $previous $minimum " in *" $v "*) continue ;; esac
			echo "golden $v"
		done <<< "$golden"
	} > "$w/suggested"
	cat "$w/suggested"
	if [ "$(awk '$1 == "golden"' "$w/suggested" | wc -l)" -gt "$MAX_GOLDEN" ]; then
		echo "note: more than $MAX_GOLDEN golden versions: pin will refuse past MAX_GOLDEN (raise it by review, mind the image size)" >&2
	fi
	# wordpress.org's view of each version. An old patch release is
	# "insecure" there: fine as a test target, never served beyond the job's own loopback
	# (WP-TESTING 2.5).
	fetch "$STABLE_API" "$w/stable.json"
	jq -e 'type == "object"' "$w/stable.json" >/dev/null 2>&1 || die "$STABLE_API: not a JSON object"
	while read -r _ v; do
		status="$(jq -r --arg v "$v" '.[$v] // "unknown" | tostring' "$w/stable.json")"
		[[ "$status" =~ ^(latest|outdated|insecure)$ ]] || status="unknown (not a release wordpress.org lists)"
		echo "wordpress.org: $v is $status" >&2
	done < "$w/suggested"
	[ -n "$pins" ] || return 0
	# The commands from the pin file to the suggestion: unpins first (so a
	# version can move from golden to a role), then roles, then golden pins.
	{
		rows "$pins" | awk '$1 == "golden" { print $2 }' | while read -r v; do
			grep -qxF "golden $v" "$w/suggested" || echo "bash images/wp-pins.sh unpin $pins $v"
		done
		while read -r line v; do
			case "$line" in
				golden) rows "$pins" | awk -v v="$v" '$1 == "golden" && $2 == v { found = 1 } END { exit !found }' \
					|| echo "bash images/wp-pins.sh pin $pins golden $v" ;;
				*) [ "$(rows "$pins" | awk -v r="$line" '$1 == r { print $2 }')" = "$v" ] || echo "bash images/wp-pins.sh pin $pins $line $v" ;;
			esac
		done < <(awk '$1 != "golden"' "$w/suggested"; awk '$1 == "golden"' "$w/suggested")
	} > "$w/plan"
	if [ -s "$w/plan" ]; then { echo "to get there:"; sed 's/^/  /' "$w/plan"; } >&2
	else echo "$pins already matches" >&2; fi
}

main() {
	# Every temp file lives here and goes on any exit, refusals included.
	TMPROOT="$(mktemp -d)"; trap 'rm -rf "$TMPROOT"' EXIT
	local cmd="${1:-}"; shift || true
	case "$cmd" in
		check) [ "$#" = 1 ] || die "usage: check <versions.txt>"; check "$1"; echo "ok" ;;
		fetch) [ "$#" = 2 ] || die "usage: fetch <versions.txt> <out-dir>"; fetch_all "$@" ;;
		verify) [ "$#" = 1 ] || die "usage: verify <versions.txt>"; verify_all "$1" ;;
		pin) [ "$#" -ge 3 ] && [ "$#" -le 4 ] || die "usage: pin <versions.txt> <role|golden> <version> [<develop-commit>]"; pin "$@" ;;
		unpin) [ "$#" = 2 ] || die "usage: unpin <versions.txt> <version>"; unpin "$@" ;;
		suggest) suggest "$@" ;;
		*) die "usage: wp-pins.sh check|fetch|verify|pin|unpin|suggest ..." ;;
	esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
