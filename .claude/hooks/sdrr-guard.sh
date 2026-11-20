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
#          other command gets an `ask` (a person approves it), in Manual mode
#          only: in any other mode (or none) everything is denied;
#          the same when Node is there but the TypeScript guard hangs or fails;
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
SAFE_PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
# The hook input, read once: the Node guard gets it on stdin, the fallback greps it.
input="$(cat)"

# node_ok <path>: it answers within 2 s each time, is 22.18 or newer, AND can
# run TypeScript itself (process.features.typescript is "strip" or
# "transform"). Ubuntu's nodejs package (22.22.1 on 26.04) is new enough but
# built without it (issue #20). A probe that hangs or fails means no.
node_ok() {
	local v a b ts
	v="$(timeout 2 /usr/bin/env -i PATH="$SAFE_PATH" "$1" --version 2>/dev/null </dev/null)" || return 1
	v="${v#v}"
	IFS=. read -r a b _ <<<"$v"
	[[ "$a" =~ ^[0-9]+$ ]] && [[ "${b:-}" =~ ^[0-9]+$ ]] || return 1
	(( a > 22 || (a == 22 && b >= 18) )) || return 1
	ts="$(timeout 2 /usr/bin/env -i PATH="$SAFE_PATH" "$1" -p 'process.features.typescript' 2>/dev/null </dev/null)" || return 1
	[ "$ts" = strip ] || [ "$ts" = transform ]
}

# Candidates, root-owned installs first (setup.sh's verified one, then the
# system's), then node on PATH (a developer's nvm Node, for example). Tests
# pass their own list as arguments after `--candidates` (never an environment
# variable: the hook's environment could come from settings).
candidates() {
	if [ "${2:-}" = --candidates ]; then shift 2; printf '%s\n' "$@"; return; fi
	printf '%s\n' /opt/sdrr/node/v*/bin/node /usr/bin/node /usr/local/bin/node
	command -v node 2>/dev/null
}

# The time the TypeScript guard gets per mode (under each hook's own timeout
# in .claude/settings.json: 10 s for bash/write, 15 stop, 30 post).
case "$mode" in post) budget=25 ;; stop) budget=12 ;; *) budget=8 ;; esac

# Run the guard in a clean environment (NODE_OPTIONS and friends never reach
# it). If it hangs, crashes or exits non-zero, fall through to the fallback:
# a guard that failed must never mean "no decision".
while IFS= read -r n; do
	[ -n "$n" ] && [ -x "$n" ] && node_ok "$n" || continue
	out="$(timeout "$budget" /usr/bin/env -i PATH="$SAFE_PATH" HOME="${HOME:-/nonexistent}" LANG=C.UTF-8 \
		"$n" "$here/sdrr-guard.ts" "$mode" <<<"$input" 2>/dev/null)" && { [ -z "$out" ] || printf '%s\n' "$out"; exit 0; }
	break
done < <(candidates "$@")

# ---------------------------------------------------------------- no usable Node (or the guard failed): fail closed

why="The project's safety guard needs Node.js 22.18+ with TypeScript support, and this machine has none it can use (Ubuntu's nodejs package is built without it), or the guard itself failed"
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

# Outside Manual mode an `ask` may reach nobody (bypassPermissions, dontAsk)
# or be decided for the person: the fallback can't tell a disguised setup
# step from a harmless command, so there it denies everything.
manual=0
grep -qE '"permission_mode"[[:space:]]*:[[:space:]]*"default"' <<<"$input" && manual=1

case "$mode" in
	bash|write)
		if [ "$manual" = 0 ]; then
			emit deny "$why, and this session isn't in Manual mode, so nothing runs until it is (Shift+Tab until it reads Manual). $fix"
			exit 0
		fi ;;
esac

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
