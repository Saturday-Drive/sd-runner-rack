#!/usr/bin/env bash
# Open or update the ONE digest-pins PR (branch bot/image-digests) from the
# pin changes in the working tree (config/bump-pins.ts's patch, applied by
# the caller). Run by .github/workflows/images.yml open-pin-pr, on main only,
# in a job that runs no npm code; tested by images/test-open-pin-pr.sh
# against a local bare repo and a fake gh.
#
#   open-pin-pr.sh <pins.patch> <pr-body.md> <run-id>
#   open-pin-pr.sh --pin-files
#
#   <pins.patch>     `git diff --binary` from the read-only pin-digests job.
#                    It is checked BEFORE it is applied (only in-place edits
#                    of PIN_FILES) and the tree again after.
#   env GH_TOKEN     the workflow's GITHUB_TOKEN (contents, pull-requests,
#                    issues: write). Passed to git per call only
#                    (checkout runs with persist-credentials: false).
#   env REPO         owner/name for gh.
#
# Only PIN_FILES below may change (the same list as config/bump-pins.ts
# PIN_FILES; config/bump-pins.test.ts checks they agree). Anything else
# changed, or any untracked file, is refused (exit 1) before any commit.
#
# No change: says so and exits 0. Otherwise it commits the pin files on top
# of the checked-out commit of main (hooks off), pushes bot/image-digests (a
# new branch, or, when it differs, a rewrite leased on the sha it just saw:
# refused if anyone else pushed in between), then edits the open PR or
# creates one. If Actions may not create PRs here, it keeps ONE open issue
# current instead. It never pushes main: pins reach main only when a person
# merges the PR.
set -euo pipefail
shopt -s inherit_errexit

PIN_FILES=(images/flavors.json packages/mirrors/src/catalog.ts config/rack.draft.json config/rack.json docs/MANUAL-CHECKLIST.md)

die() { printf 'open-pin-pr: %s\n' "$*" >&2; exit 1; }

if [ "${1:-}" = "--pin-files" ]; then printf '%s\n' "${PIN_FILES[@]}"; exit 0; fi
[ "$#" = 3 ] || die "usage: open-pin-pr.sh <pins.patch> <pr-body.md> <run-id>"
patch="$1" body="$2" run_id="$3"
[[ "$run_id" =~ ^[0-9]+$ ]] || die "run id must be a number"
: "${GH_TOKEN:?GH_TOKEN is required}" "${REPO:?REPO is required}"
[[ "$REPO" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ ]] || die "REPO must be owner/name"
[ -f "$patch" ] || die "no patch file"
# No git hook runs while the token is in the environment (every git call below).
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null

branch="bot/image-digests"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
printf '%s\n' "${PIN_FILES[@]}" | sort -u > "$tmp/allowed"

[ -z "$(git status --porcelain)" ] || die "the checkout isn't clean before the patch"
if [ ! -s "$patch" ]; then echo "empty patch: pins already match the published digests"; exit 0; fi
[ -s "$body" ] || die "the PR body must exist and not be empty"

# Before applying: the patch may only modify pin files in place (no new,
# deleted, renamed or mode-changed files, nothing else).
git apply --numstat "$patch" | cut -f3- | sort -u > "$tmp/touched"
[ -s "$tmp/touched" ] || die "the patch changes nothing git can read"
extra="$(comm -13 "$tmp/allowed" "$tmp/touched")"
[ -z "$extra" ] || die "the patch touches files outside the pin files: $(tr '\n' ' ' <<< "$extra")"
if git apply --summary "$patch" | grep -qE '^ (create|delete|rename|copy|mode change)'; then
	die "the patch creates, deletes, renames or re-modes a file"
fi
git apply "$patch"

# And after: only pin files changed, nothing new appeared.
git diff --name-only | sort -u > "$tmp/changed"
extra="$(comm -13 "$tmp/allowed" "$tmp/changed")"
[ -z "$extra" ] || die "unexpected changes outside the pin files: $(tr '\n' ' ' <<< "$extra")"
untracked="$(git ls-files --others --exclude-standard)"
[ -z "$untracked" ] || die "untracked files after the patch: $(tr '\n' ' ' <<< "$untracked")"
[ -s "$tmp/changed" ] || { echo "the patch changes nothing: pins already match"; exit 0; }

title="images: pin the digests published by run $run_id"
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git switch -q -c "$branch"
xargs -a "$tmp/changed" git add --
git commit -q --no-verify -m "$title"

auth="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 -w0)"
heads="$(git -c "http.extraheader=$auth" ls-remote --heads origin "refs/heads/$branch")"
remote="$(cut -f1 <<< "$heads")"
if [ -z "$remote" ]; then
	git -c "http.extraheader=$auth" push -q origin "HEAD:refs/heads/$branch"
	echo "pushed $branch"
else
	git -c "http.extraheader=$auth" fetch -q --no-tags origin "$remote"
	if git diff --quiet "$remote" HEAD; then
		echo "$branch already holds exactly this change on this commit"
	else
		# The bot owns this branch: rebuild it on this commit of main. The
		# lease refuses if anyone else pushed to it since ls-remote.
		git -c "http.extraheader=$auth" push -q --force-with-lease="refs/heads/$branch:$remote" origin "HEAD:refs/heads/$branch"
		echo "updated $branch"
	fi
fi

pr="$(gh pr list --repo "$REPO" --head "$branch" --base main --state open --json number --jq '.[0].number // empty')"
if [ -n "$pr" ]; then
	gh pr edit "$pr" --repo "$REPO" --title "$title" --body-file "$body"
	echo "updated PR #$pr"
elif gh pr create --repo "$REPO" --head "$branch" --base main --title "$title" --body-file "$body"; then
	echo "opened the PR"
else
	# Actions may not create PRs in this repo: one open issue, kept current.
	cp "$body" "$tmp/issue.md"
	printf '\nBranch %s is pushed; open the PR by hand (Actions may not create PRs in this repo: docs/MANUAL-CHECKLIST.md 6.4).\n' "$branch" >> "$tmp/issue.md"
	issue="$(gh issue list --repo "$REPO" --state open --search 'in:title "Pin image digests"' --json number --jq '.[0].number // empty')"
	if [ -n "$issue" ]; then
		gh issue edit "$issue" --repo "$REPO" --body-file "$tmp/issue.md"
		echo "updated issue #$issue"
	else
		gh issue create --repo "$REPO" --title "Pin image digests" --body-file "$tmp/issue.md"
		echo "opened an issue"
	fi
fi
