#!/usr/bin/env bash
# Entry point for every sdrr-guard hook (.claude/settings.json): runs
# sdrr-guard.ts with a Node that can run it (22.18+: built-in TypeScript type
# stripping), and FAILS CLOSED when there is none.
#
# Why: a fresh spare computer (exactly where /join-rack runs) often has no
# Node, or an old distro Node. A hook that can't start is non-blocking in
# Claude Code, so without this wrapper the whole guard would be silently OFF
# there. Without a usable Node this script is a small bash guard instead:
#   bash   machine-changing and root commands (setup.sh other than status/help,
#          sdrr-setup, sdrr enroll/update/remove, sudo, ssh/scp/rsync, network
#          discovery tools, SUDO_ASKPASS, NOPASSWD, visudo) are DENIED; every
#          other command gets an `ask` (a person approves it);
#   write  every write gets an `ask`;
#   post, stop: nothing (reminders only).
# The fix it names: `./setup.sh node`, run by the person in a terminal on this
# machine (a signature- and checksum-verified Node in /opt/sdrr/node, which
# `./setup.sh remove` undoes), or a system-wide Node 22.18+.
#
# Bash on purpose: it must run before Node exists. A guardrail, like the
# TypeScript guard: the person's approvals are the boundary.
# Tests: .claude/tests/guard-wrapper.test.ts.

set -u
mode="${1:-}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

# node_ok <path>: it runs, is 22.18 or newer, AND can run TypeScript itself
# (process.features.typescript is "strip" or "transform"). Ubuntu's nodejs
# package (22.22.1 on 26.04) is new enough but built without it (issue #20).
node_ok() {
	local v a b ts
	v="$("$1" --version 2>/dev/null)" || return 1
	v="${v#v}"
	IFS=. read -r a b _ <<<"$v"
	[[ "$a" =~ ^[0-9]+$ ]] && [[ "${b:-}" =~ ^[0-9]+$ ]] || return 1
	(( a > 22 || (a == 22 && b >= 18) )) || return 1
	ts="$("$1" -p 'process.features.typescript' 2>/dev/null)" || return 1
	[ "$ts" = strip ] || [ "$ts" = transform ]
}

# Candidates: node on PATH, the system one, and setup.sh's verified install.
# SDRR_GUARD_NODES replaces the list (tests only).
candidates() {
	if [ -n "${SDRR_GUARD_NODES+x}" ]; then printf '%s\n' $SDRR_GUARD_NODES; return; fi
	command -v node 2>/dev/null
	printf '%s\n' /usr/bin/node /usr/local/bin/node /opt/sdrr/node/v*/bin/node
}

# The list comes in on fd 3: stdin stays the hook input, for the guard (or the fallback) to read.
while IFS= read -r -u 3 n; do
	[ -n "$n" ] && [ -x "$n" ] && node_ok "$n" </dev/null && exec "$n" "$here/sdrr-guard.ts" "$mode" 3<&-
done 3< <(candidates)

# ---------------------------------------------------------------- no usable Node: fail closed

input="$(cat)"
why="The project's safety guard needs Node.js 22.18+ with TypeScript support, and this machine has none it can use (Ubuntu's nodejs package is built without it)"
fix="Install it first, yourself, in a terminal on this machine: cd <this clone> && ./setup.sh node (a verified Node in /opt/sdrr/node; ./setup.sh remove undoes it), then restart claude."

emit() { # <decision> <reason>
	local r="$2"
	r="${r//\\/\\\\}"; r="${r//\"/\\\"}"
	printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"%s","permissionDecisionReason":"[sdrr-guard] %s"}}\n' "$1" "$r"
}

# Any mention of setup.sh that isn't `setup.sh status` / `setup.sh help`.
setup_step() {
	local m
	while IFS= read -r m; do
		[[ "$m" =~ setup\.sh[[:space:]]+(status|help)$ ]] || return 0
	done < <(grep -oE '(^|[^A-Za-z0-9_-])setup\.sh([[:space:]]+[A-Za-z-]+)?' <<<"$1")
	return 1
}

case "$mode" in
	bash)
		# The raw hook input (JSON): words survive JSON escaping, which is all this needs.
		if setup_step "$input" \
			|| grep -qE '\bsdrr-setup\b|\bsdrr[[:space:]]+(enroll|update|remove)\b|index\.ts[[:space:]]+(enroll|update|remove)\b' <<<"$input" \
			|| grep -qE '\bsudo\b|\bpkexec\b|\bsu[[:space:]]+-|\bssh\b|\bscp\b|\brsync\b|\bansible|SUDO_ASKPASS|NOPASSWD|\bvisudo\b|/etc/sudoers' <<<"$input" \
			|| grep -qE '\b(nmap|masscan|zmap|arp-scan|netdiscover|nbtscan|fping|avahi-browse|dns-sd|ssdp-scan)\b' <<<"$input"; then
			emit deny "$why, so machine-changing, root, remote and discovery commands are refused (THREAT-MODEL rule 6). $fix"
		else
			emit ask "$why, so every command is put to you. $fix"
		fi ;;
	write)
		emit ask "$why, so every file write is put to you. $fix" ;;
	*) ;; # post, stop: reminders only
esac
exit 0
