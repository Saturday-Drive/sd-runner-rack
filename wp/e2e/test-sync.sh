#!/usr/bin/env bash
# Offline tests for wp/e2e/sync.sh. It is SOURCED (nothing runs on source),
# then pointed at a temp "rack repo" (a git repo with this repo's real
# .gitignore) and at fixture source repos over file:// (source_url is
# replaced after sourcing; the script has no env or flag for that). The
# fixture commits are built with git plumbing, so they can hold what a normal
# commit can't: symlinks, submodules, "..", ".git". Every refusal is proven
# to refuse and to leave the committed snapshot untouched.
# No network, no root, no real snapshot touched.
# Run: bash wp/e2e/test-sync.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ROOT="$(cd "$HERE/../.." && pwd -P)"
# These tests run inside CI themselves: clear the CI markers so each case sets only the one it tests.
unset CI GITHUB_ACTIONS GITLAB_CI BUILDKITE JENKINS_URL TF_BUILD TEAMCITY_VERSION CIRCLECI
T="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }

# shellcheck source=wp/e2e/sync.sh
. "$HERE/sync.sh"
set +e

# ---------------------------------------------------------------- the temp rack repo and the fakes

G=(git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false -c init.defaultBranch=main)
"${G[@]}" init -q "$T/rack"
cp "$ROOT/.gitignore" "$T/rack/.gitignore"
mkdir -p "$T/rack/wp/e2e"
cp "$HERE/sync.sh" "$T/rack/wp/e2e/"
E2E_DIR="$T/rack/wp/e2e" REPO_ROOT="$T/rack" ALLOWLIST="$T/rack/wp/e2e/scan-allowlist.txt"
: >"$ALLOWLIST"
is_tty() { return 0; }
source_url() { printf 'file://%s/%s' "$T/src" "$1"; }

SRC="$T/src/Saturday-Drive/nf-e2e-testing-toolkit"
"${G[@]}" init -q --bare "$SRC"
git --git-dir="$SRC" config uploadpack.allowAnySHA1InWant true
SG=("${G[@]}" --git-dir="$SRC")

# blob <content> -> oid
blob() { printf '%s' "$1" | "${SG[@]}" hash-object -w --stdin; }
# tree <entries...>: each "mode name oid" (name may hold anything but "/"
# and NUL: built byte by byte with --literally, so git can't refuse it).
tree() {
	local e mode name oid f="$T/tree.bin"
	: >"$f"
	for e in "$@"; do
		mode="${e%% *}"; e="${e#* }"; oid="${e##* }"; name="${e% *}"
		printf '%s %s\0' "$mode" "$name" >>"$f"
		printf "$(printf '%s' "$oid" | sed 's/../\\x&/g')" >>"$f"
	done
	"${SG[@]}" hash-object -t tree -w --literally "$f"
}
# commit <tree> -> commit oid, made the tip of main (the default branch), whose
# history then holds every earlier fixture commit too (each one is a parent).
commit() {
	local c p
	local -a parent=()
	p="$("${SG[@]}" rev-parse -q --verify refs/heads/main 2>/dev/null)" && parent=(-p "$p")
	c="$("${SG[@]}" commit-tree -m fixture "${parent[@]}" "$1")" || return 1
	"${SG[@]}" update-ref refs/heads/main "$c"
	printf "%s\n" "$c"
}
# off_branch <tree> -> a commit only on refs/heads/other, never on main.
off_branch() {
	local c
	c="$("${SG[@]}" commit-tree -m off-branch "$1")" || return 1
	"${SG[@]}" update-ref refs/heads/other "$c"
	printf "%s\n" "$c"
}

# A good source tree: runtime files, plus everything the import must leave out.
README="$(blob $'# Toolkit\nClone with git@github.com:Saturday-Drive/x.git; mail a@example.com or b@ci.test.\n')"
CLI="$(blob $'#!/usr/bin/env node\nconsole.log("hi")\n')"
LIB="$(blob 'module.exports = 1;')"
CRLF="$(blob $'line one\r\nline two\r\n')"
JUNK="$(blob 'junk')"
lib_tree="$(tree "100644 index.js $LIB" "100644 .gitignore $JUNK" "100644 crlf.txt $CRLF")"
bin_tree="$(tree "100755 cli.js $CLI")"
nm_tree="$(tree "100644 i.js $JUNK")"
lib2_tree="$(tree "100644 index.js $LIB" "040000 node_modules $nm_tree")"
GOOD_ENTRIES=(
	"100644 README.md $README"
	"100644 jest.config.js $JUNK"
	"100644 .gitattributes $JUNK"
	"100644 .gitignore $JUNK"
	"040000 .github $(tree "040000 workflows $(tree "100644 ci.yml $JUNK")")"
	"040000 .claude $(tree "100644 notes.md $JUNK")"
	"040000 coverage $(tree "100644 index.html $JUNK")"
	"040000 __tests__ $(tree "100644 a.test.js $JUNK")"
	"040000 bin $bin_tree"
	"040000 lib $lib_tree"
	"040000 lib2 $lib2_tree"
)
GOOD="$(commit "$(tree "${GOOD_ENTRIES[@]}")")"
# with_extra <entry...>: the good tree plus extra top-level entries -> commit
with_extra() { commit "$(tree "${GOOD_ENTRIES[@]}" "$@")"; }

# imp <name> <sha>: run the import in a subshell; rc in $rc, output in $T/imp.out.
imp() { (cmd_import "$@") >"$T/imp.out" 2>&1; rc=$?; }
snap() { if [ -d "$E2E_DIR/toolkit" ]; then tree_hash "$E2E_DIR/toolkit"; else echo none; fi; }
# refused <why> [rc]: the import refused, and the snapshot is unchanged.
refused() {
	[ "$rc" = "${2:-3}" ] && ok || bad "$1: want rc ${2:-3}, got $rc: $(tr '\n' ' ' <"$T/imp.out")"
	[ "$(snap)" = "$before" ] && ok || bad "$1: the committed snapshot changed"
	[ "$(jq -r .tree_sha256 "$E2E_DIR/toolkit.lock.json" 2>/dev/null || echo none)" = "$lock_before" ] && ok || bad "$1: the lock file changed"
}
mark() { before="$(snap)"; lock_before="$(jq -r .tree_sha256 "$E2E_DIR/toolkit.lock.json" 2>/dev/null || echo none)"; }

# ---------------------------------------------------------------- a good import

imp toolkit "$GOOD"
[ "$rc" = 0 ] && ok || bad "good import: rc $rc: $(cat "$T/imp.out")"
D="$E2E_DIR/toolkit"
for f in README.md bin/cli.js lib/index.js lib/crlf.txt lib2/index.js; do [ -f "$D/$f" ] && ok || bad "good import: $f missing"; done
for f in jest.config.js .gitattributes .gitignore .github .claude coverage __tests__ lib/.gitignore lib2/node_modules; do
	[ -e "$D/$f" ] && bad "good import: $f must be left out" || ok
done
[ -x "$D/bin/cli.js" ] && ok || bad "the executable bit is kept"
[ -x "$D/lib/index.js" ] && bad "a 100644 file must not be executable" || ok
cmp -s "$D/lib/crlf.txt" <(printf 'line one\r\nline two\r\n') && ok || bad "exact blob bytes (CRLF kept)"
L="$E2E_DIR/toolkit.lock.json"
[ "$(jq -r .source_repository "$L")" = Saturday-Drive/nf-e2e-testing-toolkit ] && ok || bad "lock: source_repository"
[ "$(jq -r .source_commit "$L")" = "$GOOD" ] && ok || bad "lock: source_commit"
[ "$(jq -r .files "$L")" = 5 ] && ok || bad "lock: files = $(jq -r .files "$L")"
[[ "$(jq -r .imported_at "$L")" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] && ok || bad "lock: imported_at"
# The canonical hash, computed independently here.
want="$(cd "$D" && for p in README.md bin/cli.js lib/crlf.txt lib/index.js lib2/index.js; do
	m=100644; [ -x "$p" ] && m=100755; printf '%s %s %s\n' "$m" "$(sha256sum <"$p" | cut -d' ' -f1)" "$p"; done | sha256sum | cut -d' ' -f1)"
[ "$(jq -r .tree_sha256 "$L")" = "$want" ] && ok || bad "lock: tree_sha256 is not the canonical hash"
(cmd_verify) >"$T/v.out" 2>&1 && ok || bad "verify after a good import: $(cat "$T/v.out")"
grep -q 'no snapshot (fine)' "$T/v.out" && ok || bad "verify: a missing data snapshot is fine"
# The same commit again gives the same tree hash.
imp toolkit "$GOOD"; [ "$rc" = 0 ] && [ "$(jq -r .tree_sha256 "$L")" = "$want" ] && ok || bad "re-import is reproducible"
grep -qi 'token\|password' "$T/imp.out" && bad "the import printed something token-like" || ok

# ---------------------------------------------------------------- refusals (each leaves the snapshot alone)

mark
LINK="$(blob 'README.md')"
imp toolkit "$(with_extra "120000 link $LINK")"; refused "symlink"
grep -q 'a symlink' "$T/imp.out" && ok || bad "symlink: named in the refusal"
imp toolkit "$(with_extra "040000 cov2 $(tree "120000 escape $(blob /etc/passwd)")")"; refused "symlink in a subdirectory"
imp toolkit "$(commit "$(tree "${GOOD_ENTRIES[@]/#040000 coverage */040000 coverage $(tree "120000 l $LINK")}")")"; refused "symlink even inside an excluded dir"
imp toolkit "$(with_extra "160000 sub $GOOD")"; refused "submodule"
grep -q 'a submodule' "$T/imp.out" && ok || bad "submodule: named in the refusal"
imp toolkit "$(with_extra "040000 .. $(tree "100644 evil $JUNK")")"; refused "'..' path component"
imp toolkit "$(with_extra "040000 x $(tree "040000 .git $(tree "100644 config $JUNK")")")"; refused "a .git component"
imp toolkit "$(with_extra "040000 .GIT $(tree "100644 hooks $JUNK")")"; refused "a .GIT component (case)"
imp toolkit "$(with_extra "100644 a\\b $JUNK")"; refused "a backslash in a name"
# A legacy 100664 entry: git itself reads it as a plain 100644 file, so it imports as one.
imp toolkit "$(with_extra "100664 legacy-mode $JUNK")"
[ "$rc" = 0 ] && [ -f "$D/legacy-mode" ] && [ ! -x "$D/legacy-mode" ] && ok || bad "a legacy 100664 entry imports as a plain file: $(tr "\n" " " <"$T/imp.out")"
imp toolkit "$GOOD"; mark

# Path rules, directly (absolute paths can't be expressed in a git tree at all).
for p in /etc/passwd a/../b ../x a//b a/./b . .. "" a/ 'a\b' $'a\nb' $'a\tb' .git/config x/.Git/hooks; do
	[ -n "$(path_problem "$p")" ] && ok || bad "path_problem must refuse: $(printf '%q' "$p")"
done
for p in README.md a/b/c.js .github/x '*' 'a b/c' .gitkeep x.git/y; do
	[ -z "$(path_problem "$p")" ] && ok || bad "path_problem must accept: $p ($(path_problem "$p"))"
done

# Files this repo can't or won't track.
imp toolkit "$(with_extra "100644 .env $JUNK")"; refused "a .env file"
imp toolkit "$(with_extra "040000 keys $(tree "100644 app.pem $JUNK")")"; refused "a .pem file"
imp toolkit "$(with_extra "040000 dist $(tree "100644 x.js $JUNK")")"; refused "a path the repo's .gitignore drops (dist/)"
grep -q 'gitignore' "$T/imp.out" && ok || bad ".gitignore refusal names the reason"

# The scan. Fake credentials are assembled at run time, so no file in this
# repo contains one.
TOK="gh""p_$(printf 'A1b2C3d4E5%.0s' 1 2 3 4)"
imp toolkit "$(with_extra "100644 leak.js $(blob "const t = '$TOK';")")"; refused "a GitHub token"
grep -q "$TOK" "$T/imp.out" && bad "the scan printed the whole token" || ok
grep -q 'scan hit: toolkit/leak.js:1: credential' "$T/imp.out" && ok || bad "the hit names file, line and kind"
KEYHDR="-----BEGIN ""RSA PRIVATE KEY-----"
imp toolkit "$(with_extra "100644 k.txt $(blob "$KEYHDR")")"; refused "a private key block"
imp toolkit "$(with_extra "100644 aws.txt $(blob "AK""IA$(printf 'Z%.0s' {1..16})")")"; refused "an AWS key id"
imp toolkit "$(with_extra "100644 s.js $(blob "sk_""live_$(printf 'x%.0s' {1..24})")")"; refused "a Stripe live key"
imp toolkit "$(with_extra "100644 u.sh $(blob "git clone https://bob:hunter2@github.com/x.git")")"; refused "credentials in a URL"
imp toolkit "$(with_extra "100644 p.json $(blob '{"email":"jane.doe@gmail.com"}')")"; refused "a real-looking email address"
grep -q 'personal data' "$T/imp.out" && ok || bad "email: reported as personal data"
printf '\377\330\377\341\000\020Exif\000\000MM' >"$T/photo.jpg"
imp toolkit "$(with_extra "100644 photo.jpg $("${SG[@]}" hash-object -w "$T/photo.jpg")")"; refused "a JPEG with EXIF metadata"
grep -q "image metadata" "$T/imp.out" && ok || bad "EXIF: reported as image metadata"

# Placeholders: allowed only by an exact (sha256, path) entry.
PH="gh""p_$(printf 'x%.0s' {1..36})"
PH_COMMIT="$(with_extra "100644 doc.md $(blob "export GITHUB_TOKEN=$PH")")"
imp toolkit "$PH_COMMIT"; refused "a placeholder token without an allowlist entry"
H="$(printf '%s' "$PH" | sha256sum | cut -d' ' -f1)"
printf '%s toolkit/other.md  # wrong file\n' "$H" >"$ALLOWLIST"
imp toolkit "$PH_COMMIT"; refused "an allowlist entry for another file doesn't count"
printf '# c\n%s toolkit/doc.md  # placeholder in docs\n' "$H" >"$ALLOWLIST"
imp toolkit "$PH_COMMIT"
[ "$rc" = 0 ] && ok || bad "an allowlisted placeholder passes: $(cat "$T/imp.out")"
(cmd_verify) >"$T/v.out" 2>&1 && ok || bad "verify passes with the allowlisted placeholder: $(cat "$T/v.out")"
: >"$ALLOWLIST"
(cmd_verify) >"$T/v.out" 2>&1 && bad "verify must re-scan: without the entry it fails" || ok
imp toolkit "$GOOD"; [ "$rc" = 0 ] || bad "back to the good snapshot"
mark

# Wrong commits and bad arguments.
imp toolkit "$(printf '%040d' 7 | tr 0 a)"; refused "a commit that doesn't exist" 1
grep -q 'could not fetch' "$T/imp.out" && ok || bad "wrong commit: says it couldn't fetch"
imp toolkit "${GOOD:0:12}"; refused "a short SHA" 1
imp toolkit "$(printf '%s' "$GOOD" | tr a-f A-F)"; refused "an uppercase SHA" 1
imp toolkit "$GOOD extra"; refused "a SHA with junk" 1
imp other "$GOOD"; refused "an unknown snapshot name" 1
imp toolkit; refused "no commit" 1
# The commit's tree object instead of the commit: not a commit.
imp toolkit "$("${SG[@]}" rev-parse "$GOOD^{tree}")"; refused "a tree id instead of a commit" 1
# A real commit that isn't on the default branch (an unmerged branch, a PR head): refused.
OFF="$(off_branch "$("${SG[@]}" rev-parse "$GOOD^{tree}")")"
imp toolkit "$OFF"; refused "a commit that is not on the default branch"
grep -q 'not on Saturday-Drive/nf-e2e-testing-toolkit.s default branch (main)' "$T/imp.out" && ok || bad "off-branch: says why: $(cat "$T/imp.out")"
# An older commit still on main's history is fine (pinning an earlier reviewed commit).
OLD="$GOOD"; NEWER="$(with_extra "100644 newer.txt $JUNK")"
imp toolkit "$OLD"; [ "$rc" = 0 ] && ok || bad "an older commit on main imports: $(cat "$T/imp.out")"
mark

# ---------------------------------------------------------------- check: provenance against the source

(cmd_check toolkit) >"$T/c.out" 2>&1 && ok || bad "check: a fresh import matches its source: $(cat "$T/c.out")"
grep -q 'is exactly Saturday-Drive/nf-e2e-testing-toolkit@' "$T/c.out" && ok || bad "check: says so"
# A PR edits a file AND rewrites the lock hash to match: verify passes, check doesn't.
printf 'evil\n' >>"$D/lib/index.js"
jq --arg h "$(tree_hash "$D")" --argjson f "$(find "$D" -type f | wc -l)" '.tree_sha256 = $h | .files = $f' "$L" >"$T/l.json" && cp "$T/l.json" "$L"
(cmd_verify) >/dev/null 2>&1 && ok || bad "verify alone can't see a matching hand edit (expected)"
(cmd_check toolkit) >"$T/c.out" 2>&1 && bad "check: an edit with a rewritten lock must fail" || ok
grep -q 'MISMATCH' "$T/c.out" && ok || bad "check: says MISMATCH"
# A lock pointed at a commit that isn't on main fails check too.
imp toolkit "$GOOD"
jq --arg c "$OFF" '.source_commit = $c' "$L" >"$T/l.json" && cp "$T/l.json" "$L"
(cmd_check toolkit) >"$T/c.out" 2>&1 && bad "check: an off-branch source_commit must fail" || ok
imp toolkit "$GOOD"; mark
(cmd_check other) >/dev/null 2>&1 && bad "check: unknown name must fail" || ok

# The scan fails closed when it can't read the directory.
(scan_tree "$T/does-not-exist" "x/") >"$T/s.out" 2>&1 && bad "scan: a missing directory must fail, not pass as 'no hits'" || ok
# More credential formats.
JWT="ey""JhbGciOiJIUzI1NiJ9.ey""JzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl"
imp toolkit "$(with_extra "100644 jwt.txt $(blob "token: $JWT")")"; refused "a JWT"
imp toolkit "$(with_extra "100644 hook.txt $(blob "https://hooks.slack"".com/services/T0000/B0000/abcdefghijklmnopqrstuvwx")")"; refused "a Slack webhook URL"

# ---------------------------------------------------------------- a person, not automation

(unset -f is_tty; is_tty() { [ -t 0 ] && [ -t 1 ]; }; cmd_import toolkit "$GOOD") </dev/null >"$T/imp.out" 2>&1; rc=$?
refused "no terminal"
grep -q 'not running in a terminal' "$T/imp.out" && ok || bad "no terminal: says why"
for v in CI GITHUB_ACTIONS BUILDKITE; do
	(export "$v=true"; cmd_import toolkit "$GOOD") >"$T/imp.out" 2>&1; rc=$?
	refused "$v set"
	grep -q "inside CI ($v is set)" "$T/imp.out" && ok || bad "$v: says why"
done
# Executed for real (not sourced) with no TTY: refused before any fetch.
bash "$HERE/sync.sh" import toolkit "$GOOD" </dev/null >"$T/imp.out" 2>&1; rc=$?
[ "$rc" = 3 ] && ok || bad "the real script without a TTY: rc $rc"
grep -q 'Fetching' "$T/imp.out" && bad "the real script fetched before the TTY check" || ok

# ---------------------------------------------------------------- verify catches hand edits

(cmd_verify) >/dev/null 2>&1 && ok || bad "verify: clean state passes"
printf ' ' >>"$D/README.md"
(cmd_verify) >"$T/v.out" 2>&1 && bad "verify: a hand edit must fail" || ok
grep -q 'changed by hand' "$T/v.out" && ok || bad "verify: says the files were changed by hand"
imp toolkit "$GOOD"
chmod +x "$D/README.md"; (cmd_verify) >/dev/null 2>&1 && bad "verify: an executable-bit change must fail" || ok; chmod -x "$D/README.md"
touch "$D/new.js"; (cmd_verify) >/dev/null 2>&1 && bad "verify: an added file must fail" || ok; rm "$D/new.js"
ln -s README.md "$D/l"; (cmd_verify) >/dev/null 2>&1 && bad "verify: a symlink must fail" || ok; rm "$D/l"
mkdir "$E2E_DIR/stray"; (cmd_verify) >/dev/null 2>&1 && bad "verify: a stray entry in wp/e2e must fail" || ok; rmdir "$E2E_DIR/stray"
cp "$L" "$T/lock.bak"
jq '.source_repository = "Saturday-Drive/elsewhere"' "$T/lock.bak" >"$L"; (cmd_verify) >/dev/null 2>&1 && bad "verify: a lock naming another repo must fail" || ok
jq '.source_commit = "main"' "$T/lock.bak" >"$L"; (cmd_verify) >/dev/null 2>&1 && bad "verify: a lock without a full SHA must fail" || ok
rm "$L"; (cmd_verify) >/dev/null 2>&1 && bad "verify: a snapshot without its lock must fail" || ok
cp "$T/lock.bak" "$L"
(cmd_verify) >/dev/null 2>&1 && ok || bad "verify: restored state passes"

printf 'test-sync: %d passed, %d failed\n' "$pass" "$fail"
[ "$fail" = 0 ]
