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
# Within those files only pin VALUES may change: each removed line must
# equal its added line once digests, x.y.z versions and rack_config_version
# are blanked. So a bad patch can't touch code, add lines or loosen the 6.3
# cosign loop; the PR body ends with the fixed verify identity from here.
#
# No change: says so and exits 0. Otherwise it commits the pin files on top
# of the checked-out commit of main (hooks off), pushes bot/image-digests (a
# new branch, or, when it differs, a rewrite leased on the sha it just saw:
# refused if anyone else pushed in between), then edits the bot's open PR or
# creates one. A rewrite never steps back to an older main (a late, older
# run leaves the branch alone) and never replaces digests under an approved
# review (it comments instead). If Actions may not create PRs here, it keeps
# ONE open bot issue current instead. It never pushes main: pins reach main
# only when a person merges the PR. Needs full history (fetch-depth: 0).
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

# And what changed in them: only pin values. Every removed line must equal its
# added line once digests (sha256:<64 hex>), x.y.z versions and the
# rack_config_version number are blanked, in order, per file. So the patch
# can't add or drop a line, touch code in catalog.ts, or change the 6.3
# cosign loop's identity or issuer: the check the reviewer relies on.
normalize() { sed -E 's/sha256:[0-9a-f]{64}/<DIGEST>/g; s/[0-9]+\.[0-9]+\.[0-9]+/<VERSION>/g; s/("rack_config_version": )[0-9]+/\1<N>/'; }
while read -r f; do
	git diff -U0 --no-color -- "$f" | awk '/^-/ && !/^--- / { print substr($0, 2) }' | normalize > "$tmp/removed"
	git diff -U0 --no-color -- "$f" | awk '/^\+/ && !/^\+\+\+ / { print substr($0, 2) }' | normalize > "$tmp/added"
	cmp -s "$tmp/removed" "$tmp/added" \
		|| die "$f: the patch changes more than pin values (digests, versions, rack_config_version): $(diff "$tmp/removed" "$tmp/added" | head -4 | tr '\n' ' ')"
done < "$tmp/changed"

title="images: pin the digests published by run $run_id"
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git switch -q -c "$branch"
xargs -a "$tmp/changed" git add --
git commit -q --no-verify -m "$title"

# The reviewer's check, from this trusted script, not from the patch's body
# or the patch's copy of the doc.
cp "$body" "$tmp/body.md"; body="$tmp/body.md"
cat >> "$body" <<'MD'

---
Verify with exactly this identity and issuer (fixed in images/open-pin-pr.sh, not taken from this PR's diff): `--certificate-identity 'https://github.com/Saturday-Drive/sd-runner-rack/.github/workflows/images.yml@refs/heads/main' --certificate-oidc-issuer https://token.actions.githubusercontent.com`. The bot checked that this PR changes only digests, versions and `rack_config_version`, in the pin files.
MD

# Only the bot's own PR (a fork can use the same branch name).
pr="$(gh pr list --repo "$REPO" --head "$branch" --base main --state open --author app/github-actions --json number --jq '.[0].number // empty')"

auth="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 -w0)"
heads="$(git -c "http.extraheader=$auth" ls-remote --heads origin "refs/heads/$branch")"
remote="$(cut -f1 <<< "$heads")"
if [ -z "$remote" ]; then
	git -c "http.extraheader=$auth" push -q origin "HEAD:refs/heads/$branch"
	echo "pushed $branch"
else
	git -c "http.extraheader=$auth" fetch -q --no-tags origin "$remote"
	if git diff --quiet "$remote" HEAD; then
		echo "$branch already has the same tree"
	else
		# Never step back: an older publish (of an older main) finishing late
		# must not replace pins built from a newer main.
		# The branch's base is the newest commit of main it contains, read
		# against main as it is NOW (fetched here: the checkout's origin/main
		# is as old as this run). Not "$remote^": once a person merges main
		# into the branch, its first parent is the bot's own pin commit,
		# which a squash merge never puts on main, and every later run would
		# take itself for a late one and leave the PR stale for good.
		git -c "http.extraheader=$auth" fetch -q --no-tags origin refs/heads/main
		main_now="$(git rev-parse FETCH_HEAD)"
		base="$(git merge-base "$remote" "$main_now" || true)"
		[ -n "$base" ] || die "$branch shares no history with main: leaving it for a person"
		if ! git merge-base --is-ancestor "$base" HEAD; then
			echo "$branch is built on $base, which isn't in this run's history (an older run finishing late): leaving it"
			exit 0
		fi
		# Never swap digests under an approval: say so on the PR instead.
		if [ -n "$pr" ] && [ "$(gh pr view "$pr" --repo "$REPO" --json reviewDecision --jq '.reviewDecision')" = "APPROVED" ]; then
			gh pr comment "$pr" --repo "$REPO" --body "Run $run_id published newer digests, but this PR is approved, so the branch was NOT rewritten. Merge it as approved (the next publish opens a new PR), or close it to get the newer pins."
			echo "PR #$pr is approved: not rewriting $branch"
			exit 0
		fi
		# The bot owns this branch: rebuild it on this commit of main. The
		# lease refuses if anyone else pushed to it since ls-remote.
		git -c "http.extraheader=$auth" push -q --force-with-lease="refs/heads/$branch:$remote" origin "HEAD:refs/heads/$branch"
		echo "updated $branch"
	fi
fi

if [ -n "$pr" ]; then
	gh pr edit "$pr" --repo "$REPO" --title "$title" --body-file "$body"
	echo "updated PR #$pr"
elif gh pr create --repo "$REPO" --head "$branch" --base main --title "$title" --body-file "$body"; then
	echo "opened the PR"
else
	# Actions may not create PRs in this repo: one open issue, kept current.
	cp "$body" "$tmp/issue.md"
	printf '\nBranch %s is pushed; open the PR by hand (Actions may not create PRs in this repo: docs/MANUAL-CHECKLIST.md 6.4).\n' "$branch" >> "$tmp/issue.md"
	issue="$(gh issue list --repo "$REPO" --state open --author app/github-actions --search 'in:title "Pin image digests"' --json number --jq '.[0].number // empty')"
	if [ -n "$issue" ]; then
		gh issue edit "$issue" --repo "$REPO" --body-file "$tmp/issue.md"
		echo "updated issue #$issue"
	else
		gh issue create --repo "$REPO" --title "Pin image digests" --body-file "$tmp/issue.md"
		echo "opened an issue"
	fi
fi
