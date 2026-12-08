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
hasnt() { if grep -qF -- "$2" "$3" 2>/dev/null; then bad "$1: '$2' in $3"; else ok; fi; }

export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1

# Fake gh: logs its arguments; answers from files the test writes.
mkdir -p "$T/bin"
cat > "$T/bin/gh" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE/gh.log"
case "$1 $2" in
	"pr list") cat "$FAKE/pr" 2>/dev/null; exit 0 ;;
	"pr view") cat "$FAKE/review" 2>/dev/null; exit 0 ;;
	"pr create") exit "$(cat "$FAKE/create-rc" 2>/dev/null || echo 0)" ;;
	"pr edit") cp "${@: -1}" "$FAKE/last-body.md"; exit 0 ;;
	"issue list") cat "$FAKE/issue" 2>/dev/null; exit 0 ;;
	*) exit 0 ;;
esac
SH
chmod +x "$T/bin/gh"
export PATH="$T/bin:$PATH" FAKE="$T" GH_TOKEN=fake-token REPO=Saturday-Drive/sd-runner-rack

d() { printf 'sha256:%s' "$(printf "%064d" 0 | tr 0 "$1")"; }   # a fake digest of one repeated hex char

# The "GitHub" repo: main with pin files shaped like the real ones, and one other file.
git init -q --bare -b main "$T/remote.git"
git clone -q "$T/remote.git" "$T/seed" 2>/dev/null
mapfile -t PINS < <(bash "$S" --pin-files)
for f in "${PINS[@]}"; do mkdir -p "$T/seed/$(dirname "$f")"; done
printf '{\n  "runnerVersion": "2.338.2",\n  "flavors": [ { "image": "sdrr-base", "digest": "%s" } ]\n}\n' "$(d a)" > "$T/seed/images/flavors.json"
printf 'export const OUR_IMAGE_DIGESTS = Object.freeze({\n  "sdrr-unbound": "%s",\n  "sdrr-cache-mirror": null,\n} as const);\nexport const LIMIT = 4;\n' "$(d b)" > "$T/seed/packages/mirrors/src/catalog.ts"
printf '{\n  "images": { "base": "ghcr.io/saturday-drive/sdrr-base@%s" },\n  "runner_version": "2.338.2"\n}\n' "$(d a)" > "$T/seed/config/rack.draft.json"
printf '{\n  "rack_config_version": 1,\n  "images": { "base": "ghcr.io/saturday-drive/sdrr-base@%s" }\n}\n' "$(d a)" > "$T/seed/config/rack.json"
printf 'for ref in \\\n  sdrr-base@%s; do\n  cosign verify "$ref" \\\n    --certificate-identity %s\n' "$(d a)" "'https://github.com/Saturday-Drive/sd-runner-rack/.github/workflows/images.yml@refs/heads/main'" > "$T/seed/docs/MANUAL-CHECKLIST.md"
printf 'readme\n' > "$T/seed/README.md"
git -C "$T/seed" add -A && git -C "$T/seed" commit -q -m main && git -C "$T/seed" push -q origin main
MAIN="$(git -C "$T/remote.git" rev-parse main)"

# A fresh checkout of main (or of <rev>), like actions/checkout with fetch-depth 0.
clone() { local w; w="$(mktemp -d "$T/w.XXXXXX")"; git clone -q "$T/remote.git" "$w"; [ -z "${1:-}" ] || git -C "$w" checkout -q "$1"; echo "$w"; }
# A patch made the way pin-digests makes it: edit, then git diff --binary.
patch() { # <name> <edit command...>
	local w; w="$(clone)"; ( cd "$w" && eval "${*:2}" && git add -N . && git diff HEAD --binary ) > "$T/$1.patch"
}
run() { # <workdir> <patch> [run-id] -> exit code; output in $T/out
	: > "$T/gh.log"
	( cd "$1" && bash "$S" "$2" "$T/body.md" "${3:-4242}" ) > "$T/out" 2>&1
}
branch_sha() { git -C "$T/remote.git" rev-parse -q --verify refs/heads/bot/image-digests 2>/dev/null || echo none; }
sub() { sed -i "s/$1/$2/g" "${@:3}"; }   # <from> <to> <files...>
printf 'the PR body\n' > "$T/body.md"

# 1. Nothing changed: no push, no gh call.
: > "$T/empty.patch"
run "$(clone)" "$T/empty.patch"; eq "empty patch: exit" "$?" 0
has "empty patch: says so" "already match" "$T/out"
eq "empty patch: no gh call" "$(wc -c < "$T/gh.log")" 0
eq "empty patch: no branch" "$(branch_sha)" none

# 2. A pin change, no branch yet: pushed on top of main, PR created, hooks never run.
patch flavors "sub '$(d a)' '$(d c)' images/flavors.json config/rack.draft.json config/rack.json docs/MANUAL-CHECKLIST.md; sub 'rack_config_version\": 1' 'rack_config_version\": 2' config/rack.json; sub 2.338.2 2.339.0 images/flavors.json config/rack.draft.json"
W="$(clone)"
printf '#!/bin/sh\ntouch "%s/hook-ran"\n' "$T" > "$W/.git/hooks/pre-commit"; cp "$W/.git/hooks/pre-commit" "$W/.git/hooks/pre-push"
chmod +x "$W/.git/hooks/pre-commit" "$W/.git/hooks/pre-push"
run "$W" "$T/flavors.patch"; eq "first PR: exit" "$?" 0
B1="$(branch_sha)"
if [ "$B1" != none ]; then ok; else bad "first PR: branch not pushed: $(cat "$T/out")"; fi
eq "first PR: on top of main" "$(git -C "$T/remote.git" rev-parse "$B1^" 2>/dev/null)" "$MAIN"
eq "first PR: only pin files" "$(git -C "$T/remote.git" diff --name-only "$MAIN" "$B1" | tr '\n' ' ')" "config/rack.draft.json config/rack.json docs/MANUAL-CHECKLIST.md images/flavors.json "
eq "first PR: main untouched" "$(git -C "$T/remote.git" rev-parse main)" "$MAIN"
has "first PR: gh pr create" "pr create --repo Saturday-Drive/sd-runner-rack --head bot/image-digests --base main --title images: pin the digests published by run 4242 --body-file" "$T/gh.log"
has "first PR: only the bot's PR is looked up" "pr list --repo Saturday-Drive/sd-runner-rack --head bot/image-digests --base main --state open --author app/github-actions" "$T/gh.log"
if [ -e "$T/hook-ran" ]; then bad "a git hook ran with the token in the environment"; else ok; fi

# 3. Same change again (a re-run): no push; the open PR is edited, with the fixed verify identity.
echo 7 > "$T/pr"
run "$(clone)" "$T/flavors.patch"; eq "re-run: exit" "$?" 0
has "re-run: no rewrite" "already has the same tree" "$T/out"
eq "re-run: branch unchanged" "$(branch_sha)" "$B1"
has "re-run: PR edited" "pr edit 7 --repo Saturday-Drive/sd-runner-rack" "$T/gh.log"
hasnt "re-run: no second PR" "pr create" "$T/gh.log"
has "body: the PR's own text" "the PR body" "$T/last-body.md"
has "body: the fixed identity" "--certificate-identity 'https://github.com/Saturday-Drive/sd-runner-rack/.github/workflows/images.yml@refs/heads/main' --certificate-oidc-issuer https://token.actions.githubusercontent.com" "$T/last-body.md"
eq "body: the caller's file is not modified" "$(cat "$T/body.md")" "the PR body"

# 4. Newer digests on a newer main: the one branch is rewritten (leased), still one PR.
OLD="$(clone)"   # a checkout of main as it is now, for case 6
git -C "$T/seed" pull -q; printf 'more\n' >> "$T/seed/README.md"; git -C "$T/seed" commit -qam newer; git -C "$T/seed" push -q origin main
MAIN2="$(git -C "$T/remote.git" rev-parse main)"
patch newer "sub '$(d a)' '$(d d)' images/flavors.json config/rack.draft.json config/rack.json docs/MANUAL-CHECKLIST.md; sub '$(d b)' '$(d e)' packages/mirrors/src/catalog.ts"
run "$(clone)" "$T/newer.patch"; eq "update: exit" "$?" 0
B2="$(branch_sha)"
if [ "$B2" != "$B1" ] && [ "$B2" != none ]; then ok; else bad "update: branch not rewritten: $(cat "$T/out")"; fi
eq "update: on the newer main" "$(git -C "$T/remote.git" rev-parse "$B2^")" "$MAIN2"
eq "update: main untouched" "$(git -C "$T/remote.git" rev-parse main)" "$MAIN2"
has "update: PR edited" "pr edit 7" "$T/gh.log"

# 5. An approved PR is never rewritten: a comment instead.
echo APPROVED > "$T/review"
patch approved "sub '$(d a)' '$(d f)' images/flavors.json config/rack.draft.json config/rack.json docs/MANUAL-CHECKLIST.md"
run "$(clone)" "$T/approved.patch"; eq "approved: exit" "$?" 0
eq "approved: branch unchanged" "$(branch_sha)" "$B2"
has "approved: commented" "pr comment 7 --repo Saturday-Drive/sd-runner-rack --body Run 4242 published newer digests, but this PR is approved" "$T/gh.log"
hasnt "approved: PR body not replaced" "pr edit" "$T/gh.log"
rm -f "$T/review"

# 6. An older run finishing late (its main is behind the branch's base): never steps back.
patch late "sub '$(d a)' '$(d 1)' images/flavors.json config/rack.draft.json config/rack.json docs/MANUAL-CHECKLIST.md"
git -C "$OLD" checkout -q "$MAIN"
run "$OLD" "$T/late.patch"; eq "late older run: exit" "$?" 0
eq "late older run: branch unchanged" "$(branch_sha)" "$B2"
has "late older run: says why" "an older run finishing late" "$T/out"

# 6b. A person merged main into the branch (to start CI; PR #66, 2026-12): the
# branch head's first parent is then the bot's own pin commit, which is never
# on main. A newer run must still rewrite it, not take itself for a late run.
git -C "$T/seed" pull -q; printf 'third\n' >> "$T/seed/README.md"; git -C "$T/seed" commit -qam third; git -C "$T/seed" push -q origin main
MAIN3="$(git -C "$T/remote.git" rev-parse main)"
H="$(clone bot/image-digests)"
git -C "$H" merge -q --no-edit origin/main && git -C "$H" push -q origin HEAD:refs/heads/bot/image-digests
MERGED="$(branch_sha)"
eq "merged main: the branch's first parent is the pin commit" "$(git -C "$T/remote.git" rev-parse "$MERGED^1")" "$B2"
patch aftermerge "sub '$(d a)' '$(d 5)' images/flavors.json config/rack.draft.json config/rack.json docs/MANUAL-CHECKLIST.md"
run "$(clone)" "$T/aftermerge.patch"; eq "after a merge of main: exit" "$?" 0
B3="$(branch_sha)"
if [ "$B3" != "$MERGED" ]; then ok; else bad "after a merge of main: branch left stale: $(cat "$T/out")"; fi
hasnt "after a merge of main: not taken for a late run" "an older run finishing late" "$T/out"
eq "after a merge of main: rebuilt on the newest main" "$(git -C "$T/remote.git" rev-parse "$B3^")" "$MAIN3"
eq "after a merge of main: one pin commit, no merge left" "$(git -C "$T/remote.git" rev-list --count "$MAIN3..$B3")" 1
# ...and a late run from before that merge still never steps back.
run "$(clone "$MAIN")" "$T/late.patch"; eq "late run after a merge: exit" "$?" 0
eq "late run after a merge: branch unchanged" "$(branch_sha)" "$B3"
has "late run after a merge: says why" "an older run finishing late" "$T/out"
B2="$B3"   # later cases check the branch is untouched against this
rm -f "$T/pr"

# 7. Refusals (negative cases): nothing pushed, no gh call, checkout untouched.
patch readme "printf 'x\n' > README.md; sub '$(d a)' '$(d 2)' images/flavors.json"
patch create "printf 'x\n' > images/new.json"
patch delete "git rm -q config/rack.json"
patch workflow "mkdir -p .github/workflows && printf 'x\n' > .github/workflows/evil.yml"
patch code "sub 'LIMIT = 4' 'LIMIT = 5' packages/mirrors/src/catalog.ts"
patch identity "sub 'certificate-identity ' 'certificate-identity-regexp .* #' docs/MANUAL-CHECKLIST.md"
patch addline "sub '$(d a)' '$(d 3)' images/flavors.json; printf 'injected\n' >> images/flavors.json"
patch dropline "sed -i '/runnerVersion/d' images/flavors.json"
# A published-but-unpinned image (a null line) can only get its first pin from a person, never the bot.
patch pinnull "sub '\"sdrr-cache-mirror\": null,' '\"sdrr-cache-mirror\": \"$(d 4)\",' packages/mirrors/src/catalog.ts"
patch digestcode "sub '\"sdrr-unbound\": \"$(d b)\",' '\"sdrr-unbound\": evil(\"$(d b)\"),' packages/mirrors/src/catalog.ts"
for c in readme create delete workflow code identity addline dropline digestcode pinnull; do
	W="$(clone)"; run "$W" "$T/$c.patch"; rc=$?
	if [ "$rc" = 1 ]; then ok; else bad "$c: exit $rc, want 1: $(cat "$T/out")"; fi
	eq "$c: branch untouched" "$(branch_sha)" "$B2"
	eq "$c: no gh call" "$(wc -c < "$T/gh.log")" 0
	if grep -qE "outside the pin files|creates, deletes|more than pin values" "$T/out"; then ok; else bad "$c: wrong reason: $(cat "$T/out")"; fi
	case "$c" in readme|create|delete|workflow)
		# Refused BEFORE git apply: the checkout is exactly as it was.
		eq "$c: checkout untouched" "$(git -C "$W" status --porcelain)" "" ;;
	esac
done
W="$(clone)"; printf 'dirty\n' > "$W/README.md"
run "$W" "$T/newer.patch"; eq "dirty checkout: exit" "$?" 1
has "dirty checkout: says so" "isn't clean" "$T/out"
W="$(clone)"; printf 'x\n' > "$T/garbage.patch"
run "$W" "$T/garbage.patch"; rc=$?; if [ "$rc" != 0 ]; then ok; else bad "garbage patch accepted"; fi
eq "garbage: branch untouched" "$(branch_sha)" "$B2"
run "$(clone)" "$T/newer.patch" "12; rm -rf /"; eq "bad run id: exit" "$?" 1
( cd "$(clone)" && GH_TOKEN='' bash "$S" "$T/newer.patch" "$T/body.md" 1 ) >/dev/null 2>&1; eq "no token: refused" "$?" 1
( cd "$(clone)" && REPO='a/b c' bash "$S" "$T/newer.patch" "$T/body.md" 1 ) >/dev/null 2>&1; eq "bad REPO: refused" "$?" 1
: > "$T/empty-body.md"
( cd "$(clone)" && bash "$S" "$T/newer.patch" "$T/empty-body.md" 1 ) >/dev/null 2>&1; eq "empty body: refused" "$?" 1

# 8. Actions may not open PRs: one bot issue, created, then kept current.
git -C "$T/remote.git" update-ref -d refs/heads/bot/image-digests
echo 1 > "$T/create-rc"
run "$(clone)" "$T/newer.patch"; eq "issue fallback: exit" "$?" 0
has "issue fallback: issue created" "issue create --repo Saturday-Drive/sd-runner-rack --title Pin image digests" "$T/gh.log"
has "issue fallback: only the bot's issue is looked up" "issue list --repo Saturday-Drive/sd-runner-rack --state open --author app/github-actions" "$T/gh.log"
echo 3 > "$T/issue"
patch newest "sub '$(d a)' '$(d 4)' images/flavors.json config/rack.draft.json config/rack.json docs/MANUAL-CHECKLIST.md"
run "$(clone)" "$T/newest.patch"; eq "issue update: exit" "$?" 0
has "issue update: issue edited" "issue edit 3 --repo Saturday-Drive/sd-runner-rack" "$T/gh.log"
hasnt "issue update: no second issue" "issue create" "$T/gh.log"

# 9. Usage.
bash "$S" >/dev/null 2>&1; eq "usage: exit" "$?" 1
eq "--pin-files" "$(bash "$S" --pin-files | tr '\n' ' ')" "images/flavors.json packages/mirrors/src/catalog.ts config/rack.draft.json config/rack.json docs/MANUAL-CHECKLIST.md "

printf 'open-pin-pr: %d passed, %d failed\n' "$pass" "$fail"
[ "$fail" = 0 ]
