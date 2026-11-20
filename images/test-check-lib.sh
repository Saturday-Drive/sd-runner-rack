#!/usr/bin/env bash
# Offline tests for images/check-lib.sh, the matchers behind
# images/test-flavors-runtime.sh. Run: bash images/test-check-lib.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=images/check-lib.sh
. "$HERE/check-lib.sh"
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }
yes() { if "$@"; then ok; else bad "expected a match: $*"; fi; }
no()  { if "$@"; then bad "expected NO match: $*"; else ok; fi; }

# out_exact: the value, and only the value.
yes out_exact "0" "0"
yes out_exact $'0\n' "0"                    # trailing newline from `wc -l` etc.
yes out_exact $'61000\n61000\n61000' $'61000\n61000\n61000'
yes out_exact "rc=134" "rc=134"
no  out_exact "10" "0"                      # the bug: setuid count 10 must not pass for 0
no  out_exact "100" "0"
no  out_exact "01" "0"
no  out_exact " 0" "0"                      # leading space is a different output
no  out_exact $'0\n1' "0"                   # a second line is extra output
no  out_exact "" "0"
no  out_exact "rc=1340" "rc=134"
no  out_exact "rc=13" "rc=134"
no  out_exact $'warning: x\nrc=134' "rc=134"  # noise before the value fails too
no  out_exact $'61000\n61000\n61000\n27' $'61000\n61000\n61000'

# out_contains: substring, for banners and lists only.
yes out_contains "Composer version 2.11.2 2026-11-10" "Composer version 2.11.2"
yes out_contains "Core mbstring zip" "mbstring"
no  out_contains "Core zip" "mbstring"
no  out_contains "anything" ""              # empty expectation refused: it'd match all

# disk_scratch: the first writable, non-RAM directory.
D1="$(mktemp -d -p /var/tmp)"
if [ "$(stat -f -c %T /dev/shm 2>/dev/null)" = tmpfs ]; then
	yes test "$(disk_scratch /dev/shm "$D1")" = "$D1"      # tmpfs skipped
	no  disk_scratch /dev/shm                              # only RAM: refused
else echo "no tmpfs /dev/shm here: RAM cases skipped"; fi
no  disk_scratch /nonexistent ""                           # missing and empty skipped
yes test "$(disk_scratch /nonexistent "$D1")" = "$D1"
if [ "$(id -u)" != 0 ]; then chmod 0500 "$D1"; no disk_scratch "$D1"; chmod 0700 "$D1"; fi   # not writable
rmdir "$D1"

echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
