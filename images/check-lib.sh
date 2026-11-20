#!/usr/bin/env bash
# Output matchers for images/test-flavors-runtime.sh, kept apart so they can be
# tested without Docker (images/test-check-lib.sh). Source it; don't run it.
#
# Pick the matcher by what the check means:
#   out_exact     the whole output (trailing newlines ignored) IS the value.
#                 Use it for counts, exit codes and anything numeric: a
#                 substring check would let "10" or "100" pass for "0".
#   out_contains  the value appears somewhere in the output. Only for text
#                 where extra output around it is expected and harmless
#                 (a version banner, a list of modules).

# out_exact <output> <expected>: 0 when they're equal after dropping trailing
# newlines (command substitution drops them anyway; this keeps both sides alike).
out_exact() {
	local got="$1" want="$2"
	# Strip every trailing newline from both, nothing else.
	while [ "${got%$'\n'}" != "$got" ]; do got="${got%$'\n'}"; done
	while [ "${want%$'\n'}" != "$want" ]; do want="${want%$'\n'}"; done
	[ "$got" = "$want" ]
}

# out_contains <output> <expected substring>: 0 when the substring is present.
# An empty expected value is refused (it would match anything).
out_contains() {
	[ -n "$2" ] || return 2
	case "$1" in *"$2"*) return 0 ;; *) return 1 ;; esac
}

# disk_scratch [candidate...]: print the first candidate directory that exists,
# is writable and is NOT on a RAM filesystem (tmpfs, ramfs). The image tests
# make their fake job scratch dirs under it: the wp flavor refuses a database
# on tmpfs, as the rack does (on WSL, for one, /tmp is tmpfs). Default
# candidates: $SDRR_TEST_SCRATCH, $RUNNER_TEMP, /var/tmp, $HOME. Fails (1)
# when none qualifies.
disk_scratch() {
	local d
	[ "$#" -gt 0 ] || set -- "${SDRR_TEST_SCRATCH:-}" "${RUNNER_TEMP:-}" /var/tmp "${HOME:-}"
	for d in "$@"; do
		[ -n "$d" ] && [ -d "$d" ] && [ -w "$d" ] || continue
		case "$(stat -f -c %T "$d" 2>/dev/null)" in tmpfs|ramfs|"") continue ;; esac
		printf '%s\n' "$d"; return 0
	done
	return 1
}
