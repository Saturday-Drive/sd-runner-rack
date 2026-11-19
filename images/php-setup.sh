#!/usr/bin/env bash
# Install and check the php flavor's PHP versions (images/flavors.Dockerfile,
# docs/WP-TESTING.md 2.3). Runs as root during the image build only; a job
# never runs it.
#
#   php-setup.sh install <default> <version>...   apt install, Xdebug and pcov
#                                                  off, /opt/php links, default
#                                                  php, package record, verify
#   php-setup.sh verify  <default> <version>...   the checks alone
#
# <default> is the version Ubuntu 24.04 ships (8.3): its PHP comes from the
# Ubuntu archive, every other version from Ondřej Surý's PPA, limited by
# images/apt/ondrej-php.pref. Every check fails the build; nothing here falls
# back or carries on after an error.
#
# Turning coverage on in a job (the extensions are installed but not loaded):
#   php -d zend_extension=xdebug.so -d xdebug.mode=coverage ...
#   php -d extension=pcov.so -d pcov.enabled=1 ...
# `-d xdebug.mode=coverage` alone does nothing: Xdebug isn't loaded.
#
# Paths can be moved for the offline tests (images/test-php-setup.sh):
#   SDRR_PHP_BIN   default /usr/bin          (php, php8.X)
#   SDRR_PHP_ETC   default /etc/php          (per-version conf.d dirs)
#   SDRR_PHP_OPT   default /opt/php          (/opt/php/<ver>/bin/php, records)
#   SDRR_PHP_PREF  default /etc/apt/preferences.d/ondrej-php.pref
#   SDRR_APT_LISTS default /var/lib/apt/lists

set -Eeuo pipefail
shopt -s inherit_errexit
# Say which command stopped the build (set -e alone exits silently).
trap 'printf "php-setup: FAILED (exit %s): %s\n" "$?" "$BASH_COMMAND" >&2' ERR

BIN="${SDRR_PHP_BIN:-/usr/bin}"
ETC="${SDRR_PHP_ETC:-/etc/php}"
OPT="${SDRR_PHP_OPT:-/opt/php}"
PREF="${SDRR_PHP_PREF:-/etc/apt/preferences.d/ondrej-php.pref}"
APT_LISTS="${SDRR_APT_LISTS:-/var/lib/apt/lists}"

# Extensions each version must load (php -m names, lower case). sodium is
# built into php8.X-common; dom comes with php8.X-xml; mysqli and pdo_mysql
# with php8.X-mysql.
REQUIRED_MODULES=(mbstring xml dom curl zip gd intl sodium mysqli pdo_mysql bcmath sqlite3)
# The apt packages per version. -common, -opcache (up to 8.4) and -readline
# come in as dependencies of -cli.
EXT_PACKAGES=(cli mbstring xml curl zip gd intl mysql sqlite3 bcmath pcov xdebug)
# Extensions installed but never loaded by default.
COVERAGE_MODULES=(xdebug pcov)
# A version string from the PPA always carries this (e.g. 8.4.27-1+ubuntu24.04.1+deb.sury.org+1).
PPA_MARK="deb.sury.org"

die() { printf 'php-setup: %s\n' "$*" >&2; exit 1; }

check_args() { # <default> <version>...
	local default="$1"; shift
	[ "$#" -ge 1 ] || die "no PHP versions given"
	local v seen=" " has_default=0
	for v in "$default" "$@"; do [[ "$v" =~ ^8\.[0-9]$ ]] || die "bad PHP version '$v'"; done
	for v in "$@"; do
		case "$seen" in *" $v "*) die "PHP version $v listed twice" ;; esac
		seen="$seen$v "
		[ "$v" = "$default" ] && has_default=1
	done
	[ "$has_default" = 1 ] || die "default PHP $default is not in the version list"
}

# The packages the PPA may supply: the first "Package:" record of the pref file.
allowed_from_ppa() {
	[ -r "$PREF" ] || die "apt preferences $PREF missing"
	awk '/^Package:/ && $2 != "*" { for (i = 2; i <= NF; i++) print $i; exit }' "$PREF"
}

ver_of() { "$1" -r 'echo PHP_MAJOR_VERSION, ".", PHP_MINOR_VERSION;' 2>/dev/null || true; }

verify() {
	check_args "$@"
	local default="$1"; shift
	local problems=() v php mods m out allowed pkg ver

	# The default php is Ubuntu's version.
	out="$(ver_of "$BIN/php")"
	[ "$out" = "$default" ] || problems+=("default php is '$out', want $default")

	for v in "$@"; do
		php="$OPT/$v/bin/php"
		[ -x "$php" ] || { problems+=("$php missing"); continue; }
		out="$(ver_of "$php")"
		[ "$out" = "$v" ] || { problems+=("$php reports '$out', want $v"); continue; }
		# Modules, lower-cased, one per line (php -m has section headers).
		mods="$("$php" -m 2>/dev/null | tr 'A-Z' 'a-z' || true)"
		for m in "${REQUIRED_MODULES[@]}"; do
			grep -qxF "$m" <<<"$mods" || problems+=("PHP $v lacks the $m extension")
		done
		for m in "${COVERAGE_MODULES[@]}"; do
			! grep -qxF "$m" <<<"$mods" || problems+=("PHP $v loads $m by default (must be off)")
		done
		# The documented switches turn each one on, and only that one.
		out="$("$php" -d zend_extension=xdebug.so -d xdebug.mode=coverage \
			-r 'echo extension_loaded("xdebug") ? ini_get("xdebug.mode") : "not-loaded", " ", extension_loaded("pcov") ? "pcov" : "-";' 2>&1 || true)"
		[ "$out" = "coverage -" ] || problems+=("PHP $v: the Xdebug coverage switches gave '$out', want 'coverage -'")
		out="$("$php" -d extension=pcov.so -d pcov.enabled=1 \
			-r 'echo extension_loaded("pcov") ? ini_get("pcov.enabled") : "not-loaded", " ", extension_loaded("xdebug") ? "xdebug" : "-";' 2>&1 || true)"
		[ "$out" = "1 -" ] || problems+=("PHP $v: the pcov switches gave '$out', want '1 -'")
	done

	# No ini link would load them for any SAPI.
	out="$(find "$ETC" -path '*/conf.d/*' \( -iname '*xdebug*' -o -iname '*pcov*' \) 2>/dev/null || true)"
	[ -z "$out" ] || problems+=("coverage extension still enabled: $(tr '\n' ' ' <<<"$out")")

	# Where each package came from: anything with a PPA version must be in the
	# pref file's allowlist, and the default version's PHP must be Ubuntu's.
	allowed="$(allowed_from_ppa)"
	[ -n "$allowed" ] || problems+=("no allowlist in $PREF")
	# Listed first, so a failing dpkg-query fails the check instead of leaving
	# the loop below nothing to look at.
	local listing
	listing="$(dpkg-query -W -f '${Package} ${Version}\n')" || problems+=("dpkg-query failed: can't check package origins")
	[ -n "$listing" ] || problems+=("dpkg-query listed no packages")
	while read -r pkg ver; do
		[ -n "$pkg" ] || continue
		case "$ver" in *"$PPA_MARK"*)
			grep -qxF "$pkg" <<<"$allowed" || problems+=("$pkg $ver came from the PPA but isn't in its allowlist")
		esac
	done <<<"$listing"
	ver="$(dpkg-query -W -f '${Version}' "php$default-cli" 2>/dev/null || true)"
	case "$ver" in
		"") problems+=("php$default-cli is not installed") ;;
		*"$PPA_MARK"*) problems+=("php$default-cli $ver is from the PPA, want Ubuntu's") ;;
	esac
	for v in "$@"; do
		[ "$v" = "$default" ] && continue
		ver="$(dpkg-query -W -f '${Version}' "php$v-cli" 2>/dev/null || true)"
		case "$ver" in *"$PPA_MARK"*) ;; *) problems+=("php$v-cli '$ver' is not from the pinned PPA") ;; esac
	done

	if [ "${#problems[@]}" -gt 0 ]; then
		printf 'php-setup: FAIL: %s\n' "${problems[@]}" >&2
		exit 1
	fi
	echo "php-setup: PHP $* verified (default $default; xdebug and pcov off)"
}

install_php() {
	check_args "$@"
	local default="$1"; shift
	local v e pkgs=()
	for v in "$@"; do for e in "${EXT_PACKAGES[@]}"; do pkgs+=("php$v-$e"); done; done
	export DEBIAN_FRONTEND=noninteractive
	# --error-on=any: a source that can't be fetched or verified (the PPA gone,
	# its key changed) fails here instead of being skipped with a warning.
	apt-get update --error-on=any
	apt-get install -y --no-install-recommends "${pkgs[@]}" zip rsync subversion
	# Packages enable Xdebug and pcov on install. Disable both for every
	# version and SAPI; a failure here fails the build (verify checks again).
	phpdismod -v ALL -s ALL xdebug pcov
	for v in "$@"; do
		install -d -m 0755 "$OPT/$v/bin"
		ln -sfn "$BIN/php$v" "$OPT/$v/bin/php"
	done
	# Each php8.X-cli registers itself for /usr/bin/php with priority 8X, so the
	# newest would win. The default stays Ubuntu's version.
	update-alternatives --set php "$BIN/php$default"
	# The record of what this build installed (exact versions), kept in the image.
	printf '%s\n' "$@" > "$OPT/versions"
	dpkg-query -W -f '${Package}\t${Version}\n' | awk -F'\t' '$1 ~ /^php/' | sort > "$OPT/packages.txt"
	cat "$OPT/packages.txt"
	rm -rf "${APT_LISTS:?}"/*
	verify "$default" "$@"
}

main() {
	local cmd="${1:-}"; shift || true
	case "$cmd" in
		install) [ "$#" -ge 2 ] || die "usage: install <default> <version>..."; install_php "$@" ;;
		verify) [ "$#" -ge 2 ] || die "usage: verify <default> <version>..."; verify "$@" ;;
		*) die "usage: php-setup.sh install|verify <default> <version>..." ;;
	esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
