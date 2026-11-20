#!/usr/bin/env bash
# sd-runner-rack session bootstrap. Runs on SessionStart and prints one JSON
# object: hookSpecificOutput.additionalContext is added to Claude's context,
# and (on a spare computer, not a dev clone) systemMessage tells the person
# about /join-rack. Kept short on purpose: it's paid for in every session.
# Best-effort: nothing here may block or fail the session start.

set +e
# Tests pass the Node candidates as arguments after --candidates (never an env var).
NODE_CANDIDATES=() USE_CANDIDATES=""
[ "${1:-}" = --candidates ] && { shift; NODE_CANDIDATES=("$@"); USE_CANDIDATES=1; }
cd "$(dirname "$0")/../.." || exit 0

# --- Pull before anything (Nico, 2026-11-21): PRs here are squash-merged
# fast, and work done on a stale clone conflicted or targeted a deleted
# branch. So: fetch (refs only, never the working tree), then say how far
# behind this clone is. Bounded (5 s) and best-effort: offline is fine.
# SDRR_SESSION_NO_FETCH=1 skips the fetch (tests against this repo: no network).
FETCH_STATUS=skipped
if [ -z "${SDRR_SESSION_NO_FETCH:-}" ] && git remote get-url origin >/dev/null 2>&1; then
	if timeout 5 git fetch --quiet --prune origin </dev/null >/dev/null 2>&1; then FETCH_STATUS=ok; else FETCH_STATUS=failed; fi
fi
BEHIND_UP=$(git rev-list --count 'HEAD..@{u}' 2>/dev/null)
BEHIND_MAIN=$(git rev-list --count HEAD..origin/main 2>/dev/null)
# rev-parse prints the argument itself when it fails (a gone upstream): trust its exit status only.
UPSTREAM=$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null) || UPSTREAM=""
UPSTREAM_GONE=""
# A branch that tracked something now deleted on origin (merged and removed).
if [ -z "$UPSTREAM" ] && [ -n "$(git config "branch.$(git rev-parse --abbrev-ref HEAD 2>/dev/null).merge" 2>/dev/null)" ]; then UPSTREAM_GONE=1; fi
NEEDS_PULL=""
{ [ "${BEHIND_UP:-0}" -gt 0 ] || [ "${BEHIND_MAIN:-0}" -gt 0 ] || [ -n "$UPSTREAM_GONE" ]; } 2>/dev/null && NEEDS_PULL=1

# The git lines of the context: what fetch found, and the rule.
pull_lines() {
	case "$FETCH_STATUS" in
		ok) echo "- fetched origin just now." ;;
		failed) echo "- **couldn't fetch origin** (offline, or no access): the state below may be old. Fetch and pull before running anything." ;;
	esac
	[ "${BEHIND_UP:-0}" -gt 0 ] 2>/dev/null && echo "- **$BEHIND_UP commit(s) behind its upstream \`$UPSTREAM\`: \`git pull --ff-only\` first.**"
	[ "${BEHIND_MAIN:-0}" -gt 0 ] 2>/dev/null && echo "- **$BEHIND_MAIN commit(s) behind \`origin/main\`** (see \`git log --oneline HEAD..origin/main\`): say what's new, and rebase or pull before working on it."
	[ -n "$UPSTREAM_GONE" ] && echo "- **its upstream branch is gone from origin** (merged and deleted?): check \`gh pr list --state merged\` and start again from \`origin/main\`."
	echo "- Rule (Nico, 2026-11-21): before running any command, \`git fetch --prune origin\` and \`git pull --ff-only\`, and say what's new on \`main\`."
}

# What the person is told when this clone is stale (systemMessage).
pull_message() {
	[ -n "$NEEDS_PULL" ] || return 0
	local what=()
	[ "${BEHIND_UP:-0}" -gt 0 ] 2>/dev/null && what+=("$BEHIND_UP commit(s) behind $UPSTREAM")
	[ "${BEHIND_MAIN:-0}" -gt 0 ] 2>/dev/null && what+=("$BEHIND_MAIN commit(s) behind origin/main")
	[ -n "$UPSTREAM_GONE" ] && what+=("its branch was deleted on origin")
	local s="" w
	for w in "${what[@]}"; do s="${s:+$s, }$w"; done
	echo "sd-runner-rack: this clone is out of date ($s). Pull first: git pull --ff-only (on a feature branch, rebase it on origin/main). "
}

# Everything Claude gets as context (plain text; wrapped in JSON at the end).
context_text() {
echo "## sd-runner-rack session bootstrap"
echo

# --- status, derived from the tree (a hard-coded "design phase" went stale once).
# What code exists: the npm workspaces, plus the bench harness and setup.sh.
ws=$(node -e 'try { const p = JSON.parse(require("fs").readFileSync("package.json", "utf8")); process.stdout.write((p.workspaces || []).join(" ")); } catch {}' 2>/dev/null)
[ -d bench ] && ws="${ws:+$ws }bench(M2)"
[ -f setup.sh ] && ws="${ws:+$ws }setup.sh"
echo "Code: ${ws:-none found}. Package map, trust boundaries and per-area tests: skill \`sdrr-code\`."
# How much has run for real: ticked vs all boxes in the manual checklist.
if [ -f docs/MANUAL-CHECKLIST.md ]; then
  done_n=$(grep -cE '^[[:space:]]*- \[[xX]\]' docs/MANUAL-CHECKLIST.md)
  open_n=$(grep -cE '^[[:space:]]*- \[ \]' docs/MANUAL-CHECKLIST.md)
  all_n=$((done_n + open_n))
  if [ "$done_n" -eq 0 ]; then
    echo "Status: tested against fakes only; nothing has run on a real machine yet (docs/MANUAL-CHECKLIST.md: 0/$all_n checks done; those steps are Nico's)."
  else
    echo "Status: docs/MANUAL-CHECKLIST.md: $done_n/$all_n checks done on real machines; everything else is tested against fakes only."
  fi
else
  echo "Status: no docs/MANUAL-CHECKLIST.md; see docs/ROADMAP.md."
fi
echo "Hard rules: CLAUDE.md, docs/THREAT-MODEL.md, docs/CACHING.md (C1-C9)."
echo "Kit: skills \`sdrr-rules\`, \`sdrr-code\`, \`sdrr-bench\`, \`sdrr-docs\`; agents \`rack-security-reviewer\`, \`isolation-auditor\`,"
echo "\`docs-consistency\`, \`bench-analyst\`, \`supply-chain-auditor\`, \`upstream-fact-checker\`;"
echo "commands \`/join-rack\`, \`/leave-rack\`, \`/rack-review\`, \`/threat-check\`, \`/check-docs\`, \`/bench-status\`, \`/pin-check\`, \`/milestone\`, \`/s5-runbook\`, \`/s5-setup\`."
echo

# --- git state (fetched first: see pull_state below)
branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null)
ahead=$(git rev-list --count '@{u}..HEAD' 2>/dev/null)
echo "### Git"
echo "- branch \`${branch:-?}\`${ahead:+, $ahead commit(s) ahead of upstream}"
pull_lines
changes=$(git status --porcelain 2>/dev/null | head -12)
if [ -n "$changes" ]; then
  echo "- uncommitted:"
  echo "$changes" | sed 's/^/    /'
fi
echo

# --- roadmap: open milestones are the table rows; open decisions are the numbered list
if [ -f docs/ROADMAP.md ]; then
  echo "### Roadmap (docs/ROADMAP.md)"
  grep -E '^\| M[0-9]' docs/ROADMAP.md | cut -d'|' -f2 | sed 's/^ */- /;s/ *$//' | paste -sd' ' | sed 's/ - /, /g'
  echo "- open decisions: $(awk '/^## Open decisions/{f=1;next} /^## /{f=0} f && /^[0-9]+\./' docs/ROADMAP.md | sed -E 's/^[0-9]+\. \*\*([^*:]+):?\*\*.*/\1/' | paste -sd';' | sed 's/;/; /g')"
  echo
fi

# --- confidence markers still unverified, per doc
echo "### 🔶 markers still to verify"
for f in docs/*.md; do
  n=$(grep -o '🔶' "$f" 2>/dev/null | wc -l)
  [ "$n" -gt 0 ] && printf '%s(%s) ' "$(basename "$f" .md)" "$n"
done
echo
echo

# --- bench results present locally
if [ -d bench/results ]; then
  sessions=$(find bench/results -mindepth 1 -maxdepth 1 -type d -printf '%f ' 2>/dev/null)
  echo "### Bench results sessions: ${sessions:-none}"
  echo
fi

# --- handoff note left by another session
[ -f HANDOFF.md ] && echo "**HANDOFF.md exists: read it first.**" && echo

# --- open PRs (needs gh; silent if unavailable). timeout keeps startup fast offline.
# SDRR_SESSION_NO_GH=1 skips the call (the kit tests use it: no network in tests).
prs=""
[ -z "${SDRR_SESSION_NO_GH:-}" ] && prs=$(timeout 6 gh pr list --repo Saturday-Drive/sd-runner-rack --state open --limit 10 \
      --json number,title,isDraft --jq '.[] | "- #\(.number)\(if .isDraft then " [draft]" else "" end) \(.title)"' 2>/dev/null)
echo "### Open PRs"
echo "${prs:-_(none, or gh unavailable)_}"
}

# --- Joining this computer to the rack (THREAT-MODEL rule 6, 2026-11-20).
# A fresh `claude` in a clone on a spare computer should tell the PERSON at
# once about /join-rack: systemMessage is shown to them, additionalContext
# only to Claude. Read-only: existence checks only; nothing is read from
# /etc/sd-runner-rack (the agent's config).
#   machine  a clone without node_modules, not on WSL (a spare computer)
#   dev      a development clone (node_modules present, or WSL)
# SDRR_SESSION_ROLE=machine|dev overrides the guess and SDRR_SESSION_ROOT
# prefixes the system paths checked (both for tests).
machine_role() {
	case "${SDRR_SESSION_ROLE:-}" in machine|dev) echo "$SDRR_SESSION_ROLE"; return ;; esac
	if [ -d node_modules ] || grep -qi microsoft /proc/version 2>/dev/null; then echo dev; else echo machine; fi
}
machine_state() {
	local r="${SDRR_SESSION_ROOT:-}"
	if [ -e "$r/usr/local/sbin/sdrr-setup" ] || [ -e "$r/etc/sd-runner-rack/agent.json" ]; then echo enrolled; else echo new; fi
}
# A Node that can run the project guard (.claude/hooks/sdrr-guard.sh has the
# same check): 22.18+ with TypeScript support. Ubuntu's nodejs package lacks
# it (issue #20). --candidates replaces the list (tests).
guard_node_ok() {
	local n v a b ts
	while IFS= read -r n; do
		[ -n "$n" ] && [ -x "$n" ] || continue
		v="$(timeout 2 "$n" --version 2>/dev/null </dev/null)" || continue
		v="${v#v}"; IFS=. read -r a b _ <<<"$v"
		[[ "$a" =~ ^[0-9]+$ ]] && [[ "${b:-}" =~ ^[0-9]+$ ]] || continue
		(( a > 22 || (a == 22 && b >= 18) )) || continue
		ts="$(timeout 2 "$n" -p 'process.features.typescript' 2>/dev/null </dev/null)" || continue
		{ [ "$ts" = strip ] || [ "$ts" = transform ]; } && return 0
	done < <(if [ -n "${USE_CANDIDATES:-}" ]; then printf '%s\n' "${NODE_CANDIDATES[@]}"; else printf '%s\n' /opt/sdrr/node/v*/bin/node /usr/bin/node /usr/local/bin/node; command -v node; fi)
	return 1
}
node_note() {
	guard_node_ok && return 0
	echo "FIRST: this computer has no Node.js 22.18+ with TypeScript support (Ubuntu's nodejs package doesn't have it), which the project's safety guard needs; until it does, Claude refuses every setup step. In a terminal here, run: ./setup.sh node (installs a signature-verified Node in /opt/sdrr/node; ./setup.sh remove undoes it), then restart claude. "
}
join_message() {
	node_note | tr -d '\n'
	if [ "$(machine_state)" = enrolled ]; then
		echo "sd-runner-rack: this computer is in the rack. Type /join-rack status to check it, or /leave-rack to remove it. Claude asks you before every change, and you type the sudo password yourself (never into the chat)."
	else
		echo "sd-runner-rack: to add this computer to the rack as a CI runner, type /join-rack. Claude checks the machine first (read-only), explains each step and asks you before every change; you type the sudo password yourself, never into the chat."
	fi
}
join_context() {
	echo
	echo "### This machine"
	if guard_node_ok; then echo "- guard Node: ok (22.18+ with TypeScript)."
	else echo "- guard Node: MISSING (no Node 22.18+ with TypeScript support): the guard runs as its bash fallback, which denies every setup, sudo, ssh and scan command and asks for everything else. The person runs \`./setup.sh node\` in their own terminal first (never Claude), then restarts claude."; fi
	echo "- role: $(machine_role), rack state: $(machine_state). Join a spare computer: \`/join-rack\` (check: \`/join-rack status\`; remove: \`/leave-rack\`)."
	echo "- Rule 6: Claude runs \`./setup.sh <cmd> --claude\` only for THIS machine, attended, in Manual mode, one approved step at a time; the person types the sudo password into the system askpass window or their own terminal. Never another host, never headless."
}

# JSON-escape stdin as one string (control characters other than tab and newline are dropped).
json_str() {
	local s
	s="$(tr -d '\000-\010\013\014\016-\037' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\t/\\t/g' | awk 'NR > 1 { printf "\\n" } { printf "%s", $0 }')"
	printf '"%s"' "$s"
}

ctx="$( { context_text; join_context; } | json_str )"
# The person sees: "pull first" when the clone is stale (any clone), and on a
# spare computer the /join-rack note.
person="$(pull_message | tr -d '\n'; [ "$(machine_role)" = machine ] && join_message)"
if [ -n "$person" ]; then
	printf '{"systemMessage":%s,"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":%s}}\n' "$(printf '%s' "$person" | json_str)" "$ctx"
else
	printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":%s}}\n' "$ctx"
fi
exit 0
