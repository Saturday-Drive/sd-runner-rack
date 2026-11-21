#!/usr/bin/env bash
# The WordPress.org plugins baked into the wp-e2e image flavor, pinned by our
# own SHA-256 (docs/WP-TESTING.md 2.5, docs/E2E-ADDONS.md; the pin file is
# images/wp-e2e/plugins.txt). Today: Ninja Forms core (every add-on's E2E
# run needs it in the site) and MailPoet (only the mailpoet add-on, opt-in).
#
# A pin file has one row per plugin: `<slug> <version> <zip-sha256>`, at
# most MAX_PLUGINS rows, every slug once, and always a `ninja-forms` row
# (rack-e2e.yml installs it for every add-on).
#
#   plugin-pins.sh check   <plugins.txt>
#       offline: the pin file is well-formed. Every other command runs it first.
#   plugin-pins.sh fetch   <plugins.txt> <out-dir>
#       build time (the `fetch-wp-plugins` stage of images/flavors.Dockerfile):
#       for each row download downloads.wordpress.org/plugin/<slug>.<version>.zip,
#       refuse unless it matches the pinned SHA-256, refuse any member that
#       isn't a plain file or directory under <slug>/ (links, '..' or '.'
#       components, absolute paths, backslashes, control characters,
#       duplicates, set-id modes, non-Unix entries), unpack it to
#       <out>/<slug>/, refuse unless <slug>/<slug>.php says `Version: <version>`,
#       and write <out>/versions ("<slug> <version>" per line).
#   plugin-pins.sh pin     <plugins.txt> <slug> <version>
#       run by a PERSON at pin time (network): download the zip, compute its
#       SHA-256, run the member checks, unpack it, check the version header,
#       then cross-check EVERY unpacked file against wordpress.org's per-file
#       checksums (downloads.wordpress.org/plugin-checksums/<slug>/<version>.json:
#       the same set of files, each with the SHA-256 listed there), and only
#       then add or rewrite that one row (verified afterwards). A refusal
#       changes nothing.
#   plugin-pins.sh verify  <plugins.txt>
#       a reviewer's check: every row re-downloaded, its SHA-256, members,
#       version header and per-file checksums checked again (writes nothing).
#   plugin-pins.sh suggest <plugins.txt>
#       the newest release of each pinned plugin (api.wordpress.org/plugins/info/1.2),
#       and the pin command for each one that moved. Writes nothing. A pin
#       that follows something else on purpose (MailPoet: the version the
#       mailpoet add-on's .wp-env.override.json asks for) is a reviewer's
#       call, not this script's.
#
# wordpress.org publishes no signature and no checksum for a plugin zip
# itself: our SHA-256 is the control; the per-file checksums (same origin)
# are a transport and build cross-check at pin time. Hosted E2E runs use
# whatever "latest" is (the toolkit's wp-env path); the rack moves only by a
# reviewed PR that ran `pin` (docs/E2E-ADDONS.md "Bumping a baked plugin").
# Never pipes a download into a shell; never runs plugin code.
#
# Download bases can be overridden for tests (file:// works with curl):
#   SDRR_WP_PLUGIN_DIST       default https://downloads.wordpress.org/plugin
#   SDRR_WP_PLUGIN_CHECKSUMS  default https://downloads.wordpress.org/plugin-checksums
#   SDRR_WP_PLUGIN_API        default https://api.wordpress.org/plugins/info/1.2/
set -euo pipefail
shopt -s inherit_errexit
export LC_ALL=C

DIST="${SDRR_WP_PLUGIN_DIST:-https://downloads.wordpress.org/plugin}"
CHECKSUMS="${SDRR_WP_PLUGIN_CHECKSUMS:-https://downloads.wordpress.org/plugin-checksums}"
API="${SDRR_WP_PLUGIN_API:-https://api.wordpress.org/plugins/info/1.2/}"
# Ninja Forms core is about 39 MB unpacked, MailPoet 5.17.2 about 34 MB. The
# cap means a pin file gone wrong can't balloon the image until someone
# raises it here, by review.
MAX_PLUGINS=4
SLUG_RE='^[a-z0-9][a-z0-9-]{0,63}$'
VERSION_RE='^[0-9]+(\.[0-9]+){1,3}$'

die() { printf 'plugin-pins: %s\n' "$*" >&2; exit 1; }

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

# The data rows of a pin file: comments and blank lines dropped.
rows() { grep -vE '^[[:space:]]*(#|$)' "$1" || true; }

check() {
	local f="$1" n=0 seen="" slug version sha extra
	[ -f "$f" ] || die "no pin file $f"
	while read -r slug version sha extra; do
		[ -z "${extra:-}" ] || die "$f: too many columns in the $slug row"
		[[ "$slug" =~ $SLUG_RE ]] || die "$f: slug '$slug' must be a-z, 0-9 and - (a wordpress.org plugin slug)"
		[[ "$version" =~ $VERSION_RE ]] || die "$f: $slug: version '$version' isn't x.y[.z[.w]]"
		[[ "${sha:-}" =~ ^[0-9a-f]{64}$ ]] || die "$f: $slug: zip_sha256 must be 64 lowercase hex"
		case " $seen " in *" $slug "*) die "$f: $slug is pinned twice" ;; esac
		seen="$seen $slug"; n=$((n + 1))
		[ "$n" -le "$MAX_PLUGINS" ] || die "$f: more than $MAX_PLUGINS plugins (MAX_PLUGINS in plugin-pins.sh)"
	done < <(rows "$f")
	case " $seen " in *" ninja-forms "*) ;; *) die "$f: no ninja-forms row (rack-e2e.yml installs Ninja Forms core for every add-on)" ;; esac
}

# zip_members_ok <zip> <slug>: refuse the archive unless every member is a
# plain file or directory under exactly <slug>/ (prints nothing on success).
zip_members_ok() {
	local z="$1" slug="$2" names listing entries n_names n_entries
	names="$(unzip -Z -1 "$z" 2>/dev/null)" || die "$z: not a readable zip"
	[ -n "$names" ] || die "$z: empty archive"
	# unzip lists a control character as ^X (and drops it when unpacking), so a
	# caret is refused too: a listed name is then exactly the name unpacked.
	if grep -q '[[:cntrl:]^]' <<< "$names"; then die "$z: a member name holds a control character (or a ^, how unzip shows one)"; fi
	if grep -qF '\' <<< "$names"; then die "$z: a member name holds a backslash"; fi
	if grep -q '^/' <<< "$names"; then die "$z: a member has an absolute path"; fi
	if grep -qE '(^|/)\.\.?(/|$)' <<< "$names"; then die "$z: a member has a '..' or '.' component"; fi
	if grep -vqE "^${slug}/" <<< "$names"; then die "$z: a member lies outside $slug/"; fi
	if [ -n "$(sort <<< "$names" | uniq -d | head -n 1)" ]; then die "$z: a member name appears twice"; fi
	# The long listing: one line per member (version field like 3.0), mode
	# string first, the host system third. A name with a newline in it makes
	# the counts differ.
	listing="$(unzip -Z "$z")" || die "$z: not a readable zip"
	entries="$(awk 'NF >= 9 && $2 ~ /^[0-9]+\.[0-9]+$/' <<< "$listing")"
	n_names="$(wc -l <<< "$names")"; n_entries="$(wc -l <<< "$entries")"
	[ "$n_names" = "$n_entries" ] || die "$z: $n_names names but $n_entries listed members (a name with a newline?)"
	if ! awk '$3 != "unx" { exit 1 }' <<< "$entries"; then die "$z: a member wasn't stored with Unix modes (can't check its type)"; fi
	if ! awk '{ t = substr($1, 1, 1); if (t != "-" && t != "d") exit 1 }' <<< "$entries"; then
		die "$z: holds a member that isn't a plain file or directory (link, device, fifo)"
	fi
	if awk '$1 ~ /[sStT]/ { found = 1 } END { exit !found }' <<< "$entries"; then die "$z: a member has a set-id or sticky mode"; fi
}

# version_ok <unpacked dir> <slug> <version>: the plugin's main file says it is <version>.
version_ok() {
	local d="$1" slug="$2" v="$3" main="$1/$2/$2.php"
	[ -f "$main" ] || die "$slug.$v.zip: no $slug/$slug.php (the plugin's main file)"
	grep -qE "^[[:space:]/*#@]*Version:[[:space:]]*${v//./\\.}[[:space:]]*$" "$main" || die "$slug.$v.zip: $slug/$slug.php doesn't say Version: $v"
}

# unpack <zip> <slug> <version> <new dir>: the member checks, then unzip
# into a new, empty dir, then what landed must be exactly the listed plain
# files (nothing renamed, nothing else) and the version header right.
unpack() {
	local z="$1" slug="$2" v="$3" d="$4"
	zip_members_ok "$z" "$slug"
	mkdir "$d"
	unzip -qq -n "$z" -d "$d" || die "$slug.$v.zip: unzip failed"
	[ -z "$(find "$d" -mindepth 1 ! -type f ! -type d -print -quit)" ] || die "$slug.$v.zip: unpacked something that isn't a plain file or directory"
	cmp -s <(unzip -Z -1 "$z" | grep -v '/$' | sort) <(cd "$d" && find . -type f -printf '%P\n' | sort) \
		|| die "$slug.$v.zip: the unpacked files aren't exactly the listed members"
	version_ok "$d" "$slug" "$v"
}

# get_zip <slug> <version> <work>: download, unpack to <work>/x and check one zip; prints its SHA-256.
get_zip() {
	local slug="$1" v="$2" w="$3"
	fetch "$DIST/$slug.$v.zip" "$w/plugin.zip"
	unpack "$w/plugin.zip" "$slug" "$v" "$w/x"
	sha256_of "$w/plugin.zip"
}

# cross_check <unpacked dir> <slug> <version> <work>: every unpacked file is
# exactly what wordpress.org's per-file checksums list for that release:
# the same set of paths, each with that SHA-256.
cross_check() {
	local d="$1" slug="$2" v="$3" w="$4" n
	fetch "$CHECKSUMS/$slug/$v.json" "$w/checksums.json"
	[ "$(jq -s length "$w/checksums.json" 2>/dev/null)" = 1 ] || die "$slug $v checksums: not one JSON document"
	jq -e --arg s "$slug" --arg v "$v" '.plugin == $s and .version == $v and (.files | type) == "object" and (.files | length) > 0' "$w/checksums.json" >/dev/null \
		|| die "$slug $v checksums: not wordpress.org's per-file checksums for $slug $v"
	jq -e '[.files | to_entries[] | (.key | test("^[^\\n\\r\\\\]+$")) and (.value.sha256 | type) == "string" and (.value.sha256 | test("^[0-9a-f]{64}$"))] | all' "$w/checksums.json" >/dev/null \
		|| die "$slug $v checksums: a path or SHA-256 entry isn't one plain value"
	jq -r '.files | to_entries[] | "\(.value.sha256)  \(.key)"' "$w/checksums.json" | sort > "$w/want"
	( cd "$d/$slug" && find . -type f -printf '%P\0' | xargs -0 -r sha256sum -- ) | sort > "$w/got"
	if ! cmp -s "$w/want" "$w/got"; then
		n="$(comm -3 "$w/want" "$w/got" | wc -l)"
		{
			echo "plugin-pins: $slug $v: the unpacked files don't match wordpress.org's per-file checksums ($n lines differ; < listed there, > in the zip):"
			comm -3 "$w/want" "$w/got" | head -n 8 | sed -e 's/^\t/  > /' -e 't' -e 's/^/  < /'
		} >&2
		exit 1
	fi
	wc -l < "$w/got" | tr -d ' '
}

fetch_all() {
	local f="$1" out="$2" slug v sha got w
	check "$f"
	mkdir -p "$out"
	[ -z "$(ls -A "$out")" ] || die "$out must be empty"
	while read -r slug v sha; do
		w="$(mktemp -d -p "$TMPROOT")"
		fetch "$DIST/$slug.$v.zip" "$w/plugin.zip"
		got="$(sha256_of "$w/plugin.zip")"
		[ "$got" = "$sha" ] || die "$slug.$v.zip: SHA-256 $got, pinned $sha: refusing"
		unpack "$w/plugin.zip" "$slug" "$v" "$w/x"
		mv "$w/x/$slug" "$out/$slug"
		printf '%s %s\n' "$slug" "$v" >> "$out/versions"
		rm -rf "$w"
		echo "verified plugin $slug $v: zip sha256 $sha"
	done < <(rows "$f")
}

verify_all() {
	local f="$1" slug v sha got w n
	check "$f"
	while read -r slug v sha; do
		w="$(mktemp -d -p "$TMPROOT")"
		got="$(get_zip "$slug" "$v" "$w")"
		[ "$got" = "$sha" ] || die "$slug.$v.zip: SHA-256 $got, pinned $sha: refusing"
		n="$(cross_check "$w/x" "$slug" "$v" "$w")"
		rm -rf "$w"
		echo "OK $slug $v ($n files match wordpress.org's per-file checksums)"
	done < <(rows "$f")
}

pin() {
	local f="$1" slug="$2" v="$3" w sha n line tmp
	check "$f"
	[[ "$slug" =~ $SLUG_RE ]] || die "slug '$slug' must be a-z, 0-9 and -"
	[[ "$v" =~ $VERSION_RE ]] || die "version '$v' isn't x.y[.z[.w]]"
	if ! rows "$f" | awk -v s="$slug" '$1 == s { found = 1 } END { exit !found }' \
		&& [ "$(rows "$f" | wc -l)" -ge "$MAX_PLUGINS" ]; then
		die "already $MAX_PLUGINS plugins (MAX_PLUGINS in plugin-pins.sh)"
	fi
	w="$(mktemp -d -p "$TMPROOT")"
	sha="$(get_zip "$slug" "$v" "$w")"
	n="$(cross_check "$w/x" "$slug" "$v" "$w")"
	line="$(printf '%-12s %-8s %s' "$slug" "$v" "$sha")"
	tmp="$(mktemp -p "$TMPROOT")"
	if rows "$f" | awk -v s="$slug" '$1 == s { found = 1 } END { exit !found }'; then
		awk -v s="$slug" -v l="$line" '!/^[[:space:]]*(#|$)/ && $1 == s { print l; next } { print }' "$f" > "$tmp"
	else
		{ cat "$f"; printf '%s\n' "$line"; } > "$tmp"
	fi
	( check "$tmp" ) || { rm -f "$tmp"; die "the rewritten pin file doesn't check (this is a bug)"; }
	[ "$(rows "$tmp" | awk -v s="$slug" '$1 == s')" = "$line" ] || { rm -f "$tmp"; die "row not rewritten (this is a bug)"; }
	cat "$tmp" > "$f"; rm -f "$tmp"
	echo "pinned $slug $v: zip sha256 $sha ($n files match wordpress.org's per-file checksums)"
	echo "Update the date and source note at the top of $f, then open a reviewed PR."
}

suggest() {
	local f="$1" slug v sha w latest plan=""
	check "$f"
	w="$(mktemp -d -p "$TMPROOT")"
	while read -r slug v sha; do
		fetch "$API?action=plugin_information&slug=$slug" "$w/$slug.json"
		latest="$(jq -r '.version // empty | strings' "$w/$slug.json" 2>/dev/null || true)"
		[[ "$latest" =~ $VERSION_RE ]] || die "$API: no release version for $slug"
		echo "$slug $latest"
		if [ "$latest" = "$v" ]; then echo "$slug: pinned $v is wordpress.org's newest" >&2
		else echo "$slug: pinned $v, wordpress.org's newest is $latest" >&2; plan+="  bash images/wp-e2e/plugin-pins.sh pin $f $slug $latest"$'\n'; fi
	done < <(rows "$f")
	if [ -n "$plan" ]; then printf 'to move to the newest (each a reviewed choice):\n%s' "$plan" >&2; fi
}

main() {
	# Every temp file lives here and goes on any exit, refusals included.
	TMPROOT="$(mktemp -d)"; trap 'rm -rf "$TMPROOT"' EXIT
	local cmd="${1:-}"; shift || true
	case "$cmd" in
		check) [ "$#" = 1 ] || die "usage: check <plugins.txt>"; check "$1"; echo "ok" ;;
		fetch) [ "$#" = 2 ] || die "usage: fetch <plugins.txt> <out-dir>"; fetch_all "$@" ;;
		verify) [ "$#" = 1 ] || die "usage: verify <plugins.txt>"; verify_all "$1" ;;
		pin) [ "$#" = 3 ] || die "usage: pin <plugins.txt> <slug> <version>"; pin "$@" ;;
		suggest) [ "$#" = 1 ] || die "usage: suggest <plugins.txt>"; suggest "$1" ;;
		*) die "usage: plugin-pins.sh check|fetch|verify|pin|suggest ..." ;;
	esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
