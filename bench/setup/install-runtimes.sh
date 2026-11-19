#!/usr/bin/env bash
# sdrr-bench v1: installs the sandbox runtimes for the M2 benchmark.
#
# What it installs (docs/TEST-PLAN-M2.md "The matrix", docs/SANDBOX.md):
#   - gVisor runsc, a pinned release, checked against a hard-coded SHA-512;
#   - Kata Containers 3.x, the pinned static release, checked against a
#     hard-coded SHA-256. Only when the host has KVM; otherwise skipped
#     with a warning, and gVisor still installs;
#   - four Docker runtimes in /etc/docker/daemon.json, named as in
#     bench/config.example.json: runsc, runsc-tuned, kata-qemu, kata-clh.
#
# Everything lives under /opt/sdrr-bench/runtimes, plus one symlink
# /opt/kata (Kata's static build has that path compiled in) and our entries
# in daemon.json. A manifest records all of it, so uninstall is exact.
# daemon.json is backed up once, at the first install, and restored on
# uninstall. Other keys and other runtimes in daemon.json are never touched.
#
# Every download is pinned to a version and checked against a hash written
# in this file before it is unpacked. Nothing is piped into a shell, and no
# apt repository is added.
#
# Ubuntu 24.04 / 26.04, x86_64 only. It restarts Docker, which stops any
# running containers.
#
# Install with: sudo bench/setup/install-runtimes.sh install   (idempotent)
# Check with:   bench/setup/install-runtimes.sh status         (read-only, no root needed)
# Remove with:  sudo bench/setup/install-runtimes.sh uninstall

set -euo pipefail
# Keep -e inside $(...) too, so a failing step in a helper whose output we
# capture stops it (bash clears -e there otherwise).
shopt -s inherit_errexit
# Installed files must be world-readable (runsc re-executes as an
# unprivileged user), whatever umask sudo hands us.
umask 022

# ---------------------------------------------------------------------------
# Pins. Change a version only together with its hash, and verify the new hash
# against upstream yourself.
# ---------------------------------------------------------------------------

# gVisor release 20261116 (bucket objects created 2026-11-17; the newest
# release on 2026-11-19). Note: this is younger than the two-week wait the
# earlier pin (20261102) followed; it was bumped on request on 2026-11-19.
# Since 2026 gVisor ships one tarball holding runsc,
# containerd-shim-runsc-v1 and a gvisor-bin/ helper directory, instead
# of separate binaries (https://gvisor.dev/docs/user_guide/install/).
# 20261116 adds one helper, gvisor-bin/runsc-netgofer; the rest of the layout
# is the same as 20261102 (compared with `tar -t` on 2026-11-19).
# We use the .tar.bz2 so the gVisor-only path doesn't need zstd.
# Hash verified on 2026-11-19 against both upstream sources (they agree, and
# match a sha512sum of the whole download):
#   https://storage.googleapis.com/gvisor/releases/release/20261116/x86_64/gvisor.tar.bz2.sha512
#   https://github.com/google/gvisor/releases/download/release-20261116.0/SHA512SUMS (gvisor-x86_64.tar.bz2)
GVISOR_RELEASE="20261116"
GVISOR_URL="https://storage.googleapis.com/gvisor/releases/release/${GVISOR_RELEASE}/x86_64/gvisor.tar.bz2"
GVISOR_SHA512="c87d792d5842efb70c38ee822124cfe0821a547715e7abcf3f2b14997cd02784edaa0b91e238ec5c27a25a1b9e00bf98113398eb62a0778d8d20d4e222f8b0e0"

# Kata Containers 3.32.0 (published 2026-06-22): the last 3.x release.
# Note: Kata 4.x exists (4.3.1 on 2026-10-21). 4.0 made the Rust runtime the
# default and says Docker is "only tested with QEMU" there. We stay on the Go
# runtime of 3.x for the benchmark, as the test plan says.
# Kata publishes no checksum file. The upstream hash is the SHA-256 digest
# GitHub records for the release asset (api.github.com .../releases/tags/3.32.0,
# field "digest"). Verified on 2026-11-18 by hashing the whole download.
# The tarball is about 1.5 GB compressed.
KATA_VERSION="3.32.0"
KATA_URL="https://github.com/kata-containers/kata-containers/releases/download/${KATA_VERSION}/kata-static-${KATA_VERSION}-amd64.tar.zst"
KATA_SHA256="1449ecea50bd91fa73a94648db195d18950fe869ba4b1f12d05f55f1fa7c1b01"

# ---------------------------------------------------------------------------
# runsc-tuned flags.
# Source: https://gvisor.dev/docs/user_guide/filesystem/ (read 2026-11-18;
# raw: https://github.com/google/gvisor/blob/master/g3doc/user_guide/filesystem.md)
#   --overlay2=root:self          The root file system overlay is backed by a
#                                 file in the container's own root file system
#                                 (on disk), not memory. The doc says this is
#                                 already the default; we set it so a future
#                                 default change can't move the numbers.
#   --directfs=true               The sandbox opens files directly instead of
#                                 asking the gofer for each one. Also the
#                                 default; set explicitly for the same reason.
#   --file-access-mounts=exclusive  Bind mounts are cached aggressively instead
#                                 of being revalidated against the host.
#                                 The doc's "Exclusive bind mounts" section.
# Why the third one matters: bench/lib/core.ts runs every job with
# --read-only, so the root overlay never applies, and all job I/O goes to the
# bind mounts (/work, /tmp). Without --file-access-mounts=exclusive,
# runsc-tuned would be the same as runsc.
# It's only safe while nothing on the host changes those mounts during a job.
# The bench writes the scratch before the job and reads it after, and the
# other mounts are read-only inputs.
# 🔶 unverified: that writes from the sandbox still reach the host bind mount
# in exclusive mode as before (the doc talks only about caching). The W6
# self-test and W3 outputs under runsc-tuned will show it.
# ---------------------------------------------------------------------------
RUNSC_TUNED_ARGS=(--overlay2=root:self --directfs=true --file-access-mounts=exclusive)

# ---------------------------------------------------------------------------
# Paths.
# ---------------------------------------------------------------------------
BENCH_ROOT="/opt/sdrr-bench"
RT_ROOT="${BENCH_ROOT}/runtimes"
MANIFEST="${RT_ROOT}/manifest.json"
BACKUP="${RT_ROOT}/daemon.json.orig"   # daemon.json as it was before the first install
DAEMON_JSON="/etc/docker/daemon.json"
GVISOR_DIR="${RT_ROOT}/gvisor-${GVISOR_RELEASE}"
KATA_DIR="${RT_ROOT}/kata-${KATA_VERSION}"
# Kata's static build has /opt/kata compiled into its configs and its QEMU
# (kernel, image, firmware, virtiofsd paths), so it must be reachable there.
# We unpack into KATA_DIR and point this symlink at it, instead of editing
# Kata's files.
KATA_LINK="/opt/kata"
KATA_CONF_DIR="${KATA_DIR}/share/defaults/kata-containers"
# Rough free space needed to unpack Kata (the tarball, then its contents).
# 🔶 unverified: the unpacked size. It's an estimate from the 1.5 GB download.
KATA_FREE_GIB=8

# ---------------------------------------------------------------------------
# Small helpers.
# ---------------------------------------------------------------------------
say()  { printf '==> %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

is_root() { [ "$(id -u)" -eq 0 ]; }

need_root() {
	is_root || die "'$1' changes the system. Run it with sudo."
}

need_cmd() {
	command -v "$1" >/dev/null 2>&1 || die "missing command '$1'. $2"
}

# ---------------------------------------------------------------------------
# JSON helpers: daemon.json and the manifest, in bash + jq (this project uses
# no Python). Every helper takes its file paths as arguments, so
# bench/setup/test-install-runtimes.sh can source this script and run them on
# a temp dir, without root or Docker.
# Errors go to stderr with a non-zero return; callers run them under set -e
# (or check the status), so a failure stops the install before Docker is
# touched.
# ---------------------------------------------------------------------------

# json_read FILE: print FILE's JSON, or {} when it's absent or blank.
# Fails if it isn't exactly one JSON object, or its "runtimes" (when present)
# isn't an object. We never overwrite a daemon.json we can't parse.
json_read() {
	local f="$1"
	if [ ! -e "$f" ]; then echo '{}'; return 0; fi
	if [ ! -r "$f" ]; then echo "$f: not readable by $(id -un)" >&2; return 2; fi
	if ! grep -q '[^[:space:]]' "$f"; then echo '{}'; return 0; fi
	# -s reads every value in the file into one array, so a file holding two
	# objects back to back is rejected instead of half-read. -e makes a false
	# result a non-zero exit.
	if ! jq -e -s 'length == 1 and (.[0] | type == "object")
			and ((.[0].runtimes // {}) | type == "object")' "$f" >/dev/null 2>&1; then
		echo "$f: invalid JSON, or not one object with an object \"runtimes\"" >&2
		return 1
	fi
	jq '.' "$f"
}

# json_same A B: true when two JSON texts are equal as data (key order and
# formatting ignored). jq -S sorts keys; -c makes the output comparable.
json_same() {
	[ "$(jq -S -c . <<<"$1")" = "$(jq -S -c . <<<"$2")" ]
}

# write_atomic DEST TEXT: write TEXT to a temp file in DEST's directory, flush
# it to disk, give it DEST's mode (0644 for a new file), then rename it over
# DEST. Readers see the old file or the new one, never half of one.
# TEXT is passed whole (not piped) so a failed jq upstream can't leave an
# empty or partial file behind.
write_atomic() {
	local dest="$1" text="$2" tmp
	tmp="$(mktemp "$(dirname -- "$dest")/.sdrr-tmp-XXXXXX")" || return 1
	if ! printf '%s\n' "$text" >"$tmp" || ! sync -- "$tmp"; then
		rm -f -- "$tmp"; return 1
	fi
	if [ -e "$dest" ]; then
		chmod --reference="$dest" -- "$tmp" || { rm -f -- "$tmp"; return 1; }
	else
		chmod 0644 -- "$tmp" || { rm -f -- "$tmp"; return 1; }
	fi
	mv -f -- "$tmp" "$dest" || { rm -f -- "$tmp"; return 1; }
}

# copy_atomic SRC DEST: byte-for-byte copy of SRC over DEST, same temp+rename
# dance, with SRC's mode. Used to put the original daemon.json back exactly.
copy_atomic() {
	local src="$1" dest="$2" tmp
	tmp="$(mktemp "$(dirname -- "$dest")/.sdrr-tmp-XXXXXX")" || return 1
	if ! cat -- "$src" >"$tmp" || ! sync -- "$tmp" || ! chmod --reference="$src" -- "$tmp"; then
		rm -f -- "$tmp"; return 1
	fi
	mv -f -- "$tmp" "$dest" || { rm -f -- "$tmp"; return 1; }
}

# manifest_init MANIFEST CREATED_ROOT(0/1) DAEMON_EXISTED(0/1) BACKUP
# Writes the first-install record. Never rewrites an existing one: it holds
# the state uninstall goes back to.
manifest_init() {
	local m="$1" created="$2" existed="$3" backup="$4" text
	[ -e "$m" ] && return 0
	text="$(jq -n \
		--argjson created "$([ "$created" = 1 ] && echo true || echo false)" \
		--argjson existed "$([ "$existed" = 1 ] && echo true || echo false)" \
		--arg backup "$backup" \
		'{schema: 1,
		  tool: "bench/setup/install-runtimes.sh",
		  created_bench_root: $created,
		  daemon_json_existed: $existed,
		  daemon_json_backup: (if $existed then $backup else null end),
		  components: {},
		  runtimes: {}}')" || return 1
	write_atomic "$m" "$text"
}

# manifest_get MANIFEST KEY[.KEY...]: print the value (strings raw, anything
# else as JSON, so false prints "false"), or nothing when it's missing/null.
manifest_get() {
	local m="$1" key="$2" cur
	cur="$(json_read "$m")" || return 1
	jq -r --arg k "$key" \
		'getpath($k | split(".")) as $v
		 | if $v == null then empty
		   elif ($v | type) == "string" then $v
		   else $v | tojson end' <<<"$cur"
}

# manifest_set_component MANIFEST NAME JSON: set components.NAME (JSON "null"
# removes it).
manifest_set_component() {
	local m="$1" name="$2" val="$3" cur text
	[ -f "$m" ] || { echo "manifest missing: $m" >&2; return 1; }
	cur="$(json_read "$m")" || return 1
	text="$(jq --arg n "$name" --argjson v "$val" \
		'if $v == null then del(.components[$n]) else .components[$n] = $v end' <<<"$cur")" || return 1
	write_atomic "$m" "$text"
}

# daemon_merge DAEMON_JSON MANIFEST DESIRED_JSON: prints "changed" or
# "unchanged".
# DESIRED_JSON maps runtime name -> entry. Refuses (non-zero) when daemon.json
# already has one of those names with a value we didn't write. Entries we
# registered before but no longer want (say Kata was skipped this time) are
# removed, but only if they still hold exactly what we wrote. Every other key
# and runtime is left as it is.
daemon_merge() {
	local d="$1" m="$2" desired="$3" cfg man owned conflicts new text
	cfg="$(json_read "$d")" || return 1
	[ -f "$m" ] || { echo "manifest missing: $m" >&2; return 1; }
	man="$(json_read "$m")" || return 1
	owned="$(jq -c '.runtimes // {}' <<<"$man")" || return 1

	# Someone else registered one of our names (an apt gVisor, a manual Kata
	# setup): don't clobber it. jq's == compares as data (key order ignored).
	conflicts="$(jq -r --argjson want "$desired" --argjson owned "$owned" '
		(.runtimes // {}) as $rts
		| $want | to_entries[]
		| select($rts[.key] != null and $rts[.key] != .value and $rts[.key] != $owned[.key])
		| "\(.key): \($rts[.key] | tojson)"' <<<"$cfg")" || return 1
	if [ -n "$conflicts" ]; then
		local line
		while IFS= read -r line; do
			echo "daemon.json already has a runtime that this script didn't write: $line. Remove or rename it first." >&2
		done <<<"$conflicts"
		return 1
	fi

	# Drop our no-longer-wanted entries (only if unchanged), then add/replace
	# ours. Object + object keeps existing keys in place and appends new ones.
	new="$(jq --argjson want "$desired" --argjson owned "$owned" '
		def merged_runtimes:
			((.runtimes // {})
			 | with_entries(select(
				 .key as $k
				 | (($owned | has($k)) and ($want | has($k) | not) and (.value == $owned[$k])) | not))
			) + $want;
		merged_runtimes as $rts
		| if ($rts | length) == 0 then del(.runtimes) else .runtimes = $rts end' <<<"$cfg")" || return 1

	# Record ownership before the daemon.json write: if we crash between the
	# two, the manifest claims entries that may not exist, which is harmless
	# (we only ever remove entries that match the record). What we own now is
	# exactly DESIRED.
	text="$(jq --argjson want "$desired" '.runtimes = $want' <<<"$man")" || return 1
	write_atomic "$m" "$text" || return 1

	if json_same "$cfg" "$new"; then
		echo unchanged
	else
		write_atomic "$d" "$new" || return 1
		echo changed
	fi
}

# daemon_unmerge DAEMON_JSON MANIFEST: removes our entries (only where they
# still match what we wrote) and prints what it did:
#   restored        what's left equals the backup, so the backup file itself
#                   was put back, byte for byte;
#   kept-backup     daemon.json changed since install: their changes stay,
#                   the backup is kept for a person to look at;
#   removed         there was no daemon.json before install, and nothing else
#                   is left in it, so it was deleted;
#   kept-other-keys there was none before, but someone added other keys;
#   no-backup       the backup went missing: just wrote what's left.
daemon_unmerge() {
	local d="$1" m="$2" man cfg owned new existed backup orig
	man="$(json_read "$m")" || return 1
	cfg="$(json_read "$d")" || return 1
	owned="$(jq -c '.runtimes // {}' <<<"$man")" || return 1

	# Tell a person about our names that someone changed: we leave those.
	jq -r --argjson owned "$owned" '
		(.runtimes // {}) as $rts
		| $owned | to_entries[]
		| .key as $k
		| select(($rts | has($k)) and $rts[$k] != .value)
		| "note: runtime \"\(.key)\" changed since install, left in place"' <<<"$cfg" >&2

	new="$(jq --argjson owned "$owned" '
		((.runtimes // {})
		 | with_entries(select(.key as $k | (($owned | has($k)) and (.value == $owned[$k])) | not))
		) as $rts
		| if ($rts | length) == 0 then del(.runtimes) else .runtimes = $rts end' <<<"$cfg")" || return 1

	existed="$(jq -r '.daemon_json_existed // false' <<<"$man")" || return 1
	backup="$(jq -r '.daemon_json_backup // empty' <<<"$man")" || return 1
	if [ "$existed" = true ] && [ -n "$backup" ] && [ -e "$backup" ]; then
		orig="$(json_read "$backup")" || return 1
		if json_same "$orig" "$new"; then
			copy_atomic "$backup" "$d" || return 1
			echo restored
		else
			write_atomic "$d" "$new" || return 1
			echo kept-backup
		fi
	elif [ "$existed" != true ]; then
		if json_same "$new" '{}'; then
			rm -f -- "$d"
			echo removed
		else
			write_atomic "$d" "$new" || return 1
			echo kept-other-keys
		fi
	else
		write_atomic "$d" "$new" || return 1
		echo no-backup
	fi
}

# daemon_validate FILE: must be one JSON object (or absent).
daemon_validate() {
	json_read "$1" >/dev/null
}

# daemon_status DAEMON_JSON MANIFEST: read-only report of daemon.json
# against the manifest. Never fails: says what it couldn't read.
daemon_status() {
	local d="$1" m="$2" man owned cfg err
	owned='{}'
	if [ -e "$m" ] && man="$(json_read "$m" 2>/dev/null)"; then
		owned="$(jq -c '.runtimes // {}' <<<"$man")"
	fi
	if [ ! -e "$d" ]; then
		echo "  $d: absent"
		return 0
	fi
	if [ ! -r "$d" ]; then
		echo "  $d: unreadable"
		return 0
	fi
	if ! cfg="$(json_read "$d" 2>&1)"; then
		echo "  $d: INVALID: $cfg"
		return 0
	fi
	if [ "$(jq '.runtimes // {} | length' <<<"$cfg")" = 0 ]; then
		echo "  $d: no runtimes registered"
	fi
	# One tab-separated line per runtime: name, tag, compact entry. jq decides
	# the tag (it compares as data); bash pads the name.
	local name tag entry
	while IFS=$'\t' read -r name tag entry; do
		[ -n "$name" ] || continue
		if [ -n "$entry" ]; then
			printf '  %-12s [%s] %s\n' "$name" "$tag" "$entry"
		else
			printf '  %-12s [%s]\n' "$name" "$tag"
		fi
	done < <(jq -r --argjson owned "$owned" '
		(.runtimes // {}) as $rts
		| ($rts | to_entries[]
		   | .key as $k
		   | [$k,
		      (if ($owned | has($k)) then
		         (if $owned[.key] == .value then "ours" else "ours, CHANGED since install" end)
		       else "not ours" end),
		      (.value | tojson)] | @tsv),
		  ($owned | keys_unsorted[] | . as $k | select(($rts | has($k)) | not)
		   | [., "ours, MISSING from daemon.json", ""] | @tsv)' <<<"$cfg")
}

# ---------------------------------------------------------------------------
# Host checks.
# ---------------------------------------------------------------------------
check_host() {
	[ "$(uname -s)" = "Linux" ] || die "Linux only (this is $(uname -s))."
	local arch
	arch="$(uname -m)"
	[ "$arch" = "x86_64" ] || die "x86_64 only (this is $arch). The pins are for x86_64."
	[ -r /etc/os-release ] || die "can't read /etc/os-release."
	local id ver
	id="$(. /etc/os-release && echo "${ID:-}")"
	ver="$(. /etc/os-release && echo "${VERSION_ID:-}")"
	case "$id:$ver" in
		ubuntu:24.04|ubuntu:26.04) ;;
		*) die "Ubuntu 24.04 or 26.04 only (this is ${id:-unknown} ${ver:-unknown})." ;;
	esac
}

# KVM for Kata: the CPU must have VT-x (vmx) or AMD-V (svm), and /dev/kvm
# must exist, which means virtualization is on in the firmware and the kvm
# module is loaded. Prints the reason when missing.
kvm_problem() {
	if ! grep -qwE 'vmx|svm' /proc/cpuinfo; then
		echo "the CPU reports no vmx/svm flag (no VT-x/AMD-V, or it's off in the BIOS/UEFI)"
	elif [ ! -c /dev/kvm ]; then
		echo "/dev/kvm is missing (virtualization off in the BIOS/UEFI, or the kvm_intel/kvm_amd module isn't loaded)"
	fi
}

# The host's default Docker daemon must be the systemd one using
# /etc/docker/daemon.json. Snap Docker keeps its config elsewhere.
check_docker() {
	need_cmd docker "Install Docker Engine first."
	need_cmd systemctl "This script expects systemd."
	if command -v snap >/dev/null 2>&1 && snap list docker >/dev/null 2>&1; then
		die "Docker is installed as a snap; its daemon.json is not /etc/docker/daemon.json. Use the docker-ce or docker.io package."
	fi
	systemctl cat docker.service >/dev/null 2>&1 || die "no docker.service unit found."
	[ -d /etc/docker ] || die "/etc/docker doesn't exist; is Docker Engine installed?"
}

# Wait up to 60 s for the daemon to answer after a restart.
docker_up() {
	local i
	for i in $(seq 1 30); do
		docker info >/dev/null 2>&1 && return 0
		sleep 2
	done
	return 1
}

# Validate the daemon config: JSON shape with jq, then dockerd's own
# check where this Docker has it (--validate, Docker 23 and later).
validate_daemon_json() {
	daemon_validate "$DAEMON_JSON" || return 1
	if [ -f "$DAEMON_JSON" ] && dockerd --help 2>/dev/null | grep -q -- '--validate'; then
		dockerd --validate --config-file="$DAEMON_JSON" >/dev/null || return 1
	fi
}

# Restart Docker with the new daemon.json. If the new config is rejected or
# Docker doesn't come back, put the pre-change file back, restart again, and
# fail. PRE is the copy taken just before this run changed anything ("" means
# there was no file).
restart_docker_or_rollback() {
	local pre="$1"
	rollback() {
		warn "restoring the previous $DAEMON_JSON"
		if [ -n "$pre" ]; then
			cp -p "$pre" "${DAEMON_JSON}.sdrr-rollback" && mv -f "${DAEMON_JSON}.sdrr-rollback" "$DAEMON_JSON"
		else
			rm -f "$DAEMON_JSON"
		fi
		systemctl restart docker || true
		docker_up || warn "Docker still isn't answering. Check: journalctl -u docker -n 50"
	}
	if ! validate_daemon_json; then
		rollback
		die "the new $DAEMON_JSON didn't validate; nothing else was changed in Docker."
	fi
	say "restarting Docker (running containers will stop)"
	if ! systemctl restart docker || ! docker_up; then
		journalctl -u docker -n 30 --no-pager 2>/dev/null || true
		rollback
		die "Docker didn't restart with the new config; the previous config is back."
	fi
}

# Copy daemon.json before this run changes it, for rollback. Prints the copy's
# path, or "" when there's no daemon.json.
snapshot_daemon_json() {
	if [ -f "$DAEMON_JSON" ]; then
		local snap="${RT_ROOT}/daemon.json.pre-run"
		cp -p "$DAEMON_JSON" "$snap"
		echo "$snap"
	else
		echo ""
	fi
}

# Download URL into DIR/NAME and check its hash before anything reads it.
# HASH_CMD is sha512sum or sha256sum. HTTPS only, also on redirects.
fetch_verified() {
	local url="$1" dest="$2" hash_cmd="$3" want="$4"
	say "downloading $url"
	curl -fL --proto '=https' --proto-redir '=https' --tlsv1.2 --retry 3 \
		--retry-delay 2 -o "$dest" "$url"
	say "checking $hash_cmd"
	# --strict: a malformed line is an error, not a skipped line.
	if ! printf '%s  %s\n' "$want" "$dest" | "$hash_cmd" --check --strict --quiet; then
		rm -f "$dest"
		die "checksum mismatch for $url. Not installing it."
	fi
}

# Download area on disk (not /tmp, which can be tmpfs and too small for Kata).
make_dl_dir() {
	mktemp -d "${RT_ROOT}/.dl-XXXXXX"
}

# ---------------------------------------------------------------------------
# gVisor.
# ---------------------------------------------------------------------------
install_gvisor() {
	local have
	have="$(manifest_get "$MANIFEST" components.gvisor.version)"
	if [ "$have" = "$GVISOR_RELEASE" ] && [ -x "${GVISOR_DIR}/runsc" ] && [ -d "${GVISOR_DIR}/gvisor-bin" ]; then
		say "gVisor $GVISOR_RELEASE already installed in $GVISOR_DIR"
		return 0
	fi
	need_cmd bzip2 "Install it with: sudo apt install bzip2"

	local dl stage
	dl="$(make_dl_dir)"
	stage="${RT_ROOT}/.stage-gvisor"
	rm -rf "$stage"
	mkdir -p "$stage"
	fetch_verified "$GVISOR_URL" "$dl/gvisor.tar.bz2" sha512sum "$GVISOR_SHA512"
	# Flat tarball: runsc, containerd-shim-runsc-v1, gvisor-bin/. Root-owned
	# files, no setuid bits carried over.
	tar -xjf "$dl/gvisor.tar.bz2" -C "$stage" --no-same-owner --no-same-permissions
	rm -rf "$dl"
	local f
	for f in runsc containerd-shim-runsc-v1 gvisor-bin; do
		[ -e "$stage/$f" ] || die "gVisor tarball has no $f; the release layout changed."
	done
	# runsc re-executes itself as an unprivileged user, so it and gvisor-bin/
	# must be readable and executable by everyone, and gvisor-bin/ must stay
	# next to runsc (https://gvisor.dev/docs/user_guide/install/).
	chown -R root:root "$stage"
	chmod 0755 "$stage" "$stage/gvisor-bin"
	chmod 0755 "$stage/runsc" "$stage/containerd-shim-runsc-v1" "$stage"/gvisor-bin/*

	# Replace an earlier pin's directory, if the manifest has one.
	local old
	old="$(manifest_get "$MANIFEST" components.gvisor.dir)"
	rm -rf "$GVISOR_DIR"
	mv "$stage" "$GVISOR_DIR"
	manifest_set_component "$MANIFEST" gvisor \
		"{\"version\": \"$GVISOR_RELEASE\", \"sha512\": \"$GVISOR_SHA512\", \"dir\": \"$GVISOR_DIR\"}"
	if [ -n "$old" ] && [ "$old" != "$GVISOR_DIR" ]; then
		case "$old" in "$RT_ROOT"/gvisor-*) rm -rf "$old" ;; esac
	fi
	say "gVisor installed: $("${GVISOR_DIR}/runsc" --version 2>/dev/null | head -n 1)"
}

# ---------------------------------------------------------------------------
# Kata Containers. Returns 1 (not fatal) when it is skipped.
# ---------------------------------------------------------------------------
install_kata() {
	local why
	why="$(kvm_problem)"
	if [ -n "$why" ]; then
		warn "skipping Kata: $why. kata-qemu and kata-clh won't be registered; gVisor still is."
		return 1
	fi
	# /opt/kata must be ours (or free). Never take over an existing Kata.
	if [ -e "$KATA_LINK" ] || [ -L "$KATA_LINK" ]; then
		if [ ! -L "$KATA_LINK" ] || [[ "$(readlink "$KATA_LINK")" != "$RT_ROOT"/kata-* ]]; then
			warn "skipping Kata: $KATA_LINK already exists and isn't ours (another Kata install?). Remove it or skip Kata."
			return 1
		fi
	fi

	local have
	have="$(manifest_get "$MANIFEST" components.kata.version)"
	if [ "$have" = "$KATA_VERSION" ] && [ -x "${KATA_DIR}/bin/containerd-shim-kata-v2" ] \
		&& [ "$(readlink "$KATA_LINK" 2>/dev/null || true)" = "$KATA_DIR" ]; then
		say "Kata $KATA_VERSION already installed in $KATA_DIR"
		return 0
	fi
	need_cmd zstd "Kata ships as .tar.zst. Install it with: sudo apt install zstd"

	local free_kib
	free_kib="$(df -Pk "$RT_ROOT" | awk 'NR==2 {print $4}')"
	if [ "$free_kib" -lt $((KATA_FREE_GIB * 1024 * 1024)) ]; then
		warn "skipping Kata: less than ${KATA_FREE_GIB} GiB free under $RT_ROOT."
		return 1
	fi

	local dl stage
	dl="$(make_dl_dir)"
	stage="${RT_ROOT}/.stage-kata"
	rm -rf "$stage"
	mkdir -p "$stage"
	fetch_verified "$KATA_URL" "$dl/kata.tar.zst" sha256sum "$KATA_SHA256"
	# The tarball holds ./opt/kata/...; take only that subtree and drop the
	# ./opt/kata prefix, so it lands in our own directory.
	say "unpacking Kata (large; takes a minute)"
	tar --zstd -xf "$dl/kata.tar.zst" -C "$stage" --strip-components=3 \
		--no-same-owner --no-same-permissions ./opt/kata
	rm -rf "$dl"
	local f
	for f in bin/containerd-shim-kata-v2 bin/qemu-system-x86_64 bin/cloud-hypervisor \
		libexec/virtiofsd share/kata-containers/vmlinux.container \
		share/defaults/kata-containers/configuration-qemu.toml \
		share/defaults/kata-containers/configuration-clh.toml; do
		[ -e "$stage/$f" ] || die "Kata tarball has no $f; the release layout changed."
	done
	chown -R root:root "$stage"
	chmod 0755 "$stage"

	local old
	old="$(manifest_get "$MANIFEST" components.kata.dir)"
	rm -rf "$KATA_DIR"
	mv "$stage" "$KATA_DIR"
	# Atomic symlink swap: make the new link beside it, then rename over.
	ln -sfn "$KATA_DIR" "${KATA_LINK}.sdrr-new"
	mv -Tf "${KATA_LINK}.sdrr-new" "$KATA_LINK"
	manifest_set_component "$MANIFEST" kata \
		"{\"version\": \"$KATA_VERSION\", \"sha256\": \"$KATA_SHA256\", \"dir\": \"$KATA_DIR\", \"link\": \"$KATA_LINK\"}"
	if [ -n "$old" ] && [ "$old" != "$KATA_DIR" ]; then
		case "$old" in "$RT_ROOT"/kata-*) rm -rf "$old" ;; esac
	fi
	say "Kata installed: $KATA_DIR (linked from $KATA_LINK)"

	# Kata's own host check, for information only. It needs vhost_vsock and
	# the kvm modules; it doesn't change anything.
	# 🔶 unverified: the exact flags of 'kata-runtime check' in 3.32 (taken from
	# its --help in earlier 3.x releases); a failure here is only a warning.
	"${KATA_DIR}/bin/kata-runtime" --config "${KATA_CONF_DIR}/configuration-qemu.toml" \
		check --no-network-checks \
		|| warn "kata-runtime check reported problems (see above). kata-* runs may fail."
	return 0
}

# ---------------------------------------------------------------------------
# The Docker runtime entries.
#
# runsc / runsc-tuned: "path" + "runtimeArgs", as in gVisor's own docs for
# Docker (https://gvisor.dev/docs/user_guide/filesystem/ shows this exact
# daemon.json shape; https://gvisor.dev/docs/user_guide/quick_start/docker/).
# Docker then drives runsc through containerd's runc shim.
#
# kata-qemu / kata-clh: a containerd shim v2 runtime.
# Docker docs, "Alternative container runtimes"
# (https://docs.docker.com/engine/daemon/alternative-runtimes/): a shim is
# registered with "runtimeType", which may be an absolute path to the shim
# binary when it isn't on PATH, and per-runtime settings go in "options".
# Kata's Limitations doc confirms Docker 22.06+ runs Kata through its shim
# (https://github.com/kata-containers/kata-containers/blob/3.32.0/docs/Limitations.md,
# "Docker and Podman support").
# Selecting QEMU vs Cloud Hypervisor: both runtimes use the same shim binary
# and differ only in "options.ConfigPath". Docker turns "options" into
# containerd's runtimeoptions.v1.Options for non-runc shims (moby
# daemon/internal/libcontainerd/shimopts/convert.go), and the Kata shim reads
# ConfigPath from exactly that type before falling back to KATA_CONF_FILE
# (kata-containers 3.32.0 src/runtime/pkg/containerd-shim-v2/create.go,
# loadRuntimeConfig).
# 🔶 unverified: no official Kata doc page describes this Docker setup end to
# end; it's assembled from the Docker doc and the two source files above.
# Docker networking under Kata is also untested here; W6 will show it.
# ---------------------------------------------------------------------------
desired_runtimes_json() {
	local with_kata="$1"
	# The tuned flags become a JSON array of strings, one per line in, so no
	# flag is split or re-quoted. (Not jq --args: jq would read "--overlay2=..."
	# as one of its own options.)
	local tuned
	tuned="$(printf '%s\n' "${RUNSC_TUNED_ARGS[@]}" | jq -R . | jq -s -c .)" || return 1
	jq -n -c --argjson tuned "$tuned" --arg gdir "$GVISOR_DIR" --arg with_kata "$with_kata" \
		--arg kdir "$KATA_DIR" --arg kconf "$KATA_CONF_DIR" '
		{"runsc":       {path: "\($gdir)/runsc"},
		 "runsc-tuned": {path: "\($gdir)/runsc", runtimeArgs: $tuned}}
		+ (if $with_kata == "1" then
			("\($kdir)/bin/containerd-shim-kata-v2") as $shim
			| {"kata-qemu": {runtimeType: $shim, options: {ConfigPath: "\($kconf)/configuration-qemu.toml"}},
			   "kata-clh":  {runtimeType: $shim, options: {ConfigPath: "\($kconf)/configuration-clh.toml"}}}
		   else {} end)'
}

print_docker_runtimes() {
	say "docker info --format '{{json .Runtimes}}'"
	docker info --format '{{json .Runtimes}}' | jq .
}

# ---------------------------------------------------------------------------
# Subcommands.
# ---------------------------------------------------------------------------
cmd_install() {
	need_root install
	check_host
	check_docker
	need_cmd curl "Install it with: sudo apt install curl"
	need_cmd jq "Install it with: sudo apt install jq"
	need_cmd sha512sum "It's in coreutils."

	# Note what exists before we create anything, so uninstall removes only
	# what we made.
	local created_root=0
	[ -d "$BENCH_ROOT" ] || created_root=1
	install -d -m 0755 -o root -g root "$BENCH_ROOT" "$RT_ROOT"

	# Validate the current daemon.json before touching anything: if it's
	# already broken, stop and let a person fix it.
	daemon_validate "$DAEMON_JSON" || die "$DAEMON_JSON isn't valid JSON. Fix it first."

	# Back up daemon.json once, at the first install. Later installs keep the
	# first backup: that's the state uninstall goes back to.
	if [ ! -f "$MANIFEST" ]; then
		local existed=0
		if [ -f "$DAEMON_JSON" ]; then
			existed=1
			[ -f "$BACKUP" ] || cp -p "$DAEMON_JSON" "$BACKUP"
		fi
		manifest_init "$MANIFEST" "$created_root" "$existed" "$BACKUP"
	fi

	install_gvisor
	local with_kata=1
	install_kata || with_kata=0
	if [ "$with_kata" = 0 ] && [ -n "$(manifest_get "$MANIFEST" components.kata.dir)" ]; then
		warn "Kata from an earlier install is still on disk; run uninstall to remove it."
	fi

	local pre change
	pre="$(snapshot_daemon_json)"
	change="$(daemon_merge "$DAEMON_JSON" "$MANIFEST" "$(desired_runtimes_json "$with_kata")")"
	if [ "$change" = "unchanged" ]; then
		say "$DAEMON_JSON already has these runtimes; Docker not restarted"
	else
		say "updated $DAEMON_JSON"
		restart_docker_or_rollback "$pre"
	fi
	if [ -n "$pre" ]; then rm -f "$pre"; fi
	print_docker_runtimes
	say "done. Check with: $0 status"
}

cmd_uninstall() {
	need_root uninstall
	need_cmd jq "Install it with: sudo apt install jq"
	if [ ! -f "$MANIFEST" ]; then
		say "no manifest at $MANIFEST: nothing installed by this script."
		return 0
	fi
	check_docker

	# 1. daemon.json first, while the binaries are still there, so Docker
	#    never points at a runtime that doesn't exist.
	local pre change
	pre="$(snapshot_daemon_json)"
	change="$(daemon_unmerge "$DAEMON_JSON" "$MANIFEST")"
	case "$change" in
		restored)        say "restored $DAEMON_JSON from the backup taken at install" ;;
		removed)         say "removed $DAEMON_JSON (there was none before install)" ;;
		kept-backup)     warn "$DAEMON_JSON changed since install: removed only our runtimes, kept other changes. Original kept at $BACKUP" ;;
		kept-other-keys) warn "$DAEMON_JSON gained other keys since install: removed only our runtimes" ;;
		no-backup)       warn "backup missing: removed only our runtimes from $DAEMON_JSON" ;;
	esac
	if [ -n "$pre" ] && [ -f "$DAEMON_JSON" ] && cmp -s "$pre" "$DAEMON_JSON"; then
		say "daemon.json unchanged; Docker not restarted"
	else
		restart_docker_or_rollback "$pre"
	fi
	if [ -n "$pre" ]; then rm -f "$pre"; fi

	# 2. Files. Only paths the manifest names, and only inside RT_ROOT.
	local gdir kdir klink created
	gdir="$(manifest_get "$MANIFEST" components.gvisor.dir)"
	kdir="$(manifest_get "$MANIFEST" components.kata.dir)"
	klink="$(manifest_get "$MANIFEST" components.kata.link)"
	created="$(manifest_get "$MANIFEST" created_bench_root)"
	if [ -n "$klink" ] && [ -L "$klink" ] && [[ "$(readlink "$klink")" == "$RT_ROOT"/kata-* ]]; then
		rm -f "$klink"
		say "removed $klink"
	fi
	local d
	for d in "$gdir" "$kdir"; do
		case "$d" in
			"$RT_ROOT"/gvisor-*|"$RT_ROOT"/kata-*) rm -rf "$d"; say "removed $d" ;;
			"") ;;
			*) warn "manifest names $d, outside $RT_ROOT; not removing it" ;;
		esac
	done
	rm -rf "$RT_ROOT"/.dl-* "$RT_ROOT"/.stage-*
	# Keep the backup if daemon.json couldn't be put back exactly.
	if [ "$change" = "restored" ] || [ "$change" = "removed" ]; then
		rm -f "$BACKUP"
	fi
	rm -f "$MANIFEST"
	rmdir "$RT_ROOT" 2>/dev/null || warn "$RT_ROOT not empty; left in place"
	if [ "$created" = "true" ]; then
		rmdir "$BENCH_ROOT" 2>/dev/null || true
	fi
	print_docker_runtimes || true
	say "uninstalled"
}

cmd_status() {
	# Read-only. Works without root; says what it couldn't read.
	need_cmd jq "Install it with: sudo apt install jq"
	echo "Host"
	echo "  $(. /etc/os-release 2>/dev/null && echo "${PRETTY_NAME:-unknown OS}"), $(uname -m), kernel $(uname -r)"
	local why
	why="$(kvm_problem)"
	if [ -z "$why" ]; then echo "  KVM: yes (Kata can run)"; else echo "  KVM: no, $why"; fi
	if [ -c /dev/vhost-vsock ]; then echo "  /dev/vhost-vsock: present"; else echo "  /dev/vhost-vsock: absent (Kata loads vhost_vsock on demand; 🔶 if kata runs fail, try: sudo modprobe vhost_vsock)"; fi

	echo "Installed by this script"
	if [ ! -e "$MANIFEST" ]; then
		echo "  nothing (no $MANIFEST)"
	elif [ ! -r "$MANIFEST" ]; then
		echo "  $MANIFEST exists but isn't readable by $(id -un)"
	else
		local gv gd kv kd kl
		gv="$(manifest_get "$MANIFEST" components.gvisor.version)"
		gd="$(manifest_get "$MANIFEST" components.gvisor.dir)"
		kv="$(manifest_get "$MANIFEST" components.kata.version)"
		kd="$(manifest_get "$MANIFEST" components.kata.dir)"
		kl="$(manifest_get "$MANIFEST" components.kata.link)"
		if [ -n "$gv" ]; then
			local ok="missing!"; [ -x "$gd/runsc" ] && ok="ok"
			echo "  gVisor $gv in $gd ($ok; pinned here: $GVISOR_RELEASE)"
			[ "$ok" = ok ] && echo "    $("$gd/runsc" --version 2>/dev/null | head -n 1)"
		else
			echo "  gVisor: not installed"
		fi
		if [ -n "$kv" ]; then
			local ok="missing!"; [ -x "$kd/bin/containerd-shim-kata-v2" ] && ok="ok"
			echo "  Kata $kv in $kd ($ok; pinned here: $KATA_VERSION)"
			echo "    $kl -> $(readlink "$kl" 2>/dev/null || echo 'MISSING')"
		else
			echo "  Kata: not installed"
		fi
		echo "  daemon.json backup: $( [ -e "$BACKUP" ] && echo "$BACKUP" || echo none)"
	fi

	echo "Runtimes in $DAEMON_JSON"
	daemon_status "$DAEMON_JSON" "$MANIFEST" || echo "  (couldn't read)"

	echo "Runtimes Docker reports"
	local out
	if ! command -v docker >/dev/null 2>&1; then
		echo "  docker isn't installed"
	elif out="$(timeout 10 docker info --format '{{json .Runtimes}}' 2>&1)"; then
		# Only what identifies the runtime; "status" is a long features blob.
		local name entry
		while IFS=$'\t' read -r name entry; do
			printf '  %-22s %s\n' "$name" "$entry"
		done < <(printf '%s\n' "$out" | jq -r 'to_entries[] | [.key, (.value | del(.status) | tojson)] | @tsv')
	else
		echo "  couldn't ask Docker ($(printf '%s' "$out" | head -n 1)). Try with sudo, or join the docker group."
	fi
}

usage() {
	cat <<EOF
Usage: $0 [install|uninstall|status]
  install    (default) install pinned gVisor $GVISOR_RELEASE and Kata $KATA_VERSION, register
             Docker runtimes runsc, runsc-tuned, kata-qemu, kata-clh. Needs sudo.
  uninstall  undo everything install did and restore daemon.json. Needs sudo.
  status     read-only report. No root needed.
EOF
}

# Run only when executed. When sourced (bench/setup/test-install-runtimes.sh),
# it just defines the functions.
main() {
	case "${1:-install}" in
		install)         cmd_install ;;
		uninstall)       cmd_uninstall ;;
		status)          cmd_status ;;
		-h|--help|help)  usage ;;
		*)               usage >&2; exit 2 ;;
	esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
	main "$@"
fi
