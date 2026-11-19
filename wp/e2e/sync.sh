#!/usr/bin/env bash
# Pinned snapshots of the E2E toolkit and test data (docs/WP-TESTING.md 2.5,
# decisions 3 and 5).
#
# The originals, Saturday-Drive/nf-e2e-testing-toolkit and
# Saturday-Drive/nf-e2e-test-data, stay the source of truth: engineers keep
# working there, and this script never writes to them. This repo holds a
# reviewed copy of ONE exact commit of each, so the rack's (later) `wp`
# flavor can bake it in and a rack E2E job needs no token.
#
#   wp/e2e/sync.sh import <toolkit|data> <40-hex commit>   a person, at a terminal
#   wp/e2e/sync.sh check <toolkit|data>                    a reviewer: re-fetch and compare (provenance)
#   wp/e2e/sync.sh verify                                  anyone, CI included (read-only)
#   wp/e2e/sync.sh hash <dir>                              print a directory's tree hash
#
# import, step by step (any failure stops it, and the committed snapshot is
# left as it was):
#   1. Refuses unless a person runs it at a terminal, outside CI (like
#      setup.sh: THREAT-MODEL rule 6, opt-in by a person; nothing syncs
#      automatically).
#   2. Fetches the source's default branch into a throwaway repo in a temp
#      dir and requires the commit to be on it (never an unmerged branch or a
#      PR head), with the person's own git credentials (their credential helper, e.g.
#      `gh auth setup-git`). No token is read, passed or stored by this
#      script; the remote URL carries none; the temp dir is deleted.
#   3. Checks the commit's tree before writing anything: refuses symlinks,
#      submodules, any mode other than a regular file, absolute paths, `.`,
#      `..` or `.git` components, control characters or backslashes in names,
#      files over 10 MiB and trees over 50 MiB.
#   4. Writes each kept file's exact blob bytes (`git cat-file`, not `git
#      archive`: archive applies the source's export-ignore, export-subst and
#      eol attributes, so its output isn't the commit's bytes).
#   5. Leaves out what isn't needed at runtime or would change how THIS repo
#      treats the files (EXCLUDE_* below, recorded in the lock file).
#   6. Refuses files this repo's .gitignore would drop (they would silently
#      not be committed) and file names the repo forbids
#      (.claude/tests/tracked-files.test.ts).
#   7. Scans for credentials and personal data (scan_tree) and fails on any
#      hit that isn't on the narrow allowlist (wp/e2e/scan-allowlist.txt).
#   8. Replaces wp/e2e/<name>/ and writes wp/e2e/<name>.lock.json: source
#      repo, commit, import date, file count, bytes, the exclusions and our
#      SHA-256 tree hash (tree_hash).
# The result lands only as a reviewed PR here.
#
# verify (CI runs it, and wp/e2e/snapshot.test.ts re-implements the hash):
# each lock file matches its directory byte for byte, no stray files or
# directories, nothing but regular files, and the scan still passes. It
# can't tell where the files came from: a PR that edits files and rewrites
# the lock hash passes it. check closes that gap (it rebuilds the snapshot
# from source_commit), but needs access to the source repo, so a reviewer
# runs it on every PR touching wp/e2e/.
#
# Tests: bash wp/e2e/test-sync.sh (sources this file; nothing runs on source).
set -uo pipefail

E2E_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd "$E2E_DIR/../.." && pwd -P)"
ALLOWLIST="$E2E_DIR/scan-allowlist.txt"

# name -> source repository (fixed: this script imports nothing else).
source_repo() {
	case "$1" in
		toolkit) echo "Saturday-Drive/nf-e2e-testing-toolkit" ;;
		data) echo "Saturday-Drive/nf-e2e-test-data" ;;
		*) return 1 ;;
	esac
}
NAMES="toolkit data"
# Where a repository is fetched from. Tests replace this function after
# sourcing (file:// fixtures); there is no env or flag to change it.
source_url() { printf 'https://github.com/%s.git' "$1"; }

# Left out, at the top level of the source tree:
#   .github/   the original's own CI workflows (they run there, not from here)
#   .claude/   the original's agent notes
#   coverage/  generated Jest coverage reports
#   __tests__/ jest.config.js  the toolkit's own unit tests (dev-only; jest isn't a runtime dependency)
#   .vscode/ .idea/  editor settings
EXCLUDE_TOP=".github .claude coverage __tests__ jest.config.js .vscode .idea"
# Left out at any depth:
#   node_modules/   installed dependencies (never committed here)
#   .gitignore .gitattributes .gitmodules  they would change how THIS repo
#                   ignores, normalises or nests the snapshot (a nested
#                   `* text=auto eol=lf` would rewrite bytes on commit)
#   .DS_Store       Finder litter
EXCLUDE_ANY="node_modules .gitignore .gitattributes .gitmodules .DS_Store"

MAX_FILE_BYTES=$((10 * 1024 * 1024))
MAX_TREE_BYTES=$((50 * 1024 * 1024))
CI_VARS="CI GITHUB_ACTIONS GITLAB_CI BUILDKITE JENKINS_URL TF_BUILD TEAMCITY_VERSION CIRCLECI"

# ---------------------------------------------------------------- output

say() { printf '%s\n' "$*"; }
die() { printf 'sync.sh: %s\n' "$*" >&2; exit 1; }
refuse() { printf 'sync.sh: refused: %s\n' "$*" >&2; exit 3; }

# ---------------------------------------------------------------- a person, not automation

is_tty() { [ -t 0 ] && [ -t 1 ]; }
check_person() {
	is_tty || refuse "not running in a terminal (stdin and stdout must be a TTY). A snapshot is imported by a person, never by automation."
	local v
	for v in $CI_VARS; do
		[ -n "${!v:-}" ] && refuse "running inside CI ($v is set). A snapshot is imported by a person, never by automation."
	done
	return 0
}

# ---------------------------------------------------------------- the canonical tree hash

# tree_listing <dir>: one line per regular file, sorted by path (bytes, C
# locale): "<mode> <sha256> <path>\n", mode 100755 if executable else
# 100644, path relative to <dir>. tree_hash = SHA-256 of that listing.
# wp/e2e/snapshot.test.ts computes the same thing in TypeScript.
tree_listing() {
	local dir="$1" f p m h
	(cd "$dir" && find . -type f -print0 | LC_ALL=C sort -z | while IFS= read -r -d '' f; do
		p="${f#./}"
		if [ -x "$f" ]; then m=100755; else m=100644; fi
		h="$(sha256sum <"$f")"; h="${h%% *}"
		printf '%s %s %s\n' "$m" "$h" "$p"
	done)
}
tree_hash() { local h; h="$(tree_listing "$1" | sha256sum)"; printf '%s\n' "${h%% *}"; }

# ---------------------------------------------------------------- path rules

# path_problem <path>: why a source path is refused, or nothing.
path_problem() {
	local p="$1" c
	case "$p" in
		"") echo "an empty path"; return ;;
		/*) echo "an absolute path"; return ;;
		*\\*) echo "a backslash in a path"; return ;;
	esac
	if [[ "$p" =~ [[:cntrl:]] ]]; then echo "a control character in a path"; return; fi
	[[ "$p" == */ ]] && { echo "a trailing slash"; return; }
	# Split on "/" without globbing (read -a, not an unquoted expansion).
	local -a parts
	IFS=/ read -r -a parts <<<"$p"
	for c in "${parts[@]}"; do
		case "$c" in
			"" | . | ..) echo "a '.', '..' or empty path component"; return ;;
		esac
		[ "$(printf '%s' "$c" | tr 'A-Z' 'a-z')" = ".git" ] && { echo "a .git path component"; return; }
	done
}

# excluded <path>: true when the path is left out (EXCLUDE_TOP / EXCLUDE_ANY).
excluded() {
	local p="$1" top="${1%%/*}" x c
	for x in $EXCLUDE_TOP; do [ "$top" = "$x" ] && return 0; done
	local -a parts
	IFS=/ read -r -a parts <<<"$p"
	for c in "${parts[@]}"; do
		for x in $EXCLUDE_ANY; do [ "$c" = "$x" ] && return 0; done
	done
	return 1
}

# forbidden_name <path>: file names this repo never tracks (keep in step
# with .claude/tests/tracked-files.test.ts FORBIDDEN).
forbidden_name() {
	local b="${1##*/}"
	case "$b" in
		.env | .env.* | .dev.vars | *.pem | *.key | *.p8 | *.p12 | *.pfx | *.sqlite | *.sqlite3 | *.db | *.pyc) return 0 ;;
		id_rsa | id_rsa.pub | id_ed25519 | id_ed25519.pub | id_ecdsa | id_ecdsa.pub) return 0 ;;
	esac
	case "/$1" in */.wrangler/* | */.mf/* | */__pycache__/*) return 0 ;; esac
	return 1
}

# ---------------------------------------------------------------- the scan

# Credentials (real formats; documented by each vendor). Placeholders that
# look real go on the allowlist by hash, never by pattern.
SECRET_RES=(
	'gh[pousr]_[A-Za-z0-9]{36,}'
	'github_pat_[A-Za-z0-9_]{40,}'
	'[sr]k_(live|test)_[A-Za-z0-9]{16,}'
	'whsec_[A-Za-z0-9]{24,}'
	'(AKIA|ASIA)[0-9A-Z]{16}'
	'-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY( BLOCK)?-----'
	'xox[abprs]-[A-Za-z0-9-]{10,}'
	'AIza[0-9A-Za-z_-]{35}'
	'sk-(proj|ant|live|svcacct)-[A-Za-z0-9_-]{20,}'
	'glpat-[A-Za-z0-9_-]{20,}'
	'npm_[A-Za-z0-9]{36}'
	'SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}'
	'eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}'
	'hooks\.slack\.com/(services|workflows|triggers)/[A-Za-z0-9/_-]{20,}'
	'discord(app)?\.com/api/webhooks/[0-9]+/[A-Za-z0-9_-]{20,}'
	'https?://[^/[:space:]:@"'"'"']+:[^/[:space:]@"'"'"']+@[A-Za-z0-9.-]+'
)
# Personal data: email addresses, except on reserved test domains (RFC 2606 / 6761).
EMAIL_RE='[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}'
ALLOWED_EMAIL_DOMAIN_RE='(^|\.)(example\.(com|org|net)|example|test|invalid|localhost)$'
# Not a person: the SSH user of every GitHub remote (git@github.com:owner/repo).
NOT_PERSONAL_EMAILS="git@github.com"

# allowlisted <sha256 of match> <path relative to wp/e2e>
allowlisted() {
	[ -r "$ALLOWLIST" ] || return 1
	local h p _rest
	while read -r h p _rest; do
		case "$h" in "" | \#*) continue ;; esac
		[ "$h" = "$1" ] && [ "$p" = "$2" ] && return 0
	done <"$ALLOWLIST"
	return 1
}

# scan_tree <dir> <label prefix>: prints each hit (path, line, kind, a short
# redacted preview and the match's sha256 for the allowlist; never the whole
# match). Returns 1 on any hit not on the allowlist.
scan_tree() {
	local dir="$1" prefix="$2" re hits=0 line file rest lineno match h kind dom shown out rc
	local -a res=("${SECRET_RES[@]}" "$EMAIL_RE")
	out="$(mktemp)" || return 1
	for re in "${res[@]}"; do
		kind=credential; [ "$re" = "$EMAIL_RE" ] && kind="personal data (email)"
		# grep: 0 = matches, 1 = none, anything else = it couldn't scan: fail closed.
		(cd "$dir" || exit 2; LC_ALL=C grep -rnoaE -e "$re" .) >"$out" 2>/dev/null
		rc=$?
		[ "$rc" -le 1 ] || { echo "sync.sh: the scan could not run (grep exit $rc)" >&2; rm -f "$out"; return 1; }
		while IFS= read -r line; do
			file="${line%%:*}"; rest="${line#*:}"; lineno="${rest%%:*}"; match="${rest#*:}"
			file="${file#./}"
			if [ "$kind" != credential ]; then
				dom="$(printf '%s' "${match##*@}" | tr 'A-Z' 'a-z')"
				[[ "$dom" =~ $ALLOWED_EMAIL_DOMAIN_RE ]] && continue
				[[ " $NOT_PERSONAL_EMAILS " == *" $match "* ]] && continue
			fi
			h="$(printf '%s' "$match" | sha256sum)"; h="${h%% *}"
			allowlisted "$h" "$prefix$file" && continue
			shown="${match:0:6}...(${#match} chars)"
			printf 'scan hit: %s%s:%s: %s %s sha256=%s\n' "$prefix" "$file" "$lineno" "$kind" "$shown" "$h" >&2
			hits=$((hits + 1))
		done <"$out"
	done
	# Image metadata (camera, time, often GPS location): an EXIF block (APP1
	# "Exif\0\0") or XMP GPS tags. Strip them in the original repo instead.
	(cd "$dir" || exit 2; LC_ALL=C grep -rlaP -e 'Exif\x00\x00|exif:GPS' .) >"$out" 2>/dev/null
	rc=$?
	[ "$rc" -le 1 ] || { echo "sync.sh: the metadata scan could not run (grep exit $rc)" >&2; rm -f "$out"; return 1; }
	while IFS= read -r file; do
		file="${file#./}"
		h="$(printf 'image-metadata' | sha256sum)"; h="${h%% *}"
		allowlisted "$h" "$prefix$file" && continue
		printf 'scan hit: %s%s: image metadata (EXIF/XMP, may hold a location) sha256=%s\n' "$prefix" "$file" "$h" >&2
		hits=$((hits + 1))
	done <"$out"
	rm -f "$out"
	[ "$hits" = 0 ] || { printf 'sync.sh: the scan found %d hit(s). A real credential or personal data: stop, tell the original repo'"'"'s owners, never commit it. A documentation placeholder: add "<sha256> <path>  # why" to wp/e2e/scan-allowlist.txt in the same PR.\n' "$hits" >&2; return 1; }
	return 0
}

# ---------------------------------------------------------------- import

# fetch_commit <repo> <sha> <git dir>: a throwaway bare repo holding the
# source's default branch, and the commit, which must be on that branch.
# Fetching by SHA alone would accept any commit GitHub serves (an unmerged PR
# branch, another branch); the snapshot is of reviewed work on the default
# branch only. Returns 1 when it can't fetch or the commit isn't there, 4
# when the commit exists but isn't on the default branch.
fetch_commit() {
	local repo="$1" sha="$2" g="$3" url head
	url="$(source_url "$repo")"
	git init -q --bare "$g" || return 1
	# The default branch, as the source names it (HEAD -> refs/heads/<name>).
	head="$(git --git-dir="$g" ls-remote --symref "$url" HEAD 2>/dev/null | sed -n 's/^ref: \(refs\/heads\/[^[:space:]]*\)[[:space:]]*HEAD$/\1/p')"
	[[ "$head" =~ ^refs/heads/[A-Za-z0-9._/-]+$ ]] || { echo "sync.sh: could not find $repo's default branch" >&2; return 1; }
	# The whole default branch (these repos are a few MB), so ancestry can be
	# checked. No tags, no submodules, nothing checked out (bare), no hooks run.
	git --git-dir="$g" -c protocol.version=2 fetch --quiet --no-tags --no-recurse-submodules \
		"$url" "+$head:refs/sdrr/default" 2>&1 | sed 's/^/  git: /' >&2
	if [ "$(git --git-dir="$g" rev-parse --verify --quiet "$sha^{commit}" 2>/dev/null)" != "$sha" ]; then
		# Not on the default branch's history. Does the commit exist at all? (Only for the message.)
		git --git-dir="$g" fetch --quiet --depth 1 --no-tags --no-recurse-submodules "$url" "$sha" >/dev/null 2>&1 \
			&& [ "$(git --git-dir="$g" rev-parse --verify --quiet "$sha^{commit}" 2>/dev/null)" = "$sha" ] \
			|| return 1
	fi
	git --git-dir="$g" merge-base --is-ancestor "$sha" refs/sdrr/default || {
		echo "sync.sh: refused: $sha is not on $repo's default branch (${head#refs/heads/})" >&2; return 4; }
}

# extract_tree <git dir> <sha> <out dir>: check every entry, write kept blobs. Prints "<files> <bytes>".
extract_tree() {
	local g="$1" sha="$2" out="$3" meta path mode type oid size files=0 bytes=0 why
	mkdir -p "$out" || return 1
	while IFS= read -r -d '' meta; do
		path="${meta#*$'\t'}"; meta="${meta%%$'\t'*}"
		read -r mode type oid size <<<"$meta"
		why="$(path_problem "$path")"
		[ -n "$why" ] && { printf 'sync.sh: refused: %s: %q\n' "$why" "$path" >&2; return 3; }
		case "$mode" in
			120000) printf 'sync.sh: refused: a symlink: %s\n' "$path" >&2; return 3 ;;
			160000) printf 'sync.sh: refused: a submodule: %s\n' "$path" >&2; return 3 ;;
			100644 | 100755) ;;
			*) printf 'sync.sh: refused: mode %s: %s\n' "$mode" "$path" >&2; return 3 ;;
		esac
		[ "$type" = blob ] || { printf 'sync.sh: refused: a %s entry: %s\n' "$type" "$path" >&2; return 3; }
		[ "$size" -le "$MAX_FILE_BYTES" ] || { printf 'sync.sh: refused: over 10 MiB: %s\n' "$path" >&2; return 3; }
		excluded "$path" && continue
		forbidden_name "$path" && { printf 'sync.sh: refused: this repo never tracks a file named like %s\n' "$path" >&2; return 3; }
		bytes=$((bytes + size)); files=$((files + 1))
		[ "$bytes" -le "$MAX_TREE_BYTES" ] || { echo "sync.sh: refused: the snapshot is over 50 MiB" >&2; return 3; }
		mkdir -p "$out/$(dirname "$path")" && git --git-dir="$g" cat-file blob "$oid" >"$out/$path" || return 1
		if [ "$mode" = 100755 ]; then chmod 755 "$out/$path"; else chmod 644 "$out/$path"; fi
	done < <(git --git-dir="$g" ls-tree -r -z --long --full-tree "$sha")
	[ "$files" -gt 0 ] || { echo "sync.sh: refused: nothing left to import" >&2; return 3; }
	printf '%s %s\n' "$files" "$bytes"
}

# ignored_by_repo <staged dir> <name>: paths this repo's .gitignore would
# drop, one per line. check-ignore exits 0 (some ignored) or 1 (none); any
# other status means it couldn't check: return 1 (fail closed).
ignored_by_repo() {
	local list rc
	list="$( (cd "$1" || exit 2; find . -type f -print0) | sed -z "s|^\./|wp/e2e/$2/|" \
		| git -C "$REPO_ROOT" check-ignore --no-index --stdin -z 2>/dev/null | tr '\0' '\n'; exit "${PIPESTATUS[2]}")"
	rc=$?
	[ "$rc" -le 1 ] || return 1
	printf '%s' "$list"
}

# stage <name> <sha> <tmp>: fetch, check, extract, ignore-check and scan
# into <tmp>/out. Prints "<files> <bytes>". Exits the (sub)shell on any refusal.
stage() {
	local name="$1" sha="$2" tmp="$3" repo counts ignored rc
	repo="$(source_repo "$name")"
	say "Fetching $repo at $sha (with your own git credentials) ..." >&2
	fetch_commit "$repo" "$sha" "$tmp/src.git"
	rc=$?
	[ "$rc" = 4 ] && refuse "only commits on the source's default branch are imported. Nothing changed."
	[ "$rc" = 0 ] || die "could not fetch commit $sha from $repo (wrong commit, no access, or offline). Nothing changed."
	say "Checking the tree and writing the files ..." >&2
	counts="$(extract_tree "$tmp/src.git" "$sha" "$tmp/out")" || exit $?
	ignored="$(ignored_by_repo "$tmp/out" "$name")" || die "could not check the files against this repo's .gitignore"
	[ -z "$ignored" ] || refuse "this repo's .gitignore would drop these files, so the snapshot couldn't be committed whole: $(printf '%s' "$ignored" | tr '\n' ' ')"
	say "Scanning for credentials and personal data ..." >&2
	scan_tree "$tmp/out" "$name/" || refuse "the scan failed. Nothing changed."
	printf '%s\n' "$counts"
}

# write_lock <name> <repo> <sha> <dir> <files> <bytes> -> wp/e2e/<name>.lock.json
write_lock() {
	jq -n --arg name "$1" --arg repo "$2" --arg sha "$3" --arg date "$(date -u +%Y-%m-%d)" \
		--arg tree "$(tree_hash "$4")" --argjson files "$5" --argjson bytes "$6" \
		--arg top "$EXCLUDE_TOP" --arg any "$EXCLUDE_ANY" '{
		"$comment": "Pinned snapshot of \($repo) at one exact commit (docs/WP-TESTING.md 2.5). Written by wp/e2e/sync.sh import; never edit by hand: CI (wp/e2e/sync.sh verify, wp/e2e/snapshot.test.ts) checks the directory against tree_sha256.",
		name: $name,
		source_repository: $repo,
		source_commit: $sha,
		imported_at: $date,
		files: $files,
		bytes: $bytes,
		excluded_top_level: ($top | split(" ")),
		excluded_any_depth: ($any | split(" ")),
		tree_hash_format: "sha256 of one line per regular file, sorted by path bytes: \"<100644|100755> <sha256 of the file> <path relative to the snapshot dir>\\n\"",
		tree_sha256: $tree
	}' >"$E2E_DIR/$1.lock.json.tmp" && mv "$E2E_DIR/$1.lock.json.tmp" "$E2E_DIR/$1.lock.json"
}

cmd_import() {
	local name="${1:-}" sha="${2:-}" repo tmp counts files bytes
	[ $# -eq 2 ] || die "usage: wp/e2e/sync.sh import <toolkit|data> <40-hex commit>"
	repo="$(source_repo "$name")" || die "unknown snapshot '$name' (toolkit or data)"
	[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "the commit must be a full 40-character lowercase SHA (got '$sha')"
	check_person
	command -v git >/dev/null && command -v jq >/dev/null && command -v sha256sum >/dev/null || die "needs git, jq and sha256sum"
	tmp="$(mktemp -d)" || die "no temp dir"
	# shellcheck disable=SC2064
	trap "rm -rf '$tmp'" EXIT
	counts="$(stage "$name" "$sha" "$tmp")" || exit $?
	read -r files bytes <<<"$counts"
	rm -rf "${E2E_DIR:?}/$name" && mv "$tmp/out" "$E2E_DIR/$name" || die "could not replace wp/e2e/$name"
	write_lock "$name" "$repo" "$sha" "$E2E_DIR/$name" "$files" "$bytes" || die "could not write wp/e2e/$name.lock.json"
	say "Imported $files files ($bytes bytes) into wp/e2e/$name; tree_sha256 $(jq -r .tree_sha256 "$E2E_DIR/$name.lock.json")."
	say "Next: commit wp/e2e/$name and wp/e2e/$name.lock.json in a PR for review. The reviewer runs: wp/e2e/sync.sh check $name"
}

# ---------------------------------------------------------------- check (provenance)

# cmd_check <name>: re-fetch the lock file's source_commit (it must still be
# on the source's default branch), rebuild the snapshot in a temp dir with
# the same rules, and compare it with the lock file AND the committed
# directory. This is what ties the committed files to the source: `verify`
# only proves the files match the lock, and a PR could change both. Needs the
# person's own access to the source repo, so CI can't run it; a reviewer runs
# it on every PR that touches wp/e2e/. Read-only here.
cmd_check() {
	local name="${1:-}" lock sha tmp want rebuilt committed
	[ $# -eq 1 ] || die "usage: wp/e2e/sync.sh check <toolkit|data>"
	source_repo "$name" >/dev/null || die "unknown snapshot '$name' (toolkit or data)"
	lock="$E2E_DIR/$name.lock.json"
	sha="$(jq -er '.source_commit | select(test("^[0-9a-f]{40}$"))' "$lock" 2>/dev/null)" || die "no valid wp/e2e/$name.lock.json"
	want="$(jq -r .tree_sha256 "$lock")"
	tmp="$(mktemp -d)" || die "no temp dir"
	# shellcheck disable=SC2064
	trap "rm -rf '$tmp'" EXIT
	stage "$name" "$sha" "$tmp" >/dev/null || exit $?
	rebuilt="$(tree_hash "$tmp/out")" committed="$(tree_hash "$E2E_DIR/$name")"
	if [ "$rebuilt" = "$want" ] && [ "$committed" = "$want" ]; then
		say "check: $name: the committed snapshot is exactly $(source_repo "$name")@$sha ($want)"
		return 0
	fi
	say "check: $name: MISMATCH. Rebuilt from $sha: $rebuilt; lock file: $want; committed files: $committed. Do not merge."
	return 1
}

# ---------------------------------------------------------------- verify

cmd_verify() {
	local name lock repo problems=0 dir want got sha extra
	for name in $NAMES; do
		lock="$E2E_DIR/$name.lock.json" dir="$E2E_DIR/$name"
		if [ ! -e "$lock" ] && [ ! -e "$dir" ]; then say "verify: $name: no snapshot (fine)"; continue; fi
		[ -f "$lock" ] || { say "verify: $name: wp/e2e/$name exists without $name.lock.json"; problems=$((problems + 1)); continue; }
		[ -d "$dir" ] || { say "verify: $name: $name.lock.json exists without wp/e2e/$name"; problems=$((problems + 1)); continue; }
		repo="$(source_repo "$name")"
		if ! jq -e --arg name "$name" --arg repo "$repo" '.name == $name and .source_repository == $repo
			and (.source_commit | type == "string" and test("^[0-9a-f]{40}$"))
			and (.tree_sha256 | type == "string" and test("^[0-9a-f]{64}$"))' "$lock" >/dev/null 2>&1; then
			say "verify: $name: $name.lock.json is malformed or names another source"; problems=$((problems + 1)); continue
		fi
		extra="$(cd "$dir" && find . ! -type f ! -type d | head -5)"
		[ -z "$extra" ] || { say "verify: $name: not a regular file: $extra"; problems=$((problems + 1)); }
		want="$(jq -r .tree_sha256 "$lock")" got="$(tree_hash "$dir")"
		sha="$(jq -r .source_commit "$lock")"
		if [ "$want" = "$got" ]; then say "verify: $name: tree matches $repo@$sha ($got)"
		else say "verify: $name: tree hash $got does not match the lock file ($want): files were changed by hand. Re-import with wp/e2e/sync.sh import instead."; problems=$((problems + 1)); fi
		scan_tree "$dir" "$name/" || problems=$((problems + 1))
	done
	# Nothing else may live in wp/e2e (a stray copy would escape the checks).
	extra="$(cd "$E2E_DIR" && find . -mindepth 1 -maxdepth 1 ! -name sync.sh ! -name test-sync.sh ! -name snapshot.test.ts \
		! -name scan-allowlist.txt ! -name .gitattributes ! -name toolkit ! -name data ! -name toolkit.lock.json ! -name data.lock.json)"
	[ -z "$extra" ] || { say "verify: unexpected entries in wp/e2e: $(printf '%s' "$extra" | tr '\n' ' ')"; problems=$((problems + 1)); }
	[ "$problems" = 0 ] || { say "verify: $problems problem(s)"; return 1; }
	say "verify: OK"
}

main() {
	case "${1:-}" in
		import) shift; cmd_import "$@" ;;
		verify) cmd_verify ;;
		check) shift; cmd_check "$@" ;;
		hash) [ -d "${2:-}" ] || die "usage: wp/e2e/sync.sh hash <dir>"; tree_hash "$2" ;;
		*) die "usage: wp/e2e/sync.sh import <toolkit|data> <40-hex commit> | check <toolkit|data> | verify | hash <dir>" ;;
	esac
}

# Run only when executed, never when sourced (tests).
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; exit $?; fi
