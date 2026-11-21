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
# Job scratch on disk, never tmpfs, as on the rack (the wp flavor refuses a
# database on tmpfs; on WSL /tmp is tmpfs).
SCRATCH="$(disk_scratch)" || { echo "no writable non-tmpfs directory for job scratch (set SDRR_TEST_SCRATCH)"; exit 1; }

run_job() { # <image> <shell command> -> stdout+stderr, exit status of the command
	# RW=1 drops --read-only, ONLY to prove a guard holds without it (file
	# ownership and modes, not the read-only root, must stop the job).
	local img="$1" cmd="$2" s ro=--read-only; s="$(mktemp -d -p "$SCRATCH")"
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

for flavor in base node php wp wp-e2e; do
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
	check_exact "$flavor: node 24 default" "$img" 'node --version' 'v24.22.3'
	check "$flavor: python3" "$img" 'python3 --version' 'Python 3.'
	check "$flavor: build tools" "$img" 'gcc --version | head -1; make --version | head -1' 'GNU Make'
	check_exact "$flavor: npm mirror env" "$img" 'echo "$NPM_CONFIG_REGISTRY|$PIP_INDEX_URL|$HOME"' 'http://npm.mirror.sdrr.internal:4873/|http://pypi.mirror.sdrr.internal:5000/index/|/tmp/home'
	# GitHub CLI, pinned (images/fetch-toolchains.sh gh), quiet: no telemetry,
	# no update checks, no prompts. Offline, so this proves it's baked.
	check_exact "$flavor: gh" "$img" 'gh --version | head -1 | cut -d" " -f3' '2.103.3'
	check_exact "$flavor: gh quiet env" "$img" 'echo "$GH_TELEMETRY|$GH_NO_UPDATE_NOTIFIER|$GH_NO_EXTENSION_UPDATE_NOTIFIER|$GH_PROMPT_DISABLED"' 'false|1|1|1'
	check_exact "$flavor: gh runs as the job user without a config" "$img" 'gh config get git_protocol; echo rc=$?' $'https\nrc=0'
	# The read-only tool cache (images/toolcache.sh): the layout
	# @actions/tool-cache's find() accepts, an entry per baked Node whose
	# binary reports exactly its directory's version (setup-node's
	# verifyNodeVersion), and nothing in it the job can change.
	tc_arch='a=x64; [ "$(uname -m)" = aarch64 ] && a=arm64'
	want_tc=$'./node/24.22.3/ARCH\n./node/24.22.3/ARCH.complete'
	[ "$flavor" != base ] && want_tc=$'./node/22.23.5/ARCH\n./node/22.23.5/ARCH.complete\n'"$want_tc"
	check_exact "$flavor: tool cache layout" "$img" "$tc_arch"'; echo "$RUNNER_TOOL_CACHE"; cd "$RUNNER_TOOL_CACHE" && find . -mindepth 3 | sed "s/$a/ARCH/" | sort' $'/opt/hostedtoolcache\n'"$want_tc"
	check_exact "$flavor: tool cache entries match their binaries" "$img" "$tc_arch"'; for e in "$RUNNER_TOOL_CACHE"/node/*/"$a"; do v="${e%/*}"; v="${v##*/}"; [ -f "$e.complete" ] && [ "$("$e/bin/node" --version)" = "v$v" ] || echo "BAD $e"; done; echo checked' 'checked'
	check_exact "$flavor: tool cache root-owned, not group/other-writable" "$img" 'find -L "$RUNNER_TOOL_CACHE" \( ! -user 0 -o -perm /022 \) -print | wc -l' '0'
	# Negative: even with a writable root fs the job can't add a version,
	# mark one complete, or change a baked binary.
	check_exact_rw "$flavor: tool cache: no version can be added" "$img" 'mkdir "$RUNNER_TOOL_CACHE/node/20.19.0" 2>/dev/null && echo WROTE || echo blocked' 'blocked'
	check_exact_rw "$flavor: tool cache: no marker can be planted" "$img" 'touch "$RUNNER_TOOL_CACHE/node/24.22.3/arm64.complete" "$RUNNER_TOOL_CACHE/node/24.22.3/x64.complete" 2>/dev/null && echo WROTE || echo blocked' 'blocked'
	check_exact_rw "$flavor: tool cache: baked node not replaceable" "$img" 'cp /bin/true "$RUNNER_TOOL_CACHE"/node/24.22.3/*/bin/node 2>/dev/null && echo WROTE || echo blocked' 'blocked'
	check_exact_rw "$flavor: tool cache: nothing in it writable by the job" "$img" 'find -L "$RUNNER_TOOL_CACHE" -writable 2>/dev/null | wc -l' '0'
	label="$(docker image inspect "$img" --format '{{index .Config.Labels "org.saturdaydrive.sdrr.label"}}')"
	want=""; [ "$flavor" != base ] && want="img-$flavor"
	[ "$label" = "$want" ] && ok || bad "$flavor: label '$label', want '$want'"
done

# ---------------------------------------------------------------------------
# The REAL job container (#40): the args jobContainerArgs builds and the
# agent's checker accepts (images/job-run-args.ts: offline, the engine's
# default runtime unless SDRR_TEST_RUNTIME is set), not hand-written flags.
# The runner starts the way the agent starts it, the tool cache is the one
# setup-node finds, and the pre-#40 ways fail as they did.
command -v node >/dev/null 2>&1 || { echo "FAIL: node (22.18+) is needed for images/job-run-args.ts"; exit 1; }
REAL_ROOT="$(mktemp -d -p "$SCRATCH")"; real_n=0
real_new() { # <image>: a fresh job id and scratch in RJ_ID / RJ_DIR
	real_n=$((real_n + 1)); RJ_ID="t-$real_n-$$"; RJ_DIR="$REAL_ROOT/$RJ_ID"
}
real_jit() { # <image>: the agent's decoder and writer put a fake JIT config into this job's _cfg, handed to uid 61001; prints the encoded config
	local enc; enc="$(node "$HERE/job-run-args.ts" fake-jit "$REAL_ROOT" "$RJ_ID")" || return 1
	docker run --rm --pull never --network none --user 0:0 -v "$RJ_DIR/cfg:/c" "$1" \
		chown 61001:61001 /c/.runner /c/.credentials /c/.credentials_rsaparams >/dev/null 2>&1 || return 1
	printf '%s\n' "$enc"
}
real_run() { # <image> <cmd...>: run it in the real job container (output on stdout)
	local img="$1" a; shift
	mapfile -t a < <(node "$HERE/job-run-args.ts" args "$REAL_ROOT" "$RJ_ID" "$img" "$@")
	[ "${#a[@]}" -gt 20 ] || { echo "no job args from images/job-run-args.ts"; return 99; }
	docker "${a[@]}" 2>&1
}
real_clean() { # <image>
	docker run --rm --pull never --network none --user 0:0 -v "$RJ_DIR:/s" "$1" sh -c 'rm -rf /s/* /s/.[!.]*' >/dev/null 2>&1
	rm -rf "$RJ_DIR"
}
real_check() { # <name> <image> <expected exactly> <cmd...>
	local name="$1" img="$2" want="$3" out; shift 3
	real_new; out="$(real_run "$img" "$@")"; real_clean "$img"
	if out_exact "$out" "$want"; then ok; else bad "$name (real job args): expected exactly '$want', got: $out"; fi
}
diag_log() { cat "$RJ_DIR"/diag/Runner_*.log 2>/dev/null; }

for flavor in base node php wp wp-e2e; do
	img="${PREFIX}${flavor}:dev"
	docker image inspect "$img" >/dev/null 2>&1 || continue
	# The runner starts as the agent starts it (RUNNER_CMD: bin/Runner.Listener
	# run, its config written into _cfg by the agent's own code): it reads the
	# config and gets as far as GitHub, where the network (none here) stops
	# it. `timeout` only ends the retry loop.
	real_new; real_jit "$img" >/dev/null || bad "$flavor: fake JIT config not written"
	out="$(real_run "$img" timeout -s INT 20 /home/runner/bin/Runner.Listener run)"; log="$(diag_log)"
	if out_contains "$log" "SDRRFAKE/_apis/connectionData" && ! out_contains "$out$log" "Unhandled exception"; then ok
	else bad "$flavor: the runner didn't start with its config from _cfg (it never tried GitHub): $(printf '%s\n' "$out" | tail -5)"; fi
	printf '%s\n' "$log" | grep -m1 -E "connectionData.*failed" | sed "s/^/[$flavor runner start] /"
	real_clean "$img"
	# The tool cache setup-node sees in a real job (the runner hands its own
	# RUNNER_TOOL_CACHE to every step: actions/runner HostContext.cs 409-418,
	# JobRunner.cs 174-176): the image's, read-only, with every baked Node
	# found the way @actions/tool-cache's find() looks (<v>/<arch> and
	# <arch>.complete; images/toolcache.sh). Pre-#40 it was _work/_tool: empty.
	want_v=24.22.3; [ "$flavor" != base ] && want_v="22.23.5 24.22.3"
	# shellcheck disable=SC2016  # expanded in the job container
	tc_find='a=x64; [ "$(uname -m)" = aarch64 ] && a=arm64; echo "$RUNNER_TOOL_CACHE"; for d in "$RUNNER_TOOL_CACHE"/node/*/; do v="${d%/}"; v="${v##*/}"; [ -f "$RUNNER_TOOL_CACHE/node/$v/$a.complete" ] && [ "$("$RUNNER_TOOL_CACHE/node/$v/$a/bin/node" --version)" = "v$v" ] && printf "%s " "$v"; done; echo; mkdir "$RUNNER_TOOL_CACHE/node/1.2.3" 2>/dev/null && echo WROTE || echo read-only'
	real_check "$flavor: setup-node finds the baked Node in the job's tool cache" "$img" $'/opt/hostedtoolcache\n'"$want_v "$'\nread-only' bash -c "$tc_find"
	real_check "$flavor: with the pre-#40 tool cache value it finds nothing (the test sees the bug)" "$img" $'/home/runner/_work/_tool\n\nread-only' \
		env RUNNER_TOOL_CACHE=/home/runner/_work/_tool bash -c "$tc_find"
	# The job's own view of the sandbox: the uid, read-only root, and the
	# four scratch mounts, the _cfg one included, writable.
	real_check "$flavor: the real job container: uid, read-only root, writable scratch incl. _cfg" "$img" $'61001:61001\nro\nwritable' \
		bash -c 'echo "$(id -u):$(id -g)"; touch /etc/x 2>/dev/null && echo WROTE || echo ro; for d in /home/runner/_work /home/runner/_diag /home/runner/_cfg /tmp; do touch "$d/ok" || exit 1; done; echo writable'
done

img="${PREFIX}base:dev"
if docker image inspect "$img" >/dev/null 2>&1; then
	# Pre-#40, negative: what the agent used to run fails in the real job
	# container. run.sh copies run-helper.sh into the read-only runner
	# directory (actions/runner run.sh 41) and exits 127 without a runner...
	real_new; real_jit "$img" >/dev/null
	out="$(real_run "$img" /home/runner/run.sh)"; rc=$?
	if out_contains "$out" "run-helper.sh: No such file or directory" && [ "$rc" = 127 ]; then ok; else bad "base: run.sh was expected to fail (rc $rc): $out"; fi
	real_clean "$img"
	# ...and the listener with --jitconfig (config files NOT written first)
	# aborts in HostContext's constructor before it would write them: the
	# links into _cfg point at nothing (HostContext.cs 222 -> 302-304).
	real_new; enc="$(real_jit "$img")"
	docker run --rm --pull never --network none --user 0:0 -v "$RJ_DIR:/s" "$img" sh -c 'rm -f /s/cfg/.runner /s/cfg/.credentials /s/cfg/.credentials_rsaparams' >/dev/null 2>&1
	printf '%s' "$enc" > "$RJ_DIR/tmp/jit"; chmod 0644 "$RJ_DIR/tmp/jit"
	# The old command goes in a script: the container checker (rightly)
	# refuses `--jitconfig` anywhere on the docker command line.
	# shellcheck disable=SC2016  # expanded in the job container
	printf '%s\n' 'exec /home/runner/bin/Runner.Listener run --jitconfig "$(cat /tmp/jit)"' > "$RJ_DIR/tmp/old.sh"; chmod 0644 "$RJ_DIR/tmp/old.sh"
	out="$(real_run "$img" /bin/sh /tmp/old.sh)"
	if out_contains "$out" "Unhandled exception. System.IO.FileNotFoundException: Could not find file '/home/runner/.credentials'"; then ok
	else bad "base: --jitconfig was expected to abort before handling the config: $(printf '%s\n' "$out" | head -3)"; fi
	real_clean "$img"
fi
rmdir "$REAL_ROOT" 2>/dev/null

img="${PREFIX}node:dev"
if docker image inspect "$img" >/dev/null 2>&1; then
	check_exact "node: node 22" "$img" '/opt/node22/bin/node --version' 'v22.23.5'
	# Offline (no network): only baked versions can work, proving they're baked.
	check_exact "node: pnpm 10 offline" "$img" 'cd /tmp && pnpm --version' '10.34.9'
	check_exact "node: pnpm 9.15.0 offline" "$img" 'mkdir -p /tmp/p && cd /tmp/p && echo "{\"packageManager\":\"pnpm@9.15.0\"}" > package.json && pnpm --version' '9.15.0'
	# What a rack job gets after setup-node puts the tool cache's Node 22 on
	# PATH (no pnpm/action-setup: it always downloads): Corepack's baked pnpm
	# 9.15.0 runs on it offline, and `pnpm store path` (setup-node's
	# cache: pnpm) answers inside the job's scratch.
	check_exact "node: pnpm 9.15.0 on the tool cache's Node 22, offline" "$img" 'a=x64; [ "$(uname -m)" = aarch64 ] && a=arm64; mkdir -p /tmp/p2 && cd /tmp/p2 && echo "{\"packageManager\":\"pnpm@9.15.0\"}" > package.json && PATH="$RUNNER_TOOL_CACHE/node/22.23.5/$a/bin:$PATH" && node --version && pnpm --version && pnpm store path | grep -c "^/tmp/"' $'v22.23.5\n9.15.0\n1'
	check_exact "node: yarn 1 offline" "$img" 'mkdir -p /tmp/y && cd /tmp/y && echo "{\"packageManager\":\"yarn@1.22.22\"}" > package.json && yarn --version' '1.22.22'
fi
img="${PREFIX}php:dev"
if docker image inspect "$img" >/dev/null 2>&1; then
	check_exact "php: php 8.3" "$img" 'php -r "echo PHP_MAJOR_VERSION, \".\", PHP_MINOR_VERSION;"' '8.3'
	check "php: composer" "$img" 'composer --version 2>/dev/null' 'Composer version 2.11.2'
	# Written out by hand so this checks the image independently of the
	# Dockerfile (packages/mirrors/test/flavors-dockerfiles.test.ts keeps the two equal).
	php_versions='8.0 8.1 8.2 8.3 8.4 8.5'
	check_exact "php: version record" "$img" 'tr "\n" " " < /opt/php/versions' "${php_versions:-php-not-built} "
	label="$(docker image inspect "$img" --format '{{index .Config.Labels "org.saturdaydrive.sdrr.php-versions"}}')"
	[ "$label" = "$php_versions" ] && ok || bad "php: php-versions label '$label'"
	for v in $php_versions; do
		p="/opt/php/$v/bin/php"
		check_exact "php $v: version" "$img" "$p -r 'echo PHP_MAJOR_VERSION, \".\", PHP_MINOR_VERSION;'" "$v"
		# Every required extension, each on its own line of php -m.
		check_exact "php $v: extensions" "$img" "$p -m | tr A-Z a-z > /tmp/m; for e in mbstring xml dom curl zip gd intl sodium mysqli pdo_mysql bcmath sqlite3; do grep -qxF \$e /tmp/m || echo missing \$e; done; echo done" 'done'
		check_exact "php $v: xdebug and pcov off by default" "$img" "$p -m | grep -ciE '^(xdebug|pcov)\$' || true" '0'
		check_exact "php $v: no coverage without the switch" "$img" "$p -d xdebug.mode=coverage -r 'echo extension_loaded(\"xdebug\") ? \"on\" : \"off\";'" 'off'
		check_exact "php $v: Xdebug coverage switch" "$img" "$p -d zend_extension=xdebug.so -d xdebug.mode=coverage -r 'echo ini_get(\"xdebug.mode\"), \" \", function_exists(\"xdebug_start_code_coverage\") ? \"ok\" : \"no\";'" 'coverage ok'
		check_exact "php $v: pcov switch" "$img" "$p -d extension=pcov.so -d pcov.enabled=1 -r 'echo ini_get(\"pcov.enabled\"), \" \", function_exists(\"pcov\\\\start\") ? \"ok\" : \"no\";'" '1 ok'
		# Picking a version by PATH, as a workflow does; Composer runs on it.
		check_exact "php $v: chosen by PATH, composer on it" "$img" "PATH=/opt/php/$v/bin:\$PATH; php -r 'echo PHP_MAJOR_VERSION, \".\", PHP_MINOR_VERSION;'; echo; composer --version 2>&1 | grep -o 'PHP version $v' | head -1" "$v"$'\n'"PHP version $v"
	done
	check_exact "php: package record has exact PPA versions" "$img" 'grep -c "^php8\.0-cli	.*deb\.sury\.org" /opt/php/packages.txt' '1'
	check_exact "php: Ubuntu PHP 8.3" "$img" 'grep "^php8\.3-cli	" /opt/php/packages.txt | grep -c sury || true' '0'
	check "php: wp-cli" "$img" 'wp --version 2>&1' 'WP-CLI 2.12.0'
	check_exact "php: tools" "$img" 'for c in git jq zip unzip rsync svn; do command -v $c >/dev/null || echo missing $c; done; echo done' 'done'
	# The JS unit tests: Node 22 from the node flavor's pinned fetch, yarn 1 offline.
	check_exact "php: node 22 and yarn 1 offline" "$img" 'mkdir -p /tmp/y && cd /tmp/y && echo "{\"packageManager\":\"yarn@1.22.22\"}" > package.json && PATH=/opt/node22/bin:$PATH && node --version && yarn --version' $'v22.23.5\n1.22.22'
fi

img="${PREFIX}wp:dev"
if docker image inspect "$img" >/dev/null 2>&1; then
	# Written out by hand (images/wp/versions.txt is the pin file;
	# packages/mirrors/test/wp-flavor.test.ts keeps the two equal).
	wp_versions=$'latest 7.1.5\nprevious 7.0.9\nminimum 6.9.12\ngolden 7.0.4\ngolden 6.9.7'
	check_exact "wp: baked versions" "$img" 'wp-test-setup versions' "$wp_versions"
	check_exact "wp: php flavor underneath" "$img" 'tr "\n" " " < /opt/php/versions' "${php_versions:-php-not-built} "
	check_exact "wp: MariaDB is Ubuntu 24.04's" "$img" 'dpkg-query -W -f="\${Version}" mariadb-server-core | grep -cE "^1:10\.11\.[0-9]+-0ubuntu0\.24\.04\.[0-9]+$"' '1'
	check_exact "wp: nothing under /opt/wp the job can change" "$img" 'find /opt/wp \( ! -user 0 -o -perm /022 \) -print | wc -l' '0'
	check_exact_rw "wp: baked core not writable by the job" "$img" 'touch /opt/wp/7.1.5/core/x 2>/dev/null && echo WROTE || echo blocked' 'blocked'
	check_exact "wp: no install-wp-tests.sh anywhere" "$img" 'find / -xdev -name "install-wp-tests.sh" 2>/dev/null | wc -l' '0'
	for v in 7.1.5 7.0.9 6.9.12 7.0.4 6.9.7; do
		# Setup, then the pre-installed site answers on the socket.
		check_exact "wp $v: setup, restored site on the socket" "$img" "set -e; eval \"\$(wp-test-setup $v 2>/dev/null)\"; mariadb --no-defaults --socket=\"\$SDRR_WP_DB_SOCKET\" -N -B -e \"SELECT option_value FROM wordpress_test.wptests_options WHERE option_name = 'siteurl'\"; php -r 'require getenv(\"WP_CORE_DIR\") . \"/wp-includes/version.php\"; echo \$wp_version;'; echo; wp-test-setup stop 2>/dev/null; echo stopped" $'http://example.org\n'"$v"$'\nstopped'
	done
	# No network listener: skip_networking on, and no LISTEN socket in the
	# container's network namespace (state 0A in /proc/net/tcp*).
	check_exact "wp: database has no TCP listener" "$img" 'eval "$(wp-test-setup latest 2>/dev/null)"; mariadb --no-defaults --socket="$SDRR_WP_DB_SOCKET" -N -B -e "SELECT @@skip_networking, @@log_bin, @@innodb_doublewrite, @@innodb_flush_log_at_trx_commit"; awk "\$4 == \"0A\"" /proc/net/tcp /proc/net/tcp6 2>/dev/null | wc -l' $'1\t0\t0\t2\n0'
	check_exact "wp: database runs as the job user" "$img" 'eval "$(wp-test-setup latest 2>/dev/null)"; stat -c %u "$(dirname "$SDRR_WP_DB_SOCKET")/data/ibdata1"; ps -o uid= -C mariadbd | tr -d " "' $'61000\n61000'
	check_exact "wp: datadir on tmpfs refused" "$img" 'SDRR_WP_DIR=/dev/shm/wp wp-test-setup latest >/dev/null 2>&1 && echo STARTED || echo refused' 'refused'
	check_exact "wp: unknown version refused, no download" "$img" 'wp-test-setup 5.0.0 >/dev/null 2>&1 && echo STARTED || echo refused' 'refused'
	# The golden E2E matrix's values, unchanged: current = latest, WordPress/WordPress#x.y.z = x.y.z.
	check_exact "wp: golden matrix names resolve" "$img" 'for n in current "WordPress/WordPress#7.0.4" "WordPress/WordPress#6.9.7"; do d="$(mktemp -d -p /tmp)/w"; eval "$(SDRR_WP_DIR="$d" wp-test-setup "$n" 2>/dev/null)"; echo "$WP_VERSION"; SDRR_WP_DIR="$d" wp-test-setup stop >/dev/null 2>&1; done' $'7.1.5\n7.0.4\n6.9.7'
	# Identical files are stored once across versions (hard links), and a job's copy has none.
	check_exact "wp: shared files linked in the image, never in the job's copy" "$img" 'test -n "$(find /opt/wp -type f -links +1 -print -quit)" && echo linked; eval "$(wp-test-setup "WordPress/WordPress#7.0.4" 2>/dev/null)"; find "$WP_CORE_DIR" -type f -links +1 | wc -l' $'linked\n0'
	check_exact "wp: golden form not baked refused" "$img" 'wp-test-setup "WordPress/WordPress#6.9.6" >/dev/null 2>&1 && echo STARTED || echo refused' 'refused'
	check_exact "wp: native AIO off on request" "$img" 'eval "$(wp-test-setup latest --no-native-aio 2>/dev/null)"; mariadb --no-defaults --socket="$SDRR_WP_DB_SOCKET" -N -B -e "SELECT @@innodb_use_native_aio"' '0'
	label="$(docker image inspect "$img" --format '{{index .Config.Labels "org.saturdaydrive.sdrr.php-versions"}}')"
	[ "$label" = "${php_versions:-php-not-built}" ] && ok || bad "wp: php-versions label '$label' (inherited from php)"
fi

img="${PREFIX}wp-e2e:dev"
if docker image inspect "$img" >/dev/null 2>&1; then
	# Written out by hand (packages/mirrors/test/wp-e2e-flavor.test.ts keeps
	# them equal to the Dockerfile's pins).
	cypress_version='14.5.4'
	chrome_version='157.0.8103.78'
	check_exact "wp-e2e: wp flavor underneath" "$img" 'wp-test-setup versions | wc -l; tr "\n" " " < /opt/php/versions' $'5\n'"${php_versions:-php-not-built} "
	check_exact "wp-e2e: Chrome for Testing" "$img" 'chrome --version | sed "s/ *$//"' "Google Chrome for Testing $chrome_version"
	check_exact "wp-e2e: Cypress binary, verified at build" "$img" 'cd /tmp && $SDRR_WP_E2E_TOOLKIT/node_modules/.bin/cypress version --component binary; cat "$CYPRESS_CACHE_FOLDER/'"$cypress_version"'/binary_state.json" | tr -d " \n"' "$cypress_version"$'\n{"verified":true}'
	check_exact "wp-e2e: Cypress env" "$img" 'echo "$CYPRESS_CACHE_FOLDER|$CYPRESS_INSTALL_BINARY|$CYPRESS_CRASH_REPORTS|$CYPRESS_COMMERCIAL_RECOMMENDATIONS"' '/opt/cypress-cache|0|0|0'
	# Offline: Cypress finds the baked browser (and nothing else) without a download.
	check "wp-e2e: Cypress sees chrome-for-testing $chrome_version" "$img" 'mkdir -p /tmp/p && cd /tmp/p && ln -s "$SDRR_WP_E2E_TOOLKIT/node_modules" node_modules && npx --no-install cypress info 2>&1 | tr -s " " | grep -A3 "Name: chrome-for-testing"' "Version: $chrome_version"
	check_exact "wp-e2e: no setuid sandbox helpers shipped" "$img" 'ls /opt/chrome/chrome_sandbox /opt/cypress-cache/*/Cypress/chrome-sandbox 2>/dev/null | wc -l' '0'
	check_exact "wp-e2e: nothing under /opt/chrome, /opt/cypress-cache, /opt/wp-e2e the job can change" "$img" 'find /opt/chrome /opt/cypress-cache /opt/wp-e2e ! -type l \( ! -user 0 -o -perm /022 \) -print | wc -l' '0'
	check_exact_rw "wp-e2e: Cypress cache not writable by the job" "$img" 'touch /opt/cypress-cache/'"$cypress_version"'/x 2>/dev/null && echo WROTE || echo blocked' 'blocked'
	check_exact_rw "wp-e2e: toolkit not writable by the job" "$img" 'touch "$SDRR_WP_E2E_TOOLKIT/node_modules/x" 2>/dev/null && echo WROTE || echo blocked' 'blocked'
	# The toolkit snapshot: its own CLI runs offline; locked tree without the
	# peer `node`, dev tools or wp-env's Playground runtime; never the workflow template.
	check_exact "wp-e2e: toolkit CLI runs" "$img" 'cd /tmp && node "$SDRR_WP_E2E_TOOLKIT/bin/cli.js" --version' '1.1.0'
	check_exact "wp-e2e: toolkit cypress module matches the binary" "$img" 'node -p "require(process.env.SDRR_WP_E2E_TOOLKIT + \"/node_modules/cypress/package.json\").version"' "$cypress_version"
	check_exact "wp-e2e: no peer node, dev tools, Playground runtime or workflow template" "$img" 'cd "$SDRR_WP_E2E_TOOLKIT"; ls -d node_modules/node node_modules/.bin/node node_modules/jest node_modules/eslint node_modules/@php-wasm node_modules/@wp-playground templates/github-workflow.yml 2>/dev/null | wc -l' '0'
	check_exact "wp-e2e: test data snapshot" "$img" 'test -f "$SDRR_WP_E2E_DATA/README.md" && test -d "$SDRR_WP_E2E_DATA/ninja-forms" && echo present' 'present'
	# The baked WordPress.org plugins: exactly the pin file's rows, read-only,
	# and `--plugin` puts an active copy of one in the job's site.
	baked_want="$(grep -vE '^[[:space:]]*(#|$)' "$HERE/wp-e2e/plugins.txt" | awk '{ print $1, $2 }')"
	check_exact "wp-e2e: baked plugins are the pinned ones (images/wp-e2e/plugins.txt)" "$img" 'cat /opt/wp-e2e/plugins/versions' "$baked_want"
	check_exact_rw "wp-e2e: baked plugins not writable by the job" "$img" 'touch /opt/wp-e2e/plugins/ninja-forms/x 2>/dev/null && echo WROTE || echo blocked' 'blocked'
	nf_want="$(awk '$1 == "ninja-forms" { print $2 }' <<< "$baked_want")"
	check_exact "wp-e2e: --plugin ninja-forms: core active in the job's site, a writable copy" "$img" 'set -e; eval "$(wp-e2e-setup latest 8.3 --plugin ninja-forms 2>/dev/null)"; wp plugin get ninja-forms --field=status; wp plugin get ninja-forms --field=version; p="${SDRR_WP_PLUGINS_DIR}ninja-forms"; test ! -L "$p" && test -O "$p/ninja-forms.php" && echo copy; wp-e2e-setup stop >/dev/null 2>&1' $'active\n'"$nf_want"$'\ncopy'
	check_exact "wp-e2e: without --plugin no baked plugin is in the site" "$img" 'set -e; eval "$(wp-e2e-setup latest 8.3 2>/dev/null)"; ls "$SDRR_WP_PLUGINS_DIR" | grep -cE "^(ninja-forms|mailpoet)$" || true; wp-e2e-setup stop >/dev/null 2>&1' '0'
	# wp-e2e-setup for real: the site answers on 127.0.0.1 only, served by the
	# job user, and wp-cli (through the toolkit's prefix) runs on that PHP.
	check_exact "wp-e2e: setup serves WordPress on 127.0.0.1 only, as the job user" "$img" 'set -e; eval "$(wp-e2e-setup latest 8.3 2>/dev/null)"; curl -fsS -o /dev/null -w "%{http_code}\n" "$SDRR_WP_E2E_URL/wp-login.php"; awk "\$4 == \"0A\" {print \$2}" /proc/net/tcp /proc/net/tcp6 2>/dev/null; stat -c %u "/proc/$(cat /tmp/sdrr-wp/server.pid)"; ${SDRR_WP_CLI_PREFIX}wp eval "echo PHP_MAJOR_VERSION, \".\", PHP_MINOR_VERSION, \" \", get_option(\"permalink_structure\"), \" \", get_stylesheet();"; echo; wp-e2e-setup stop >/dev/null 2>&1; echo stopped' $'200\n0100007F:22B8\n61000\n8.3 /%postname%/ twentytwentyfive\nstopped'
	for v in 8.0 8.1 8.2 8.3 8.4 8.5; do
		check_exact "wp-e2e: PHP $v serves the front page" "$img" "set -e; eval \"\$(wp-e2e-setup latest $v 2>/dev/null)\"; curl -fsS \"\$SDRR_WP_E2E_URL/\" | grep -o 'wp-theme-twentytwentyfive' | head -1; curl -fsS -o /dev/null -w '%{http_code}' \"\$SDRR_WP_E2E_URL/wp-json/\"" $'wp-theme-twentytwentyfive\n200'
	done
	for v in previous minimum; do
		check_exact "wp-e2e: WordPress $v serves" "$img" "set -e; eval \"\$(wp-e2e-setup $v 8.3 --theme twentytwentyfour 2>/dev/null)\"; curl -fsS \"\$SDRR_WP_E2E_URL/\" | grep -o 'wp-theme-twentytwentyfour' | head -1" 'wp-theme-twentytwentyfour'
	done
	# Every row of the golden E2E matrix (nf-workflows templates/golden/e2e-matrix.json
	# 1.5.0: wpVersion, php, theme), its values passed unchanged.
	while read -r gwp gphp gtheme gwant; do
		check_exact "wp-e2e: golden row $gwp php$gphp $gtheme" "$img" "set -e; eval \"\$(wp-e2e-setup '$gwp' $gphp --theme $gtheme 2>/dev/null)\"; echo \"\$WP_VERSION\"; curl -fsS \"\$SDRR_WP_E2E_URL/\" | grep -o 'wp-theme-$gtheme' | head -1" "$gwant"$'\n'"wp-theme-$gtheme"
	done <<-'ROWS'
		current 8.1 twentytwentyfive 7.1.5
		current 8.4 twentytwentyfive 7.1.5
		WordPress/WordPress#6.9.7 8.2 twentytwentythree 6.9.7
		WordPress/WordPress#7.0.4 8.3 twentytwentyfour 7.0.4
		current 8.5 twentytwentyfive 7.1.5
	ROWS
	# WordPress.org update checks, offline (images/wp-e2e/sdrr-offline-wporg.php):
	# logged in as admin, the wp-admin pages that check for updates or call
	# WordPress.org's info API, then the due cron events and the three update
	# events by name, with WP_DEBUG_LOG on: no warning in debug.log, the
	# events still scheduled (nothing removed), the update API answers 503,
	# any other external URL still meets WP_HTTP_BLOCK_EXTERNAL, and an
	# earlier pre_http_request filter (a plugin's mock) still wins.
	# <wp> <commands after setup>
	wporg_cmd() {
		cat <<-CMD
			set -e; eval "\$(wp-e2e-setup $1 8.3 2>/dev/null)"; $2
			mu="\$WP_CORE_DIR/wp-content/mu-plugins/sdrr-offline-wporg.php"
			test -f "\$mu" && echo mu-plugin=present || echo mu-plugin=absent
			u="\$SDRR_WP_E2E_URL"; j=/tmp/cookies
			curl -fsS -o /dev/null -c \$j -b \$j "\$u/wp-login.php"
			curl -fsS -o /dev/null -c \$j -b \$j -d "log=admin&pwd=password&wp-submit=Log+In&testcookie=1" "\$u/wp-login.php"
			n=0; for p in index.php update-core.php plugins.php themes.php plugin-install.php theme-install.php "site-health.php?tab=debug" options-general.php; do
				[ "\$(curl -sS -o /dev/null -w '%{http_code}' -b \$j "\$u/wp-admin/\$p")" = 200 ] && n=\$((n + 1))
			done; echo "pages=\$n"
			# Exit status ignored: which events are due varies (the page loads may
			# have spawned WP-Cron already); the three update events run by name next.
			wp cron event run --due-now >/dev/null 2>&1 || true
			echo "ran=\$(wp cron event run wp_version_check wp_update_plugins wp_update_themes 2>&1 | grep -cE "^Executed the cron event 'wp_(version_check|update_plugins|update_themes)'")"
			echo "scheduled=\$(wp cron event list --fields=hook --format=csv | grep -cxE 'wp_(version_check|update_plugins|update_themes)')"
			w="\$(cat "\$WP_CORE_DIR/wp-content/debug.log" 2>/dev/null | grep -cE 'PHP (Warning|Notice)|WordPress\.org' || true)"
			[ "\$w" = 0 ] && echo warnings=0 || echo "warnings=some"
			wp eval '\$r = wp_remote_get( "https://api.wordpress.org/core/version-check/1.7/" ); echo is_wp_error( \$r ) ? \$r->get_error_code() : wp_remote_retrieve_response_code( \$r ), " ";
				\$r = wp_remote_get( "https://example.com/" ); echo is_wp_error( \$r ) ? \$r->get_error_code() : "REACHED", " ";
				add_filter( "pre_http_request", function () { return array( "headers" => array(), "body" => "", "response" => array( "code" => 299, "message" => "mock" ), "cookies" => array() ); } );
				echo wp_remote_retrieve_response_code( wp_remote_get( "https://api.wordpress.org/plugins/update-check/1.1/" ) ), PHP_EOL;' 2>&1
			wp-e2e-setup stop >/dev/null 2>&1
		CMD
	}
	for v in latest minimum; do
		check_exact "wp-e2e: WordPress $v: update checks offline leave no warning in debug.log" "$img" "$(wporg_cmd "$v" "")" \
			$'mu-plugin=present\npages=8\nran=3\nscheduled=3\nwarnings=0\n503 http_request_not_executed 299'
	done
	# Negative: the same with the mu-plugin removed from the job's copy: the warnings are back.
	check_exact "wp-e2e: without the mu-plugin the update checks warn (the test sees the bug)" "$img" \
		"$(wporg_cmd latest 'rm -f "$WP_CORE_DIR/wp-content/mu-plugins/sdrr-offline-wporg.php"')" \
		$'mu-plugin=absent\npages=8\nran=3\nscheduled=3\nwarnings=some\nhttp_request_not_executed http_request_not_executed 299'
	check_exact "wp-e2e: refuses a non-loopback listen address" "$img" 'for h in 0.0.0.0 localhost 172.17.0.2; do wp-e2e-setup latest 8.3 --host $h >/dev/null 2>&1 && echo "LISTENED $h"; done; test ! -e /tmp/sdrr-wp && echo refused' 'refused'
	check_exact "wp-e2e: refuses tmpfs" "$img" 'SDRR_WP_DIR=/dev/shm/wp wp-e2e-setup latest 8.3 >/dev/null 2>&1 && echo STARTED || echo refused' 'refused'
	label="$(docker image inspect "$img" --format '{{index .Config.Labels "org.saturdaydrive.sdrr.php-versions"}}')"
	[ "$label" = "${php_versions:-php-not-built}" ] && ok || bad "wp-e2e: php-versions label '$label' (inherited from php)"
fi

echo "passed $pass, failed $fail, skipped images $skipped"
[ "$fail" = 0 ]
