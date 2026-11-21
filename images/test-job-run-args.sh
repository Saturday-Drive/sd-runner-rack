#!/usr/bin/env bash
# Tests for images/job-run-args.ts (no Docker): the image tests' job
# container args are the real ones (jobContainerArgs, checked) with only the
# documented substitutions, and the fake JIT config lands in _cfg through
# the agent's own decoder and writer.
# Run: bash images/test-job-run-args.sh   (Node 22.18+, after npm ci)
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
has() { grep -qxF -- "$2" <<< "$1"; }          # <lines> <exact line>
pair() { awk -v a="$2" -v b="$3" 'prev == a && $0 == b { f = 1 } { prev = $0 } END { exit !f }' <<< "$1"; }

args="$(node "$HERE/job-run-args.ts" args "$T" t-1-abc sdrr-flavor/base:dev /home/runner/bin/Runner.Listener run)" || bad "args: failed"
[ "$(head -1 <<< "$args")" = run ] && ok || bad "args: not a docker run list"
for f in --rm --read-only; do has "$args" "$f" && ok || bad "args: no $f"; done
for p in "--cap-drop ALL" "--security-opt no-new-privileges" "--user 61001:61001" "--ipc private" "--cgroupns private" \
	"--log-driver none" "--network none" "--hostname sdrr-job" "--memory 4g" "--memory-swap 4g" "--pids-limit 4096" \
	"-v $T/t-1-abc/cfg:/home/runner/_cfg" "-v $T/t-1-abc/work:/home/runner/_work" "-v $T/t-1-abc/tmp:/tmp" \
	"-e RUNNER_TOOL_CACHE=/opt/hostedtoolcache" "-e HOME=/home/runner/_work/_home"; do
	pair "$args" "${p%% *}" "${p#* }" && ok || bad "args: no '$p'"
done
# The substitutions, and only those: no -d, no rack runtime, no DNS; the local image, then the command.
for f in -d --runtime --dns --dns-search; do has "$args" "$f" && bad "args: $f still there" || ok; done
[ "$(tail -3 <<< "$args" | tr '\n' ' ')" = "sdrr-flavor/base:dev /home/runner/bin/Runner.Listener run " ] && ok || bad "args: image and command: $(tail -3 <<< "$args" | tr '\n' ' ')"
grep -q "sha256:" <<< "$args" && bad "args: the placeholder image is left" || ok
has "$args" SDRR_JIT_CONFIG && bad "args: the JIT config variable is passed" || ok
for d in work diag tmp cfg; do [ -d "$T/t-1-abc/$d" ] && ok || bad "args: scratch $d not made"; done
args="$(SDRR_TEST_RUNTIME=runsc SDRR_TEST_MEMORY=6g node "$HERE/job-run-args.ts" args "$T" t-2-abc img true)"
pair "$args" --runtime runsc && ok || bad "SDRR_TEST_RUNTIME: no --runtime runsc"
pair "$args" --memory 6g && ok || bad "SDRR_TEST_MEMORY: not --memory 6g"

# fake-jit: the agent's decoder and writer, 0600 files, the encoded config printed.
enc="$(node "$HERE/job-run-args.ts" fake-jit "$T" t-3-abc mark)" || bad "fake-jit: failed"
[ "$(ls -A "$T/t-3-abc/cfg" | sort | tr '\n' ' ')" = ".credentials .credentials_rsaparams .runner " ] && ok || bad "fake-jit: files: $(ls -A "$T/t-3-abc/cfg")"
for f in .runner .credentials .credentials_rsaparams; do [ "$(stat -c %a "$T/t-3-abc/cfg/$f")" = 600 ] && ok || bad "fake-jit: $f not 0600"; done
node -e 'const j = JSON.parse(Buffer.from(process.argv[1], "base64")); process.exit(Object.keys(j).sort().join() === ".credentials,.credentials_rsaparams,.runner" ? 0 : 1)' "$enc" && ok || bad "fake-jit: printed config isn't the three files"
grep -q '"agentName":"sdrr-mark-0-1"' "$T/t-3-abc/cfg/.runner" && ok || bad "fake-jit: .runner content"
# Negative: a used cfg is refused (writeRunnerConfig), as are bad ids and relative roots.
node "$HERE/job-run-args.ts" fake-jit "$T" t-3-abc >/dev/null 2>&1 && bad "fake-jit: wrote into a used cfg" || ok
node "$HERE/job-run-args.ts" args "$T" ../evil img true >/dev/null 2>&1 && bad "args: bad id accepted" || ok
node "$HERE/job-run-args.ts" args relative t-4-abc img true >/dev/null 2>&1 && bad "args: relative root accepted" || ok

echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
