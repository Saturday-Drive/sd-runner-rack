#!/usr/bin/env bash
# sd-runner-rack session bootstrap. Runs on SessionStart; whatever it prints
# is added to Claude's context. Kept short on purpose: it's paid for in every
# session. Best-effort: nothing here may block or fail the session start.

set +e
cd "$(dirname "$0")/../.." || exit 0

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
echo "commands \`/rack-review\`, \`/threat-check\`, \`/check-docs\`, \`/bench-status\`, \`/pin-check\`, \`/milestone\`, \`/s5-runbook\`, \`/s5-setup\`."
echo

# --- git state
branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null)
ahead=$(git rev-list --count '@{u}..HEAD' 2>/dev/null)
echo "### Git"
echo "- branch \`${branch:-?}\`${ahead:+, $ahead commit(s) ahead of upstream}"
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
exit 0
