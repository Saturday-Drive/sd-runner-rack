#!/usr/bin/env bash
# Runtime checks for built flavor images, run as a job would run them:
# read-only root, all capabilities dropped, no-new-privileges, NO network, and
# fresh scratch dirs on the four writable paths. Needs Docker and images built
# with images/flavors.Dockerfile; skips (exit 0) when they're missing.
# Run: bash images/test-flavors-runtime.sh [image-prefix]   (default sdrr-flavor/)
set -uo pipefail
PREFIX="${1:-sdrr-flavor/}"
pass=0 fail=0 skipped=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }

command -v docker >/dev/null 2>&1 || { echo "docker missing: skipped"; exit 0; }

run_job() { # <image> <shell command> -> stdout+stderr, exit status of the command
	local img="$1" cmd="$2" s; s="$(mktemp -d)"
	mkdir -p "$s/work" "$s/diag" "$s/cfg" "$s/tmp"; chmod 0777 "$s"/*   # non-root dev host
	docker run --rm --pull never --network none --read-only --cap-drop ALL \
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
check() { # <name> <image> <command> <expected substring>
	local out; out="$(run_job "$2" "$3")"
	if printf '%s' "$out" | grep -qF -- "$4"; then ok; else bad "$1: expected '$4', got: $out"; fi
}

for flavor in base node php; do
	img="${PREFIX}${flavor}:dev"
	if ! docker image inspect "$img" >/dev/null 2>&1; then echo "$img not built: skipped"; skipped=$((skipped + 1)); continue; fi
	check "$flavor: runs as 61000" "$img" 'id -u; id -g; id -G' $'61000\n61000\n61000'
	check "$flavor: no sudo" "$img" 'command -v sudo || echo none' 'none'
	check "$flavor: no setuid/setgid files" "$img" 'find / -xdev \( -perm -4000 -o -perm -2000 \) -type f 2>/dev/null | wc -l' '0'
	check "$flavor: no docker cli" "$img" 'command -v docker dockerd runc ctr || echo none' 'none'
	check "$flavor: root fs read-only" "$img" 'touch /etc/x 2>&1 || echo ro' 'ro'
	check "$flavor: runner bin not writable by the job" "$img" 'touch /home/runner/bin/x 2>&1 || echo blocked' 'blocked'
	check "$flavor: scratch mounts writable" "$img" 'for d in /home/runner/_work /home/runner/_diag /home/runner/_cfg /tmp; do touch $d/ok || exit 1; done; echo writable' 'writable'
	check "$flavor: JIT config files land in _cfg" "$img" 'echo cfg > /home/runner/.runner && cat /home/runner/_cfg/.runner' 'cfg'
	# The agent writes the decoded JIT config files into _cfg before starting
	# the runner (images/flavors.json "jitConfigFiles"). With them it starts;
	# without them it aborts (the links point at nothing). Both are pinned.
	check "$flavor: runner starts with its config in _cfg" "$img" 'for f in .runner .credentials .credentials_rsaparams; do echo {} > /home/runner/_cfg/$f; done; /home/runner/bin/Runner.Listener --version 2>&1 | grep -x 2.338.2' '2.338.2'
	check "$flavor: runner refuses to start without its config" "$img" '/home/runner/bin/Runner.Listener --version >/dev/null 2>&1; echo rc=$?' 'rc=134'
	check "$flavor: node 24 default" "$img" 'node --version' 'v24.22.2'
	check "$flavor: python3" "$img" 'python3 --version' 'Python 3'
	check "$flavor: build tools" "$img" 'gcc --version | head -1; make --version | head -1' 'GNU Make'
	check "$flavor: npm mirror env" "$img" 'echo "$NPM_CONFIG_REGISTRY|$PIP_INDEX_URL|$HOME"' 'http://npm.mirror.sdrr.internal:4873/|http://pypi.mirror.sdrr.internal:5000/index/|/tmp/home'
	label="$(docker image inspect "$img" --format '{{index .Config.Labels "org.saturdaydrive.sdrr.label"}}')"
	want=""; [ "$flavor" != base ] && want="img-$flavor"
	[ "$label" = "$want" ] && ok || bad "$flavor: label '$label', want '$want'"
done

img="${PREFIX}node:dev"
if docker image inspect "$img" >/dev/null 2>&1; then
	check "node: node 22" "$img" '/opt/node22/bin/node --version' 'v22.23.4'
	# Offline (no network): only baked versions can work, proving they're baked.
	check "node: pnpm 10 offline" "$img" 'cd /tmp && pnpm --version' '10.34.9'
	check "node: pnpm 9.15.0 offline" "$img" 'mkdir -p /tmp/p && cd /tmp/p && echo "{\"packageManager\":\"pnpm@9.15.0\"}" > package.json && pnpm --version' '9.15.0'
	check "node: yarn 1 offline" "$img" 'mkdir -p /tmp/y && cd /tmp/y && echo "{\"packageManager\":\"yarn@1.22.22\"}" > package.json && yarn --version' '1.22.22'
fi
img="${PREFIX}php:dev"
if docker image inspect "$img" >/dev/null 2>&1; then
	check "php: php 8.3" "$img" 'php -r "echo PHP_VERSION;"' '8.3.'
	check "php: extensions" "$img" 'php -m | tr "\n" " "' 'mbstring'
	check "php: xdebug off by default" "$img" 'php -m | grep -ci xdebug || true' '0'
	check "php: composer" "$img" 'composer --version 2>/dev/null' 'Composer version 2.11.1'
fi

echo "passed $pass, failed $fail, skipped images $skipped"
[ "$fail" = 0 ]
