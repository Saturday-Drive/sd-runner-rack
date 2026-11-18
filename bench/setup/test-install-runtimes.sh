#!/usr/bin/env bash
# Tests for the daemon.json and manifest helpers in install-runtimes.sh.
#
# It sources install-runtimes.sh (which then only defines its functions) and
# runs the helpers against files in a fresh temp dir. No root, no Docker, no
# downloads, and nothing outside the temp dir is touched.
#
# Run with: bench/setup/test-install-runtimes.sh   (needs bash and jq)
# Exit code: 0 when every check passes, 1 otherwise.

set -euo pipefail
HERE="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=install-runtimes.sh
source "$HERE/install-runtimes.sh"
# The installer turns on -e and inherit_errexit; the tests check exit codes
# themselves, so a failing helper must not end the test run.
set +e

command -v jq >/dev/null 2>&1 || { echo "jq is needed: sudo apt install jq" >&2; exit 1; }

T="$(mktemp -d "${TMPDIR:-/tmp}/sdrr-rt-test-XXXXXX")"
trap 'rm -rf -- "$T"' EXIT

PASS=0 FAIL=0
ok()   { PASS=$((PASS + 1)); printf 'ok    %s\n' "$1"; }
bad()  { FAIL=$((FAIL + 1)); printf 'FAIL  %s\n' "$1"; [ -n "${2:-}" ] && printf '      %s\n' "$2"; return 0; }
# check NAME COMMAND...: passes when COMMAND succeeds.
check() { local n="$1"; shift; if "$@"; then ok "$n"; else bad "$n"; fi; }

# The runtimes an install would register, from the real function, with Kata.
GVISOR_DIR=/opt/x/gvisor KATA_DIR=/opt/x/kata KATA_CONF_DIR=/opt/x/kata/conf
WANT="$(desired_runtimes_json 1)"
WANT_NO_KATA="$(desired_runtimes_json 0)"

# An existing daemon.json with another key and another runtime, written with
# 4-space indents and a mode of 0640, so we can tell a byte-for-byte restore
# from a rewrite.
cat >"$T/orig.json" <<'EOF'
{
    "log-driver": "journald",
    "runtimes": {"nvidia": {"path": "nvidia-container-runtime"}}
}
EOF
chmod 0640 "$T/orig.json"

echo "# desired_runtimes_json"
check "four runtimes with Kata" [ "$(jq -r 'keys_unsorted | join(",")' <<<"$WANT")" = "runsc,runsc-tuned,kata-qemu,kata-clh" ]
check "two without Kata" [ "$(jq -r 'keys_unsorted | join(",")' <<<"$WANT_NO_KATA")" = "runsc,runsc-tuned" ]
check "runsc-tuned carries the tuned flags in order" \
	[ "$(jq -c '."runsc-tuned".runtimeArgs' <<<"$WANT")" = "$(printf '%s\n' "${RUNSC_TUNED_ARGS[@]}" | jq -R . | jq -s -c .)" ]
check "kata-clh selects the clh config" \
	[ "$(jq -r '."kata-clh".options.ConfigPath' <<<"$WANT")" = "/opt/x/kata/conf/configuration-clh.toml" ]

echo "# install over an existing daemon.json"
D="$T/a/daemon.json" M="$T/a/manifest.json"
mkdir -p "$T/a" && cp -p "$T/orig.json" "$D" && cp -p "$T/orig.json" "$T/a/backup.json"
manifest_init "$M" 1 1 "$T/a/backup.json"
out="$(daemon_merge "$D" "$M" "$WANT")"; rc=$?
check "first merge says changed" [ "$rc" = 0 ] && [ "$out" = changed ]
check "other key kept" [ "$(jq -r '."log-driver"' "$D")" = journald ]
check "other runtime kept" [ "$(jq -c '.runtimes.nvidia' "$D")" = '{"path":"nvidia-container-runtime"}' ]
check "our four runtimes added" [ "$(jq -r '.runtimes | keys_unsorted | join(",")' "$D")" = "nvidia,runsc,runsc-tuned,kata-qemu,kata-clh" ]
check "file mode kept (0640)" [ "$(stat -c %a "$D")" = 640 ]
check "manifest records what we own" json_same "$(jq '.runtimes' "$M")" "$WANT"
check "no temp files left" [ -z "$(find "$T/a" -name '.sdrr-tmp-*')" ]
check "manifest_get prints false as false" [ "$(manifest_get "$M" daemon_json_existed)" = true ] && [ "$(manifest_get "$M" schema)" = 1 ]
check "manifest_get prints nothing for a missing key" [ -z "$(manifest_get "$M" components.kata.dir)" ]

echo "# second install"
before="$(cat "$D")"
out="$(daemon_merge "$D" "$M" "$WANT")"; rc=$?
check "second merge says unchanged" [ "$rc" = 0 ] && [ "$out" = unchanged ]
check "file untouched" [ "$(cat "$D")" = "$before" ]

echo "# install with Kata skipped, then with Kata again"
out="$(daemon_merge "$D" "$M" "$WANT_NO_KATA")"
check "kata entries we wrote are removed" [ "$out" = changed ] && [ "$(jq -r '.runtimes | keys_unsorted | join(",")' "$D")" = "nvidia,runsc,runsc-tuned" ]
out="$(daemon_merge "$D" "$M" "$WANT")"
check "and come back" [ "$out" = changed ] && [ "$(jq -r '.runtimes | length' "$D")" = 5 ]

echo "# status"
st="$(daemon_status "$D" "$M")"
printf '%s\n' "$st" | sed 's/^/      | /'
check "status tags ours and not ours" grep -q '^  nvidia       \[not ours\] {"path":"nvidia-container-runtime"}$' <<<"$st"
check "status shows runsc as ours" grep -q '^  runsc        \[ours\] ' <<<"$st"

echo "# uninstall restores the backup byte for byte"
out="$(daemon_unmerge "$D" "$M")"; rc=$?
check "unmerge says restored" [ "$rc" = 0 ] && [ "$out" = restored ]
check "byte-identical to the original" cmp -s "$D" "$T/orig.json"
check "mode restored (0640)" [ "$(stat -c %a "$D")" = 640 ]

echo "# a runtime name we didn't write is refused"
mkdir -p "$T/b"; D="$T/b/daemon.json" M="$T/b/manifest.json"
printf '{"runtimes": {"runsc": {"path": "/usr/local/bin/runsc"}}}\n' >"$D"; cp "$D" "$T/b/copy"
manifest_init "$M" 0 1 "$T/b/backup.json"
err="$(daemon_merge "$D" "$M" "$WANT" 2>&1 >/dev/null)"; rc=$?
check "merge fails" [ "$rc" != 0 ]
check "message names the runtime" grep -q "runtime that this script didn't write: runsc:" <<<"$err"
check "daemon.json unchanged" cmp -s "$D" "$T/b/copy"
check "manifest claims nothing" [ "$(jq -c '.runtimes' "$M")" = '{}' ]

echo "# no daemon.json before install: uninstall deletes it"
mkdir -p "$T/c"; D="$T/c/daemon.json" M="$T/c/manifest.json"
manifest_init "$M" 0 0 "$T/c/backup.json"
check "manifest has no backup path" [ "$(jq -c '.daemon_json_backup' "$M")" = null ]
out="$(daemon_merge "$D" "$M" "$WANT")"
check "merge creates it" [ "$out" = changed ] && [ -f "$D" ] && [ "$(stat -c %a "$D")" = 644 ]
out="$(daemon_unmerge "$D" "$M")"
check "unmerge says removed" [ "$out" = removed ]
check "file is gone" [ ! -e "$D" ]

echo "# edited after install: only ours removed, backup kept"
mkdir -p "$T/d"; D="$T/d/daemon.json" M="$T/d/manifest.json"
cp -p "$T/orig.json" "$D"; cp -p "$T/orig.json" "$T/d/backup.json"
manifest_init "$M" 0 1 "$T/d/backup.json"
daemon_merge "$D" "$M" "$WANT" >/dev/null
# Someone turns on debug, and edits our runsc entry by hand.
jq '.debug = true | .runtimes.runsc.runtimeArgs = ["--debug"]' "$D" >"$T/d/edit" && mv "$T/d/edit" "$D"
out="$(daemon_unmerge "$D" "$M" 2>"$T/d/err")"
check "unmerge says kept-backup" [ "$out" = kept-backup ]
check "their debug key kept" [ "$(jq -r '.debug' "$D")" = true ]
check "nvidia kept" [ "$(jq -r '.runtimes.nvidia.path' "$D")" = nvidia-container-runtime ]
check "hand-edited runsc left in place" [ "$(jq -c '.runtimes.runsc.runtimeArgs' "$D")" = '["--debug"]' ]
check "the rest of ours removed" [ "$(jq -r '.runtimes | keys_unsorted | join(",")' "$D")" = "nvidia,runsc" ]
check "a note says why runsc stayed" grep -q 'runtime "runsc" changed since install' "$T/d/err"
check "backup file still there" cmp -s "$T/d/backup.json" "$T/orig.json"

echo "# key order doesn't count as a change"
mkdir -p "$T/e"; D="$T/e/daemon.json" M="$T/e/manifest.json"
printf '{"b": 1, "a": 2}\n' >"$D"; cp "$D" "$T/e/backup.json"
manifest_init "$M" 0 1 "$T/e/backup.json"
daemon_merge "$D" "$M" "$WANT" >/dev/null
jq -S . "$D" >"$T/e/sorted" && mv "$T/e/sorted" "$D"   # reorders keys, same data
out="$(daemon_unmerge "$D" "$M")"
check "still restored (semantic compare)" [ "$out" = restored ] && cmp -s "$D" "$T/e/backup.json"

echo "# invalid JSON is never overwritten"
mkdir -p "$T/f"; D="$T/f/daemon.json" M="$T/f/manifest.json"
manifest_init "$M" 0 1 "$T/f/backup.json"
for bad_json in '{bad' '{"a": 1} {"b": 2}' '[1, 2]' '{"runtimes": []}'; do
	printf '%s\n' "$bad_json" >"$D"; cp "$D" "$T/f/copy"
	daemon_validate "$D" 2>/dev/null; rc=$?
	check "validate rejects: $bad_json" [ "$rc" != 0 ]
	daemon_merge "$D" "$M" "$WANT" >/dev/null 2>&1; rc=$?
	check "merge refuses and leaves it alone: $bad_json" [ "$rc" != 0 ] && cmp -s "$D" "$T/f/copy"
done
st="$(daemon_status "$D" "$M")"
check "status reports it as INVALID" grep -q 'INVALID' <<<"$st"
check "absent daemon.json validates" daemon_validate "$T/f/none.json"
printf '  \n' >"$T/f/blank.json"
check "blank daemon.json counts as {}" [ "$(json_read "$T/f/blank.json" | jq -c .)" = '{}' ]

echo
echo "passed $PASS, failed $FAIL"
[ "$FAIL" = 0 ]
