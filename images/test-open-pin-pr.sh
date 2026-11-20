#!/usr/bin/env bash
# Offline tests for images/open-pin-pr.sh: a local bare repo stands in for
# GitHub's, a fake gh records every call. No network, no token, no root.
# Run: bash images/test-open-pin-pr.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
S="$HERE/open-pin-pr.sh"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }
eq()  { if [ "$2" = "$3" ]; then ok; else bad "$1: got '$2', want '$3'"; fi; }
has() { if grep -qF -- "$2" "$3" 2>/dev/null; then ok; else bad "$1: '$2' not in $3"; fi; }

export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1

# Fake gh: logs its arguments; answers from files the test writes.
mkdir -p "$T/bin"
cat > "$T/bin/gh" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE/gh.log"
case "$1 $2" in
	"pr list") cat "$FAKE/pr" 2>/dev/null; exit 0 ;;
	"pr create") exit "$(cat "$FAKE/create-rc" 2>/dev/null || echo 0)" ;;
	"issue list") cat "$FAKE/issue" 2>/dev/null; exit 0 ;;
	*) exit 0 ;;
esac
SH
chmod +x "$T/bin/gh"
export PATH="$T/bin:$PATH" FAKE="$T" GH_TOKEN=fake-token REPO=Saturday-Drive/sd-runner-rack

# The "GitHub" repo: main with the pin files and one other file.
git init -q --bare -b main "$T/remote.git"
git clone -q "$T/remote.git" "$T/seed" 2>/dev/null
mapfile -t PINS < <(bash "$S" --pin-files)
for f in "${PINS[@]}" README.md; do mkdir -p "$T/seed/$(dirname "$f")"; printf 'old %s\n' "$f" > "$T/seed/$f"; done
git -C "$T/seed" add -A && git -C "$T/seed" commit -q -m main && git -C "$T/seed" push -q origin main
MAIN="$(git -C "$T/remote.git" rev-parse main)"

# A fresh checkout of main, like actions/checkout (mktemp: called in $(...), so no counter).
clone() { local w; w="$(mktemp -d "$T/w.XXXXXX")"; git clone -q "$T/remote.git" "$w"; echo "$w"; }
# A patch made the way pin-digests makes it: edit, git diff --binary, reset.
patch() { # <name> <edit command...>
	local w; w="$(clone)"; ( cd "$w" && eval "${*:2}" && git add -N . && git diff HEAD --binary ) > "$T/$1.patch"
}
run() { # <workdir> <patch> [run-id] -> exit code; output in $T/out
	: > "$T/gh.log"
	( cd "$1" && bash "$S" "$2" "$T/body.md" "${3:-4242}" ) > "$T/out" 2>&1
}
branch_sha() { git -C "$T/remote.git" rev-parse -q --verify refs/heads/bot/image-digests 2>/dev/null || echo none; }
printf 'the PR body\n' > "$T/body.md"

# 1. Nothing changed: no push, no gh call.
: > "$T/empty.patch"
run "$(clone)" "$T/empty.patch"; eq "empty patch: exit" "$?" 0
has "empty patch: says so" "already match" "$T/out"
eq "empty patch: no gh call" "$(wc -c < "$T/gh.log")" 0
eq "empty patch: no branch" "$(branch_sha)" none

# 2. A pin change, no branch yet: pushed on top of main, PR created.
patch flavors "printf 'new digest\n' > images/flavors.json"
W="$(clone)"
printf '#!/bin/sh\ntouch "%s/hook-ran"\n' "$T" > "$W/.git/hooks/pre-commit"; cp "$W/.git/hooks/pre-commit" "$W/.git/hooks/pre-push"
chmod +x "$W/.git/hooks/pre-commit" "$W/.git/hooks/pre-push"
run "$W" "$T/flavors.patch"; eq "first PR: exit" "$?" 0
B1="$(branch_sha)"
if [ "$B1" != none ]; then ok; else bad "first PR: branch not pushed: $(cat "$T/out")"; fi
eq "first PR: on top of main" "$(git -C "$T/remote.git" rev-parse "$B1^" 2>/dev/null)" "$MAIN"
eq "first PR: only the pin file" "$(git -C "$T/remote.git" diff --name-only "$MAIN" "$B1")" "images/flavors.json"
eq "first PR: main untouched" "$(git -C "$T/remote.git" rev-parse main)" "$MAIN"
has "first PR: gh pr create" "pr create --repo Saturday-Drive/sd-runner-rack --head bot/image-digests --base main --title images: pin the digests published by run 4242 --body-file $T/body.md" "$T/gh.log"
if [ -e "$T/hook-ran" ]; then bad "a git hook ran with the token in the environment"; else ok; fi

# 3. Same change again (a re-run): no push; the open PR is edited.
echo 7 > "$T/pr"
run "$(clone)" "$T/flavors.patch"; eq "re-run: exit" "$?" 0
has "re-run: no rewrite" "already holds exactly this change" "$T/out"
eq "re-run: branch unchanged" "$(branch_sha)" "$B1"
has "re-run: PR edited" "pr edit 7 --repo Saturday-Drive/sd-runner-rack" "$T/gh.log"
if grep -q "pr create" "$T/gh.log"; then bad "re-run: a second PR was created"; else ok; fi

# 4. Newer digests: the one branch is rewritten (leased), still one PR.
patch flavors2 "printf 'newer digest\n' > images/flavors.json; printf 'new\n' > packages/mirrors/src/catalog.ts"
run "$(clone)" "$T/flavors2.patch"; eq "update: exit" "$?" 0
B2="$(branch_sha)"
if [ "$B2" != "$B1" ] && [ "$B2" != none ]; then ok; else bad "update: branch not rewritten: $(cat "$T/out")"; fi
eq "update: both pin files" "$(git -C "$T/remote.git" diff --name-only "$MAIN" "$B2" | tr '\n' ' ')" "images/flavors.json packages/mirrors/src/catalog.ts "
eq "update: main untouched" "$(git -C "$T/remote.git" rev-parse main)" "$MAIN"
has "update: PR edited" "pr edit 7" "$T/gh.log"
rm -f "$T/pr"

# 5. Refusals (negative cases): nothing pushed, no gh call.
patch readme "printf 'x\n' > README.md; printf 'y\n' > images/flavors.json"
patch create "printf 'x\n' > images/new.json"
patch delete "git rm -q config/rack.json"
patch workflow "mkdir -p .github/workflows && printf 'x\n' > .github/workflows/evil.yml"
patch hook "printf 'x\n' > docs/MANUAL-CHECKLIST.md" # fine on its own; used for the dirty-tree case
for c in readme create delete workflow; do
	W="$(clone)"; run "$W" "$T/$c.patch"; rc=$?
	if [ "$rc" = 1 ]; then ok; else bad "$c: exit $rc, want 1: $(cat "$T/out")"; fi
	eq "$c: branch untouched" "$(branch_sha)" "$B2"
	eq "$c: no gh call" "$(wc -c < "$T/gh.log")" 0
	if grep -qE "outside the pin files|creates, deletes" "$T/out"; then ok; else bad "$c: wrong reason: $(cat "$T/out")"; fi
	# Refused BEFORE git apply: the checkout is exactly as it was.
	eq "$c: checkout untouched" "$(git -C "$W" status --porcelain)" ""
done
W="$(clone)"; printf 'dirty\n' > "$W/README.md"
run "$W" "$T/hook.patch"; eq "dirty checkout: exit" "$?" 1
has "dirty checkout: says so" "isn't clean" "$T/out"
W="$(clone)"; printf 'x\n' > "$T/garbage.patch"
run "$W" "$T/garbage.patch"; rc=$?; if [ "$rc" != 0 ]; then ok; else bad "garbage patch accepted"; fi
eq "garbage: branch untouched" "$(branch_sha)" "$B2"
run "$(clone)" "$T/flavors.patch" "12; rm -rf /"; eq "bad run id: exit" "$?" 1
( cd "$(clone)" && GH_TOKEN='' bash "$S" "$T/flavors.patch" "$T/body.md" 1 ) >/dev/null 2>&1; eq "no token: refused" "$?" 1
( cd "$(clone)" && REPO='a/b c' bash "$S" "$T/flavors.patch" "$T/body.md" 1 ) >/dev/null 2>&1; eq "bad REPO: refused" "$?" 1
: > "$T/empty-body.md"
( cd "$(clone)" && bash "$S" "$T/flavors.patch" "$T/empty-body.md" 1 ) >/dev/null 2>&1; eq "empty body: refused" "$?" 1

# 6. Actions may not open PRs: one issue, created, then kept current.
git -C "$T/remote.git" update-ref -d refs/heads/bot/image-digests
echo 1 > "$T/create-rc"
run "$(clone)" "$T/flavors.patch"; eq "issue fallback: exit" "$?" 0
has "issue fallback: issue created" "issue create --repo Saturday-Drive/sd-runner-rack --title Pin image digests" "$T/gh.log"
echo 3 > "$T/issue"
patch flavors3 "printf 'newest\n' > images/flavors.json"
run "$(clone)" "$T/flavors3.patch"; eq "issue update: exit" "$?" 0
has "issue update: issue edited" "issue edit 3 --repo Saturday-Drive/sd-runner-rack" "$T/gh.log"
if grep -q "issue create" "$T/gh.log"; then bad "issue update: a second issue was created"; else ok; fi

# 7. Usage.
bash "$S" >/dev/null 2>&1; eq "usage: exit" "$?" 1
eq "--pin-files" "$(bash "$S" --pin-files | tr '\n' ' ')" "images/flavors.json packages/mirrors/src/catalog.ts config/rack.draft.json config/rack.json docs/MANUAL-CHECKLIST.md "

printf 'open-pin-pr: %d passed, %d failed\n' "$pass" "$fail"
[ "$fail" = 0 ]
