#!/usr/bin/env bash
# Runtime checks for built flavor images, run as a job would run them:
# read-only root, all capabilities dropped, no-new-privileges, NO network, and
# fresh scratch dirs on the four writable paths. Needs Docker and images built
# with images/flavors.Dockerfile; skips (exit 0) when they're missing.
# Run: bash images/test-flavors-runtime.sh [image-prefix]   (default sdrr-flavor/)
set -uo pipefail
PREFIX="${1:-sdrr-flavor/}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# out_exact / out_contains (tested by images/test-check-lib.sh).
# shellcheck source=images/check-lib.sh
. "$HERE/check-lib.sh"
pass=0 fail=0 skipped=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }

command -v docker >/dev/null 2>&1 || { echo "docker missing: skipped"; exit 0; }

run_job() { # <image> <shell command> -> stdout+stderr, exit status of the command
	# RW=1 drops --read-only, ONLY to prove a guard holds without it (file
	# ownership and modes, not the read-only root, must stop the job).
	local img="$1" cmd="$2" s ro=--read-only; s="$(mktemp -d)"
	[ "${RW:-0}" = 1 ] && ro=""
	mkdir -p "$s/work" "$s/diag" "$s/cfg" "$s/tmp"; chmod 0777 "$s"/*   # non-root dev host
	# shellcheck disable=SC2086  # $ro is empty or one flag
	docker run --rm --pull never --network none $ro --cap-drop ALL \
		--security-opt no-new-privileges --pids-limit 512 --user 61000:61000 \
		-v "$s/work:/home/runner/_work" -v "$s/diag:/home/runner/_diag" \
		-v "$s/cfg:/home/runner/_cfg" -v "$s/tmp:/tmp" \
		"$img" bash -c "$cmd" 2>&1
	local rc=$?
	# The job wrote these as uid 61000; clear them from inside a container.
	docker run --rm --pull never --network none --user 0:0 -v "$s:/s" "$img" sh -c 'rm -rf /s/*' >/dev/null 2>&1
	rmdir "$s"/* "$s" 2>/dev/null
	return $rc
}
check() { # <name> <image> <command> <expected substring>: banners and lists only
	local out; out="$(run_job "$2" "$3")"
	if out_contains "$out" "$4"; then ok; else bad "$1: expected to contain '$4', got: $out"; fi
}
check_exact() { # <name> <image> <command> <expected output, exactly>: counts, codes, ids
	local out; out="$(run_job "$2" "$3")"
	if out_exact "$out" "$4"; then ok; else bad "$1: expected exactly '$4', got: $out"; fi
}
check_exact_rw() { # check_exact without --read-only (see run_job)
	local out; out="$(RW=1 run_job "$2" "$3")"
	if out_exact "$out" "$4"; then ok; else bad "$1 (writable root): expected exactly '$4', got: $out"; fi
}

for flavor in base node php; do
	img="${PREFIX}${flavor}:dev"
	if ! docker image inspect "$img" >/dev/null 2>&1; then echo "$img not built: skipped"; skipped=$((skipped + 1)); continue; fi
	check_exact "$flavor: runs as 61000" "$img" 'id -u; id -g; id -G' $'61000\n61000\n61000'
	check_exact "$flavor: no sudo" "$img" 'command -v sudo || echo none' 'none'
	check_exact "$flavor: no setuid/setgid files" "$img" 'find / -xdev \( -perm -4000 -o -perm -2000 \) -type f 2>/dev/null | wc -l' '0'
	check_exact "$flavor: no docker cli" "$img" 'command -v docker dockerd runc ctr || echo none' 'none'
	check_exact "$flavor: root fs read-only" "$img" 'touch /etc/x 2>/dev/null && echo WROTE || echo ro' 'ro'
	# Runner self-update is blocked by ownership, not by the read-only root:
	# every runner file is root's and not group/other-writable, and a job
	# can't write there even with a writable root fs. (A self-update stages the
	# new version next to bin/ in /home/runner, then swaps it in.)
	check_exact "$flavor: runner files root-owned" "$img" 'stat -c %u /home/runner /home/runner/bin /home/runner/bin/Runner.Listener /home/runner/run.sh /home/runner/externals' $'0\n0\n0\n0\n0'
	check_exact "$flavor: no runner file the job could change" "$img" 'find /home/runner -xdev \( -path /home/runner/_work -o -path /home/runner/_diag -o -path /home/runner/_cfg \) -prune -o ! -type l \( ! -user 0 -o -perm /022 \) -print | wc -l' '0'
	check_exact_rw "$flavor: runner bin not writable by the job" "$img" 'touch /home/runner/bin/x 2>/dev/null && echo WROTE || echo blocked' 'blocked'
	check_exact_rw "$flavor: Runner.Listener not replaceable" "$img" 'cp /bin/true /home/runner/bin/Runner.Listener 2>/dev/null && echo WROTE || echo blocked' 'blocked'
	check_exact_rw "$flavor: no new runner version can be staged" "$img" 'mkdir /home/runner/bin.9.9.9 2>/dev/null && echo WROTE || echo blocked' 'blocked'
	check_exact "$flavor: scratch mounts writable" "$img" 'for d in /home/runner/_work /home/runner/_diag /home/runner/_cfg /tmp; do touch $d/ok || exit 1; done; echo writable' 'writable'
	check_exact "$flavor: JIT config files land in _cfg" "$img" 'echo cfg > /home/runner/.runner && cat /home/runner/_cfg/.runner' 'cfg'
	# The agent writes the decoded JIT config files into _cfg before starting
	# the runner (images/flavors.json "jitConfigFiles"). With them it starts;
	# without them it aborts (the links point at nothing). Both are pinned.
	check_exact "$flavor: runner starts with its config in _cfg" "$img" 'for f in .runner .credentials .credentials_rsaparams; do echo {} > /home/runner/_cfg/$f; done; /home/runner/bin/Runner.Listener --version 2>&1 | grep -x 2.338.2' '2.338.2'
	# The inner sh's "Aborted" notice goes to /dev/null: only the code is compared.
	check_exact "$flavor: runner refuses to start without its config" "$img" 'sh -c "/home/runner/bin/Runner.Listener --version >/dev/null 2>&1" 2>/dev/null; echo rc=$?' 'rc=134'
	check_exact "$flavor: node 24 default" "$img" 'node --version' 'v24.22.2'
	check "$flavor: python3" "$img" 'python3 --version' 'Python 3.'
	check "$flavor: build tools" "$img" 'gcc --version | head -1; make --version | head -1' 'GNU Make'
	check_exact "$flavor: npm mirror env" "$img" 'echo "$NPM_CONFIG_REGISTRY|$PIP_INDEX_URL|$HOME"' 'http://npm.mirror.sdrr.internal:4873/|http://pypi.mirror.sdrr.internal:5000/index/|/tmp/home'
	label="$(docker image inspect "$img" --format '{{index .Config.Labels "org.saturdaydrive.sdrr.label"}}')"
	want=""; [ "$flavor" != base ] && want="img-$flavor"
	[ "$label" = "$want" ] && ok || bad "$flavor: label '$label', want '$want'"
done

img="${PREFIX}node:dev"
if docker image inspect "$img" >/dev/null 2>&1; then
	check_exact "node: node 22" "$img" '/opt/node22/bin/node --version' 'v22.23.4'
	# Offline (no network): only baked versions can work, proving they're baked.
	check_exact "node: pnpm 10 offline" "$img" 'cd /tmp && pnpm --version' '10.34.9'
	check_exact "node: pnpm 9.15.0 offline" "$img" 'mkdir -p /tmp/p && cd /tmp/p && echo "{\"packageManager\":\"pnpm@9.15.0\"}" > package.json && pnpm --version' '9.15.0'
	check_exact "node: yarn 1 offline" "$img" 'mkdir -p /tmp/y && cd /tmp/y && echo "{\"packageManager\":\"yarn@1.22.22\"}" > package.json && yarn --version' '1.22.22'
fi
img="${PREFIX}php:dev"
if docker image inspect "$img" >/dev/null 2>&1; then
	check_exact "php: php 8.3" "$img" 'php -r "echo PHP_MAJOR_VERSION, \".\", PHP_MINOR_VERSION;"' '8.3'
	check "php: extensions" "$img" 'php -m | tr "\n" " "' 'mbstring'
	check_exact "php: xdebug off by default" "$img" 'php -m | grep -ci xdebug || true' '0'
	check "php: composer" "$img" 'composer --version 2>/dev/null' 'Composer version 2.11.1'
fi

echo "passed $pass, failed $fail, skipped images $skipped"
[ "$fail" = 0 ]
