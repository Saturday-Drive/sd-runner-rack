#!/usr/bin/env bash
# Offline tests for images/php-setup.sh: no root, no network, no apt. Fake
# php8.X binaries, dpkg-query, apt-get, phpdismod and update-alternatives
# stand in for the image build, and each check in `verify` (and each failure
# in `install`) is proven to refuse.
# Run: bash images/test-php-setup.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/php-setup.sh"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }
expect_ok()   { local name="$1"; shift; if "$@" >"$T/out" 2>&1; then ok; else bad "$name (expected success): $(cat "$T/out")"; fi; }
expect_fail() { local name="$1" want="$2"; shift 2
	if "$@" >"$T/out" 2>&1; then bad "$name (expected failure)"
	elif ! grep -qF -- "$want" "$T/out"; then bad "$name: wrong error, wanted '$want', got: $(cat "$T/out")"
	else ok; fi; }

VERSIONS=(8.0 8.1 8.2 8.3 8.4 8.5)
DEFAULT=8.3
FAKES="$T/fakes"; mkdir -p "$FAKES"

# --- a fake php: its version is its own name (php8.X). It answers exactly the
# calls php-setup.sh makes. FAKE_* variables break one version at a time:
#   FAKE_NO_MOD="8.1:gd"        8.1 lacks gd
#   FAKE_LOADED="8.2:xdebug"    8.2 loads xdebug by default
#   FAKE_NO_SWITCH="8.4:pcov"   8.4's pcov switch doesn't load pcov
cat > "$FAKES/php" <<'EOF'
#!/usr/bin/env bash
p="$0"; while [ -L "$p" ] && ! [[ "$(basename "$p")" =~ ^php8\.[0-9]$ ]]; do p="$(readlink "$p")"; done
v="$(basename "$p")"; v="${v#php}"
mods="core date json mbstring xml dom curl zip gd intl sodium mysqli pdo_mysql bcmath sqlite3 pdo_sqlite"
hit() { [ "${1:-}" = "$v:$2" ]; }
for m in $mods; do hit "${FAKE_NO_MOD:-}" "$m" && mods="${mods/ $m / }"; done
hit "${FAKE_LOADED:-}" xdebug && mods="$mods xdebug"
hit "${FAKE_LOADED:-}" pcov && mods="$mods pcov"
args=" $* "
case "$args" in
	*" -m "*) echo "[PHP Modules]"; for m in $mods; do echo "$m"; done; echo; echo "[Zend Modules]"; exit 0 ;;
esac
code="${@: -1}"
case "$code" in
	*PHP_MAJOR_VERSION*) printf '%s' "$v" ;;
	*'ini_get("xdebug.mode")'*)
		if [[ "$args" == *" zend_extension=xdebug.so "* && "$args" == *" xdebug.mode=coverage "* ]] && ! hit "${FAKE_NO_SWITCH:-}" xdebug
		then printf 'coverage '; else printf 'not-loaded '; fi
		case " $mods " in *" pcov "*) printf 'pcov' ;; *) printf -- '-' ;; esac ;;
	*'ini_get("pcov.enabled")'*)
		if [[ "$args" == *" extension=pcov.so "* && "$args" == *" pcov.enabled=1 "* ]] && ! hit "${FAKE_NO_SWITCH:-}" pcov
		then printf '1 '; else printf 'not-loaded '; fi
		case " $mods " in *" xdebug "*) printf 'xdebug' ;; *) printf -- '-' ;; esac ;;
	*) echo "fake php: unexpected call: $*" >&2; exit 9 ;;
esac
EOF
chmod 755 "$FAKES/php"

# Fake commands on PATH. Calls are logged to $T/calls.
mkdir -p "$T/path"
cat > "$T/path/dpkg-query" <<'EOF'
#!/usr/bin/env bash
# -W -f FORMAT [pkg]: answers from $FAKE_DPKG ("pkg version" lines).
fmt="$3"; pkg="${4:-}"
[ -z "$pkg" ] && [ -n "${FAKE_DPKG_LIST_FAILS:-}" ] && exit 2
if [ -n "$pkg" ]; then
	ver="$(awk -v p="$pkg" '$1 == p { print $2 }' "$FAKE_DPKG")"; [ -n "$ver" ] || exit 1
	printf '%s' "$ver"; exit 0
fi
case "$fmt" in
	*'\t'*) awk '{ printf "%s\t%s\n", $1, $2 }' "$FAKE_DPKG" ;;
	*) cat "$FAKE_DPKG" ;;
esac
EOF
for c in apt-get phpdismod; do
	printf '#!/usr/bin/env bash\necho "%s $*" >> "$FAKE_CALLS"\nrc_var="FAKE_RC_%s"; exit "${!rc_var:-0}"\n' "$c" "${c//-/_}" > "$T/path/$c"
done
cat > "$T/path/update-alternatives" <<'EOF'
#!/usr/bin/env bash
echo "update-alternatives $*" >> "$FAKE_CALLS"
[ "$1" = --set ] && [ "$2" = php ] && ln -sfn "$3" "$SDRR_PHP_BIN/php"
EOF
chmod 755 "$T/path"/*

# --- a fresh fake system: installed php8.X binaries and their package list.
fresh() {
	rm -rf "$T/sys"; mkdir -p "$T/sys/bin" "$T/sys/etc" "$T/sys/opt" "$T/sys/lists"
	: > "$T/sys/lists/Packages"
	: > "$T/calls"
	for v in "${VERSIONS[@]}"; do
		ln -s "$FAKES/php" "$T/sys/bin/php$v"
		mkdir -p "$T/sys/etc/$v/cli/conf.d" "$T/sys/etc/$v/mods-available"
	done
	ln -s "$T/sys/bin/php$DEFAULT" "$T/sys/bin/php"
	{
		for v in "${VERSIONS[@]}"; do
			if [ "$v" = "$DEFAULT" ]; then
				for e in cli common mbstring xml; do echo "php$v-$e 8.3.6-0ubuntu0.24.04.13"; done
				for e in pcov xdebug; do echo "php$v-$e 3.5.3-1+ubuntu24.04.1+deb.sury.org+1"; done
			else
				for e in cli common mbstring xml xdebug pcov; do echo "php$v-$e 1:$v.99-1+ubuntu24.04.1+deb.sury.org+1"; done
			fi
		done
		echo "php-common 2:101~+ubuntu24.04.1+deb.sury.org+1"
		echo "libgd3 2.3.3-9ubuntu5"
	} > "$T/sys/dpkg"
}
# After `install`, /opt/php/<v>/bin/php exists; for `verify` alone, make it.
links() { for v in "${VERSIONS[@]}"; do mkdir -p "$T/sys/opt/$v/bin"; ln -sfn "$T/sys/bin/php$v" "$T/sys/opt/$v/bin/php"; done; }
run() { # <php-setup args>... with the fake system
	env PATH="$T/path:$PATH" SDRR_PHP_BIN="$T/sys/bin" SDRR_PHP_ETC="$T/sys/etc" SDRR_PHP_OPT="$T/sys/opt" \
		SDRR_PHP_PREF="$HERE/apt/ondrej-php.pref" SDRR_APT_LISTS="$T/sys/lists" \
		FAKE_DPKG="$T/sys/dpkg" FAKE_CALLS="$T/calls" bash "$SCRIPT" "$@"
}
verify() { run verify "$DEFAULT" "${VERSIONS[@]}"; }
# with VAR=value <cmd>...: run with one FAKE_* setting exported, then drop it.
with() { local kv="$1" rc; shift; export "${kv?}"; "$@"; rc=$?; unset "${kv%%=*}"; return "$rc"; }

# --- the happy path, through install
fresh
rm "$T/sys/bin/php"; ln -s "$T/sys/bin/php8.5" "$T/sys/bin/php"   # alternatives would pick the newest
expect_ok "install: all six versions" run install "$DEFAULT" "${VERSIONS[@]}"
grep -qx 'apt-get update --error-on=any' "$T/calls" && ok || bad "install: apt-get update must use --error-on=any"
grep -q '^apt-get install -y --no-install-recommends .*php8\.0-xdebug.*php8\.5-pcov.* zip rsync subversion$' "$T/calls" && ok || bad "install: package list: $(grep 'apt-get install' "$T/calls")"
for v in "${VERSIONS[@]}"; do for e in cli mbstring xml curl zip gd intl mysql sqlite3 bcmath pcov xdebug; do
	grep -q "^apt-get install .* php$v-$e " "$T/calls" || bad "install: php$v-$e not installed"
done; done; ok
grep -qx 'phpdismod -v ALL -s ALL xdebug pcov' "$T/calls" && ok || bad "install: xdebug and pcov not disabled"
grep -qx "update-alternatives --set php $T/sys/bin/php$DEFAULT" "$T/calls" && ok || bad "install: default php not set"
[ "$(readlink "$T/sys/bin/php")" = "$T/sys/bin/php$DEFAULT" ] && ok || bad "install: default php is $(readlink "$T/sys/bin/php")"
for v in "${VERSIONS[@]}"; do [ "$(readlink "$T/sys/opt/$v/bin/php")" = "$T/sys/bin/php$v" ] || bad "install: /opt/php/$v/bin/php link"; done; ok
[ "$(cat "$T/sys/opt/versions")" = "$(printf '%s\n' "${VERSIONS[@]}")" ] && ok || bad "install: versions record"
grep -qxF "$(printf 'php8.4-cli\t1:8.4.99-1+ubuntu24.04.1+deb.sury.org+1')" "$T/sys/opt/packages.txt" && ok || bad "install: package record lacks exact versions"
grep -q libgd3 "$T/sys/opt/packages.txt" && bad "install: package record lists non-php packages" || ok
[ ! -e "$T/sys/lists/Packages" ] && ok || bad "install: apt lists not removed"

# --- install fails, never carries on
fresh
expect_fail "install: phpdismod failing fails the build" "phpdismod -v ALL" with FAKE_RC_phpdismod=1 run install "$DEFAULT" "${VERSIONS[@]}"
[ ! -e "$T/sys/opt/versions" ] && ok || bad "install: carried on after phpdismod failed"
fresh
expect_fail "install: apt-get update failing (PPA or key gone)" "apt-get update" with FAKE_RC_apt_get=100 run install "$DEFAULT" "${VERSIONS[@]}"
grep -q 'phpdismod' "$T/calls" && bad "install: carried on after apt-get failed" || ok

# install ends by verifying: Xdebug still loaded after the disable step fails it.
fresh
expect_fail "install: verifies at the end" "PHP 8.2 loads xdebug by default" with FAKE_LOADED=8.2:xdebug run install "$DEFAULT" "${VERSIONS[@]}"

# --- verify: each check refuses (negative cases)
fresh; links
expect_ok "verify: clean system" verify
expect_fail "verify: missing extension" "PHP 8.1 lacks the gd extension" with FAKE_NO_MOD=8.1:gd verify
expect_fail "verify: sodium missing" "PHP 8.0 lacks the sodium extension" with FAKE_NO_MOD=8.0:sodium verify
expect_fail "verify: xdebug on by default" "PHP 8.2 loads xdebug by default" with FAKE_LOADED=8.2:xdebug verify
expect_fail "verify: pcov on by default" "PHP 8.5 loads pcov by default" with FAKE_LOADED=8.5:pcov verify
expect_fail "verify: xdebug switch doesn't work" "PHP 8.4: the Xdebug coverage switches" with FAKE_NO_SWITCH=8.4:xdebug verify
expect_fail "verify: pcov switch doesn't work" "PHP 8.0: the pcov switches" with FAKE_NO_SWITCH=8.0:pcov verify
# A conf.d link left behind (phpdismod didn't really disable it).
ln -s ../../mods-available/xdebug.ini "$T/sys/etc/8.1/cli/conf.d/20-xdebug.ini"
expect_fail "verify: xdebug conf.d link left" "coverage extension still enabled" verify
rm "$T/sys/etc/8.1/cli/conf.d/20-xdebug.ini"
# Wrong default.
ln -sfn "$T/sys/bin/php8.5" "$T/sys/bin/php"
expect_fail "verify: default php not 8.3" "default php is '8.5', want 8.3" verify
ln -sfn "$T/sys/bin/php$DEFAULT" "$T/sys/bin/php"
# A version's link missing.
rm "$T/sys/opt/8.2/bin/php"
expect_fail "verify: /opt/php link missing" "/opt/8.2/bin/php missing" verify
links
# A link pointing at the wrong version.
ln -sfn "$T/sys/bin/php8.4" "$T/sys/opt/8.0/bin/php"
expect_fail "verify: link to the wrong version" "reports '8.4', want 8.0" verify
links
# Package origins.
cp "$T/sys/dpkg" "$T/dpkg.good"
echo "libicu74 74.2-1+ubuntu24.04.1+deb.sury.org+1" >> "$T/sys/dpkg"
expect_fail "verify: a library from the PPA" "libicu74 74.2-1+ubuntu24.04.1+deb.sury.org+1 came from the PPA but isn't in its allowlist" verify
cp "$T/dpkg.good" "$T/sys/dpkg"; echo "php8.3-fpm 8.3.36-1+ubuntu24.04.1+deb.sury.org+1" >> "$T/sys/dpkg"
expect_fail "verify: a php package outside the allowlist" "php8.3-fpm" verify
cp "$T/dpkg.good" "$T/sys/dpkg"; sed -i 's/^php8\.3-cli .*/php8.3-cli 8.3.36-1+ubuntu24.04.1+deb.sury.org+1/' "$T/sys/dpkg"
expect_fail "verify: 8.3 from the PPA" "php8.3-cli 8.3.36-1+ubuntu24.04.1+deb.sury.org+1 is from the PPA, want Ubuntu's" verify
cp "$T/dpkg.good" "$T/sys/dpkg"; sed -i 's/^php8\.1-cli .*/php8.1-cli 8.1.2-1ubuntu2/' "$T/sys/dpkg"
expect_fail "verify: another version not from the PPA" "php8.1-cli '8.1.2-1ubuntu2' is not from the pinned PPA" verify
cp "$T/dpkg.good" "$T/sys/dpkg"; sed -i '/^php8\.3-cli /d' "$T/sys/dpkg"
expect_fail "verify: default not installed" "php8.3-cli is not installed" verify
cp "$T/dpkg.good" "$T/sys/dpkg"
expect_fail "verify: no allowlist" "apt preferences" env PATH="$T/path:$PATH" SDRR_PHP_BIN="$T/sys/bin" SDRR_PHP_ETC="$T/sys/etc" SDRR_PHP_OPT="$T/sys/opt" \
	SDRR_PHP_PREF="$T/none.pref" FAKE_DPKG="$T/sys/dpkg" bash "$SCRIPT" verify "$DEFAULT" "${VERSIONS[@]}"
# dpkg-query failing on the full listing must not pass the origin check vacuously.
expect_fail "verify: dpkg-query listing fails" "dpkg-query failed" with FAKE_DPKG_LIST_FAILS=1 verify
expect_ok "verify: clean again after the negative cases" verify

# --- arguments
expect_fail "args: bad version" "bad PHP version '7'" run verify "$DEFAULT" 7 8.3
expect_fail "args: duplicate" "listed twice" run verify "$DEFAULT" 8.3 8.3
expect_fail "args: default not in list" "default PHP 8.3 is not in the version list" run verify "$DEFAULT" 8.0 8.1
expect_fail "args: usage" "usage" run nope

echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
