#!/usr/bin/env bash
# Offline tests for images/wp-e2e/wp-e2e-setup and images/wp-e2e/router.php.
# wp-e2e-setup runs against the REAL wp-test-setup and wp-db with a fake
# /opt/wp tree and fake MariaDB (images/wp/test-fakes.sh), a fake PHP (its
# "web server" is a sleep), a fake wp-cli and a fake curl. No root, no
# network. Every refusal is proven to refuse. The router runs under the real
# `php -S` when php is installed. The real thing (Cypress against WordPress)
# runs in images/test-wp-e2e-smoke.sh (built image).
# Run: bash images/test-wp-e2e-setup.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SETUP="$HERE/wp-e2e/wp-e2e-setup"
ROUTER="$HERE/wp-e2e/router.php"
MU_PLUGIN="$HERE/wp-e2e/sdrr-offline-wporg.php"
# shellcheck source=images/check-lib.sh
. "$HERE/check-lib.sh"
# shellcheck source=images/wp/test-fakes.sh
. "$HERE/wp/test-fakes.sh"
# The real curl, before the fakes go first on PATH (the router checks use it).
REAL_CURL="$(command -v curl)"
BASE="$(disk_scratch)" || { echo "no writable non-tmpfs directory (set SDRR_TEST_SCRATCH)"; exit 1; }
T="$(mktemp -d -p "$BASE")"
cleanup() {
	for p in "$T"/*/db/mysqld.pid "$T"/*/server.pid "$T"/router.pid; do [ -s "$p" ] && kill "$(cat "$p")" 2>/dev/null; done
	chmod -R u+w "$T"; rm -rf "$T"
}
trap cleanup EXIT
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }
make_fakes "$T/fakes"

# --- the fake image ---------------------------------------------------------------
# WordPress 9.9.9 (latest) with two bundled themes, as wp-test-setup expects it.
mkdir -p "$T/seed"; echo seed > "$T/seed/ibdata1"; tar -C "$T/seed" -cf "$T/seed.tar" .
r="$T/opt/wp/9.9.9"
mkdir -p "$r/core/wp-includes" "$r/core/wp-content/plugins" "$r/tests/includes"
for th in twentytwentyfive twentytwentyfour; do mkdir -p "$r/core/wp-content/themes/$th"; echo "/* $th */" > "$r/core/wp-content/themes/$th/style.css"; done
printf "<?php\n\$wp_version = '9.9.9';\n" > "$r/core/wp-includes/version.php"
echo '<?php' > "$r/tests/includes/bootstrap.php"; echo '<?php' > "$r/tests/wp-tests-config.php"
cp "$T/seed.tar" "$r/db.tar.zst"; chmod -R a-w "$r/core"
printf 'latest 9.9.9 %s\n' "$(printf 'a%.0s' {1..40})" > "$T/opt/wp/versions"

# PHP 8.2 and 8.3. The fake logs its arguments; with -S it "serves" (sleeps)
# unless FAKE_PHP_SERVER=die; anything else is a wp-cli call (FAKE_WPCLI=fail fails it).
mkdir -p "$T/php"; printf '8.2\n8.3\n' > "$T/php/versions"
for v in 8.2 8.3; do
	mkdir -p "$T/php/$v/bin"
	cat > "$T/php/$v/bin/php" <<SH
#!/usr/bin/env bash
echo "php$v workers=\${PHP_CLI_SERVER_WORKERS:-} wpcli_cfg=\${WP_CLI_CONFIG_PATH:-} \$*" >> "\$FAKE_LOG"
if [ "\${1:-}" = -S ]; then
	[ "\${FAKE_PHP_SERVER:-}" = die ] && { echo "Failed to listen on \$2 (reason: Address already in use)"; exit 1; }
	# silent: running, but not the server that owns the port (it never says it started).
	[ "\${FAKE_PHP_SERVER:-}" = silent ] && exec sleep 300
	echo "PHP $v Development Server (http://\$2) started"; exec sleep 300
fi
[ "\${FAKE_WPCLI:-}" = fail ] && { echo "Error: wp-cli failed" >&2; exit 1; }
case "\$*" in *rewrite*) [ "\${FAKE_WPCLI:-}" = fail-rewrite ] && { echo "Error: rewrite failed" >&2; exit 1; } ;; esac
case "\$*" in *"plugin activate"*) [ "\${FAKE_WPCLI:-}" = fail-activate ] && { echo "Error: activation failed" >&2; exit 1; } ;; esac
exit 0
SH
	chmod +x "$T/php/$v/bin/php"
done
echo '<?php // fake wp-cli' > "$T/wp-cli.phar"
cat > "$T/fakes/curl" <<'SH'
#!/usr/bin/env bash
echo "curl ${*: -1}" >> "$FAKE_LOG"
[ -z "${FAKE_CURL:-}" ]
SH
chmod +x "$T/fakes/curl"
export SDRR_WP_TEST_SETUP="$HERE/wp/wp-test-setup" SDRR_WP_DB="$HERE/wp/wp-db" SDRR_WP_ROOT="$T/opt/wp" \
	SDRR_PHP_ROOT="$T/php" SDRR_WP_CLI="$T/wp-cli.phar" SDRR_WP_E2E_ROUTER="$ROUTER" SDRR_CURL="$T/fakes/curl" \
	SDRR_WP_E2E_MU_PLUGIN="$MU_PLUGIN" SDRR_WP_E2E_PLUGINS="$T/plugins"
unset PHP_CLI_SERVER_WORKERS GITHUB_ENV GITHUB_PATH

run() { # <work dir> <args...>: run setup, stdout to $T/out, stderr to $T/err
	local d="$1"; shift
	SDRR_WP_DIR="$d" bash "$SETUP" "$@" > "$T/out" 2> "$T/err"
}
expect_refused() { # <name> <wanted error> <env...> -- (runs: env <env...> bash SETUP <args after -->)
	local name="$1" want="$2"; shift 2
	local envs=(); while [ "$1" != -- ]; do envs+=("$1"); shift; done; shift
	if env "${envs[@]}" bash "$SETUP" "$@" > "$T/out" 2> "$T/err"; then bad "$name (expected failure)"
	elif ! grep -qF -- "$want" "$T/err"; then bad "$name: wrong error, wanted '$want', got: $(cat "$T/err")"
	else ok; fi
	[ "$(tail -n 1 "$T/out")" = false ] && ok || bad "$name: stdout doesn't end with false: $(cat "$T/out")"
}

# --- setup with the defaults ---------------------------------------------------------
W1="$T/w1"; GE="$T/github_env"; GP="$T/github_path"; : > "$GE"; : > "$GP"
if SDRR_WP_DIR="$W1" GITHUB_ENV="$GE" GITHUB_PATH="$GP" bash "$SETUP" latest 8.3 > "$T/out" 2> "$T/err"; then ok; else bad "setup latest 8.3: $(cat "$T/err")"; fi
want="export WP_CORE_DIR='$W1/core'
export SDRR_WP_DB_SOCKET='$W1/db/mysqld.sock'
export WP_VERSION='9.9.9'
export SDRR_WP_E2E_URL='http://127.0.0.1:8888'
export SDRR_WP_E2E_PHP='8.3'
export SDRR_WP_PLUGINS_DIR='$W1/core/wp-content/plugins/'
export WP_CLI_CONFIG_PATH='$W1/wp-cli.yml'
export SDRR_WP_CLI_PREFIX='env '
export PATH='$T/php/8.3/bin:$PATH'"
[ "$(cat "$T/out")" = "$want" ] && ok || bad "setup: exports: $(cat "$T/out")"
[ "$(cat "$GE")" = "$(printf 'WP_CORE_DIR=%s\nSDRR_WP_DB_SOCKET=%s\nWP_VERSION=9.9.9\nSDRR_WP_E2E_URL=http://127.0.0.1:8888\nSDRR_WP_E2E_PHP=8.3\nSDRR_WP_PLUGINS_DIR=%s\nWP_CLI_CONFIG_PATH=%s\nSDRR_WP_CLI_PREFIX=env ' "$W1/core" "$W1/db/mysqld.sock" "$W1/core/wp-content/plugins/" "$W1/wp-cli.yml")" ] && ok || bad "setup: GITHUB_ENV: $(cat "$GE")"
[ "$(cat "$GP")" = "$T/php/8.3/bin" ] && ok || bad "setup: GITHUB_PATH: $(cat "$GP")"
# Kept for the --plugin checks below: without --plugin nothing is installed.
cp "$T/err" "$T/err.default"; cp "$FAKE_LOG" "$T/log.default"
grep -qF "wp-test-setup: WordPress 9.9.9 ready" "$T/err" && ok || bad "setup: wp-test-setup didn't run: $(cat "$T/err")"
grep -qF -- "--external-url http://127.0.0.1:8888" "$T/err" && grep -qF -- "--wp-cli-prefix 'env '" "$T/err" && grep -qF "toolkit: env -u GITHUB_TOKEN -u CYPRESS_GITHUB_TOKEN node" "$T/err" && ok || bad "setup: no toolkit command line: $(cat "$T/err")"
# The server: the chosen PHP, 127.0.0.1 only, the router, 4 workers, still running.
grep -qxF "php8.3 workers=4 wpcli_cfg= -S 127.0.0.1:8888 -t $W1/core $ROUTER" "$FAKE_LOG" && ok || bad "server command: $(grep -- -S "$FAKE_LOG")"
kill -0 "$(cat "$W1/server.pid")" 2>/dev/null && ok || bad "setup: server not running"
grep -qxF "curl http://127.0.0.1:8888/wp-login.php" "$FAKE_LOG" && ok || bad "setup: never waited for /wp-login.php"
grep -qxF "php8.3 workers= wpcli_cfg=$W1/wp-cli.yml $T/wp-cli.phar theme activate twentytwentyfive" "$FAKE_LOG" && ok || bad "theme: $(grep theme "$FAKE_LOG")"
grep -qxF "php8.3 workers= wpcli_cfg=$W1/wp-cli.yml $T/wp-cli.phar rewrite structure /%postname%/" "$FAKE_LOG" && ok || bad "permalinks: $(grep rewrite "$FAKE_LOG")"
[ "$(cat "$W1/wp-cli.yml")" = "$(printf 'path: %s\nurl: http://127.0.0.1:8888' "$W1/core")" ] && ok || bad "wp-cli.yml: $(cat "$W1/wp-cli.yml")"
cfg="$W1/core/wp-config.php"
for line in "define( 'DB_HOST', 'localhost:$W1/db/mysqld.sock' );" "define( 'DB_NAME', 'wordpress_test' );" \
	"\$table_prefix = 'wptests_';" "define( 'WP_HOME', 'http://127.0.0.1:8888' );" "define( 'WP_SITEURL', 'http://127.0.0.1:8888' );" \
	"define( 'WP_HTTP_BLOCK_EXTERNAL', true );" "define( 'AUTOMATIC_UPDATER_DISABLED', true );" "require_once ABSPATH . 'wp-settings.php';"; do
	grep -qxF "$line" "$cfg" && ok || bad "wp-config.php: no line: $line"
done
grep -qE "DB_HOST', '[0-9]|:3306" "$cfg" && bad "wp-config.php: a TCP database host" || ok
[ "$(grep -cE "^define\( '[A-Z_]+_(KEY|SALT)', '[A-Za-z0-9+/]{64}' \);$" "$cfg")" = 8 ] && ok || bad "wp-config.php: salts: $(grep -E 'KEY|SALT' "$cfg")"
salts1="$(grep -E '_(KEY|SALT)' "$cfg")"
# The offline WordPress.org mu-plugin: copied into the job's core, byte for byte, 0644.
mu="$W1/core/wp-content/mu-plugins/sdrr-offline-wporg.php"
cmp -s "$MU_PLUGIN" "$mu" && ok || bad "mu-plugin not copied into $mu"
[ "$(stat -c %a "$mu" 2>/dev/null)" = 644 ] && ok || bad "mu-plugin mode: $(stat -c %a "$mu" 2>/dev/null)"
# No DISABLE_WP_CRON: plugins under test keep their own cron events.
grep -q "DISABLE_WP_CRON" "$cfg" && bad "wp-config.php disables WP-Cron" || ok
if command -v php >/dev/null 2>&1; then php -l "$cfg" >/dev/null 2>&1 && ok || bad "wp-config.php: not valid PHP"; fi
# eval'd, as a job does; under set -e.
( set -e; eval "$(cat "$T/out")"; [ "$SDRR_WP_E2E_URL" = http://127.0.0.1:8888 ] && [ "$SDRR_WP_CLI_PREFIX" = "env " ] && [ "$(command -v php)" = "$T/php/8.3/bin/php" ] ) && ok || bad "setup: output doesn't eval"
# A second setup in the same dir is refused (wp-test-setup: one version per dir).
expect_refused "same dir twice" "already set up" SDRR_WP_DIR="$W1" -- latest 8.3
# stop: server and database gone.
server="$(cat "$W1/server.pid")"
SDRR_WP_DIR="$W1" bash "$SETUP" stop > /dev/null 2>&1 && ok || bad "stop failed"
sleep 0.2; kill -0 "$server" 2>/dev/null && bad "stop: server still running" || ok
bash "$HERE/wp/wp-db" status --dir "$W1/db" > /dev/null 2>&1 && bad "stop: database still running" || ok

# The baked plugins (images/wp-e2e/plugins.txt in the real image), read-only.
mkdir -p "$T/plugins/ninja-forms/includes" "$T/plugins/mailpoet" "$T/plugins/broken"
printf '<?php\n/* Plugin Name: Ninja Forms\nVersion: 3.16.1 */\n' > "$T/plugins/ninja-forms/ninja-forms.php"
echo '<?php // a' > "$T/plugins/ninja-forms/includes/a.php"
printf '<?php\n/* Plugin Name: MailPoet\nVersion: 5.17.2 */\n' > "$T/plugins/mailpoet/mailpoet.php"
printf 'ninja-forms 3.16.1\nmailpoet 5.17.2\nbroken 1.0\n' > "$T/plugins/versions"
chmod -R a-w "$T/plugins"

# --- baked plugins (--plugin): copied, activated in order, before the server --------------
grep -qF "baked plugins active: none" "$T/err.default" && ok || bad "no --plugin: log line: $(cat "$T/err.default")"
grep -qF "plugin activate" "$T/log.default" && bad "no --plugin: a plugin was activated" || ok
: > "$FAKE_LOG"
WP1="$T/wp1"
if SDRR_WP_DIR="$WP1" bash "$SETUP" latest 8.3 --plugin ninja-forms --plugin mailpoet > "$T/out" 2> "$T/err"; then ok; else bad "--plugin ninja-forms mailpoet: $(cat "$T/err")"; fi
pd="$WP1/core/wp-content/plugins"
cmp -s "$T/plugins/ninja-forms/includes/a.php" "$pd/ninja-forms/includes/a.php" && cmp -s "$T/plugins/mailpoet/mailpoet.php" "$pd/mailpoet/mailpoet.php" && ok || bad "--plugin: not copied: $(find "$pd" | head)"
[ -w "$pd/ninja-forms/ninja-forms.php" ] && [ -w "$pd/ninja-forms/includes" ] && ok || bad "--plugin: the job's copy isn't writable"
[ ! -L "$pd/ninja-forms" ] && ok || bad "--plugin: a link into the image, not a copy"
# Order: permalinks, each plugin in the order given, then the server.
order="$(grep -oE "rewrite structure|plugin activate [a-z-]+| -S " "$FAKE_LOG" | tr '\n' '|')"
[ "$order" = "rewrite structure|plugin activate ninja-forms|plugin activate mailpoet| -S |" ] && ok || bad "--plugin: order: $order"
grep -qxF "php8.3 workers= wpcli_cfg=$WP1/wp-cli.yml $T/wp-cli.phar plugin activate ninja-forms" "$FAKE_LOG" && ok || bad "--plugin: activation command: $(grep activate "$FAKE_LOG")"
grep -qF "baked plugins active: ninja-forms 3.16.1, mailpoet 5.17.2" "$T/err" && ok || bad "--plugin: log line: $(cat "$T/err")"
SDRR_WP_DIR="$WP1" bash "$SETUP" stop > /dev/null 2>&1
# Refusals: before anything is set up (nothing copied, nothing activated, no server).
: > "$FAKE_LOG"
expect_refused "--plugin not baked" "plugin akismet isn't baked into this image (it has: ninja-forms 3.16.1, mailpoet 5.17.2, broken 1.0, )" SDRR_WP_DIR="$T/wp2" -- latest 8.3 --plugin ninja-forms --plugin akismet
expect_refused "--plugin twice" "plugin ninja-forms named twice" SDRR_WP_DIR="$T/wp2" -- latest 8.3 --plugin ninja-forms --plugin ninja-forms
for s in ../x NinjaForms "" "a b" "-x" "x/y"; do
	expect_refused "--plugin '$s'" "must be a plugin slug" SDRR_WP_DIR="$T/wp2" -- latest 8.3 --plugin "$s"
done
expect_refused "--plugin without a value" "--plugin needs a value" SDRR_WP_DIR="$T/wp2" -- latest 8.3 --plugin
expect_refused "--plugin incomplete in the image" "the image's plugin broken is incomplete: no $T/plugins/broken/broken.php" SDRR_WP_DIR="$T/wp2" -- latest 8.3 --plugin broken
expect_refused "--plugin, no baked plugins" "no $T/none/versions: this image bakes no plugins" SDRR_WP_E2E_PLUGINS="$T/none" SDRR_WP_DIR="$T/wp2" -- latest 8.3 --plugin ninja-forms
[ ! -e "$T/wp2" ] && ok || bad "a --plugin refusal still created the work dir"
grep -qE -- " -S |plugin activate" "$FAKE_LOG" && bad "a --plugin refusal activated or served something" || ok
# Activation fails: refused, no server.
expect_refused "--plugin activation fails" "wp-cli couldn't activate plugin ninja-forms" FAKE_WPCLI=fail-activate SDRR_WP_DIR="$T/wp3" -- latest 8.3 --plugin ninja-forms
grep -qF -- " -S " "$FAKE_LOG" && bad "a failed activation still started the server" || ok
SDRR_WP_DIR="$T/wp3" bash "$SETUP" stop > /dev/null 2>&1

# --- options ---------------------------------------------------------------------------
: > "$FAKE_LOG"
if PHP_CLI_SERVER_WORKERS=2 SDRR_WP_DIR="$T/w2" bash "$SETUP" 9.9.9 8.2 --port 9123 --theme twentytwentyfour --no-native-aio > "$T/out" 2> "$T/err"; then ok; else bad "setup with options: $(cat "$T/err")"; fi
grep -qxF "php8.2 workers=2 wpcli_cfg= -S 127.0.0.1:9123 -t $T/w2/core $ROUTER" "$FAKE_LOG" && ok || bad "options: server: $(grep -- -S "$FAKE_LOG")"
grep -qF "theme activate twentytwentyfour" "$FAKE_LOG" && ok || bad "options: theme"
grep -qF -- "--innodb-use-native-aio=0" "$FAKE_LOG" && ok || bad "options: --no-native-aio not passed down"
grep -qxF "export SDRR_WP_E2E_URL='http://127.0.0.1:9123'" "$T/out" && grep -qxF "export SDRR_WP_E2E_PHP='8.2'" "$T/out" && ok || bad "options: exports: $(cat "$T/out")"
[ "$salts1" != "$(grep -E '_(KEY|SALT)' "$T/w2/core/wp-config.php")" ] && ok || bad "salts are the same in two setups"
SDRR_WP_DIR="$T/w2" bash "$SETUP" stop > /dev/null 2>&1

# --- a golden E2E matrix row's values, passed unchanged (wpVersion, php, theme) ----------
for name in current 'WordPress/WordPress#9.9.9'; do
	d="$(mktemp -d -p "$T")/w"
	if SDRR_WP_DIR="$d" bash "$SETUP" "$name" 8.2 --theme twentytwentyfour > "$T/out" 2> "$T/err"; then ok; else bad "setup '$name': $(cat "$T/err")"; fi
	grep -qxF "export WP_VERSION='9.9.9'" "$T/out" && ok || bad "setup '$name': $(cat "$T/out")"
	SDRR_WP_DIR="$d" bash "$SETUP" stop > /dev/null 2>&1
done
expect_refused "golden form, not baked" "isn't baked into this image" SDRR_WP_DIR="$T/w-golden" -- 'WordPress/WordPress#9.0.1' 8.3
expect_refused "golden form, not a release" "isn't latest, previous, minimum, current" SDRR_WP_DIR="$T/w-golden" -- 'WordPress/WordPress#trunk' 8.3
[ ! -e "$T/w-golden/core" ] && ok || bad "golden form refused after copying core"

# --- refusals: before anything is created, and `false` left for eval --------------------
for h in 0.0.0.0 192.168.1.10 10.0.0.5 localhost ::1 :: 127.0.0.2 "" "127.0.0.1 "; do
	expect_refused "host '$h'" "refusing to listen on '$h'" SDRR_WP_DIR="$T/w3" -- latest 8.3 --host "$h"
done
[ ! -e "$T/w3" ] && ok || bad "a refused host still created the work dir"
grep -qF -- "-S" "$FAKE_LOG" && grep -- "-S" "$FAKE_LOG" | grep -qv "127.0.0.1:" && bad "a server started on another address" || ok
for p in 80 1023 65536 8x "" -1 99999; do
	expect_refused "port '$p'" "must be a number from 1024 to 65535" SDRR_WP_DIR="$T/w3" -- latest 8.3 --port "$p"
done
expect_refused "unknown PHP" "PHP 7.4 isn't in this image (it has: 8.2 8.3 )" SDRR_WP_DIR="$T/w3" -- latest 7.4
expect_refused "malformed PHP" "must look like 8.3" SDRR_WP_DIR="$T/w3" -- latest "8.3;id"
expect_refused "no PHP version" "usage: wp-e2e-setup <wp-version> <php-version>" SDRR_WP_DIR="$T/w3" -- latest
expect_refused "unknown WordPress" "isn't baked into this image" SDRR_WP_DIR="$T/w3" -- 5.0.0 8.3
expect_refused "malformed theme" "must be a theme directory name" SDRR_WP_DIR="$T/w3" -- latest 8.3 --theme "../x"
expect_refused "unknown option" "unknown option --listen" SDRR_WP_DIR="$T/w3" -- latest 8.3 --listen
expect_refused "bad worker count" "PHP_CLI_SERVER_WORKERS" PHP_CLI_SERVER_WORKERS=0 SDRR_WP_DIR="$T/w3" -- latest 8.3
expect_refused "root" "refusing to run as root: the job user runs the site" FAKE_ID_U=0 SDRR_WP_DIR="$T/w3" -- latest 8.3
expect_refused "relative work dir" "must be absolute" SDRR_WP_DIR=rel/dir -- latest 8.3
expect_refused "quote in PATH" "PATH contains a single quote" "PATH=$PATH:/it's" SDRR_WP_DIR="$T/w3" -- latest 8.3
expect_refused "no mu-plugin in the image" "no $T/missing.php: this image's wp-e2e flavor is incomplete" SDRR_WP_E2E_MU_PLUGIN="$T/missing.php" SDRR_WP_DIR="$T/w3" -- latest 8.3
[ ! -e "$T/w3" ] && ok || bad "a refusal still created the work dir"
if [ "$(stat -f -c %T /dev/shm 2>/dev/null)" = tmpfs ] && [ -w /dev/shm ]; then
	S="$(mktemp -d -p /dev/shm)"
	expect_refused "tmpfs work dir" "on tmpfs (RAM)" SDRR_WP_DIR="$S/wp" -- latest 8.3
	# Its own check, first: before the PHP version is even looked at (and before wp-test-setup's).
	expect_refused "tmpfs work dir, checked first" "on tmpfs (RAM)" SDRR_WP_DIR="$S/wp" -- latest 7.4
	[ ! -e "$S/wp" ] && ok || bad "tmpfs: created something before refusing"
	rm -rf "$S"
else
	echo "no writable tmpfs /dev/shm here: tmpfs refusal not run"
fi
# A theme WordPress doesn't bundle (checked after the copy: refused, nothing served).
: > "$FAKE_LOG"
expect_refused "unbundled theme" "theme 'twentyten' isn't bundled with WordPress 9.9.9 (it has: twentytwentyfive twentytwentyfour )" SDRR_WP_DIR="$T/w4" -- latest 8.3 --theme twentyten
grep -qF -- " -S " "$FAKE_LOG" && bad "unbundled theme: a server started" || ok
SDRR_WP_DIR="$T/w4" bash "$SETUP" stop > /dev/null 2>&1
# wp-cli fails: refused.
expect_refused "wp-cli fails" "couldn't activate theme" FAKE_WPCLI=fail SDRR_WP_DIR="$T/w5" -- latest 8.3
SDRR_WP_DIR="$T/w5" bash "$SETUP" stop > /dev/null 2>&1
expect_refused "permalinks fail" "couldn't set the permalink structure" FAKE_WPCLI=fail-rewrite SDRR_WP_DIR="$T/w10" -- latest 8.3
SDRR_WP_DIR="$T/w10" bash "$SETUP" stop > /dev/null 2>&1
# The server exits at once (port taken): its log is shown.
expect_refused "server exits" "the web server exited: Failed to listen on 127.0.0.1:8888 (reason: Address already in use)" FAKE_PHP_SERVER=die SDRR_WP_DIR="$T/w6" -- latest 8.3
SDRR_WP_DIR="$T/w6" bash "$SETUP" stop > /dev/null 2>&1
# Something else answers on the port while our server never says it started:
# not ready (the started line is required), refused after the timeout.
expect_refused "another listener on the port" "no answer from http://127.0.0.1:8888/wp-login.php within 1s" FAKE_PHP_SERVER=silent SDRR_WP_E2E_TIMEOUT=1 SDRR_WP_DIR="$T/w9" -- latest 8.3
SDRR_WP_DIR="$T/w9" bash "$SETUP" stop > /dev/null 2>&1
# The server never answers: refused after the timeout, and the server is stopped.
expect_refused "server never answers" "no answer from http://127.0.0.1:8888/wp-login.php within 1s" FAKE_CURL=fail SDRR_WP_E2E_TIMEOUT=1 SDRR_WP_DIR="$T/w7" -- latest 8.3
[ ! -e "$T/w7/server.pid" ] && ok || bad "never answers: server left running"
SDRR_WP_DIR="$T/w7" bash "$SETUP" stop > /dev/null 2>&1
( set -e; eval "$(SDRR_WP_DIR="$T/w8" bash "$SETUP" latest 8.3 --host 0.0.0.0 2>/dev/null)"; echo "carried on" ) > "$T/evalout" 2>&1
grep -q "carried on" "$T/evalout" && bad "eval of a refused setup carried on under set -e" || ok

# --- the offline WordPress.org mu-plugin, under the real PHP with WordPress stubs ---------
# Which URLs get the 503 (exactly core's warning endpoints on api.wordpress.org,
# nothing that only looks like them), an earlier filter wins, and it is the
# last pre_http_request filter. The built image runs it in real WordPress
# (images/test-flavors-runtime.sh).
if command -v php >/dev/null 2>&1; then
	cat > "$T/mu-test.php" <<'PHP'
<?php
define( 'ABSPATH', '/x/' );
$GLOBALS['filters'] = array();
function wp_parse_url( $url ) { return parse_url( $url ); }
function add_filter( $hook, $cb, $prio = 10, $args = 1 ) { $GLOBALS['filters'][] = array( $hook, $cb, $prio, $args ); }
require $argv[1];
$out = array();
$out[] = 'filters=' . json_encode( $GLOBALS['filters'] ) . ' max=' . ( PHP_INT_MAX === $GLOBALS['filters'][0][2] ? 'yes' : 'no' );
foreach ( array_slice( $argv, 2 ) as $url ) {
	$r = sdrr_offline_wporg_pre_http_request( false, array(), $url );
	$out[] = ( false === $r ? 'pass' : $r['response']['code'] . ':' . $r['body'] ) . ' ' . $url;
}
// An earlier answer (a plugin's mock, an error) is returned unchanged.
$mock = array( 'response' => array( 'code' => 200 ), 'body' => 'mock' );
$out[] = 'earlier=' . ( sdrr_offline_wporg_pre_http_request( $mock, array(), 'https://api.wordpress.org/core/version-check/1.7/' ) === $mock ? 'kept' : 'replaced' );
echo implode( "\n", $out ), "\n";
PHP
	blocked=(
		'https://api.wordpress.org/core/version-check/1.7/?version=7.1.5'
		'http://api.wordpress.org/core/version-check/1.7/?version=7.1.5'
		'https://api.wordpress.org/core/checksums/1.0/?version=7.1.5&locale=en_US'
		'https://api.wordpress.org/plugins/update-check/1.1/'
		'https://api.wordpress.org/themes/update-check/1.1/'
		'https://api.wordpress.org/plugins/info/1.2/?action=query_plugins'
		'https://api.wordpress.org/themes/info/1.2/?action=feature_list'
		'https://api.wordpress.org/translations/core/1.0/'
		'https://API.WordPress.org/plugins/update-check/1.1/'
	)
	passed=(
		'https://api.wordpress.org/core/browse-happy/1.1/'
		'https://api.wordpress.org/stats/php/1.0/'
		'https://api.wordpress.org/plugins/info-x/1.2/'
		'https://api.wordpress.org/core/version-checker/1.7/'
		'https://api.wordpress.org.example.com/core/version-check/1.7/'
		'https://api.wordpress.org@example.com/core/version-check/1.7/'
		'https://example.com/api.wordpress.org/core/version-check/1.7/'
		'https://downloads.wordpress.org/plugin/hello-dolly.zip'
		'ftp://api.wordpress.org/core/version-check/1.7/'
		'http://127.0.0.1:8888/core/version-check/1.7/'
		'not a url'
	)
	out="$(php "$T/mu-test.php" "$MU_PLUGIN" "${blocked[@]}" "${passed[@]}" 2>&1)"
	want='filters=[["pre_http_request","sdrr_offline_wporg_pre_http_request",9223372036854775807,3]] max=yes'
	for u in "${blocked[@]}"; do want+=$'\n'"503: $u"; done
	for u in "${passed[@]}"; do want+=$'\n'"pass $u"; done
	want+=$'\n''earlier=kept'
	[ "$out" = "$want" ] && ok || bad "mu-plugin: got:"$'\n'"$out"$'\n'"wanted:"$'\n'"$want"
	php -l "$MU_PLUGIN" >/dev/null 2>&1 && ok || bad "mu-plugin: not valid PHP"
	# Outside WordPress (no ABSPATH) it does nothing and prints nothing.
	[ -z "$(php "$MU_PLUGIN" 2>&1)" ] && ok || bad "mu-plugin ran outside WordPress"
else
	echo "php missing: mu-plugin checks not run"
fi

# --- the router, under the real php -S ---------------------------------------------------
if command -v php >/dev/null 2>&1; then
	D="$T/docroot"; mkdir -p "$D/sub" "$D/wp-admin"
	echo '<?php echo "front:", $_SERVER["REQUEST_URI"], ":", $_SERVER["SCRIPT_NAME"];' > "$D/index.php"
	echo 'static file' > "$D/a.txt"
	echo '<?php echo "script:", basename(__FILE__);' > "$D/sub/x.php"
	echo '<?php echo "admin";' > "$D/wp-admin/index.php"
	port=$((20000 + RANDOM % 20000))
	php -S "127.0.0.1:$port" -t "$D" "$ROUTER" > "$T/router.log" 2>&1 & echo $! > "$T/router.pid"
	for _ in $(seq 40); do "$REAL_CURL" -fs -o /dev/null "http://127.0.0.1:$port/a.txt" && break; sleep 0.1; done
	get() { "$REAL_CURL" -s "http://127.0.0.1:$port$1"; }
	[ "$(get /a.txt)" = "static file" ] && ok || bad "router: static file: $(get /a.txt)"
	[ "$(get /sub/x.php)" = "script:x.php" ] && ok || bad "router: php file: $(get /sub/x.php)"
	[ "$(get /wp-admin/)" = "admin" ] && ok || bad "router: directory index: $(get /wp-admin/)"
	[ "$(get '/sample-page/?p=1')" = "front:/sample-page/?p=1:/index.php" ] && ok || bad "router: pretty permalink: $(get /sample-page/)"
	[ "$(get /wp-json/wp/v2/posts)" = "front:/wp-json/wp/v2/posts:/index.php" ] && ok || bad "router: REST route: $(get /wp-json/wp/v2/posts)"
	[ "$(get /)" = "front:/:/index.php" ] && ok || bad "router: /: $(get /)"
	code="$("$REAL_CURL" -s -o /dev/null -w '%{http_code}' --path-as-is "http://127.0.0.1:$port/sub/../../$(basename "$T")/seed.tar")"
	[ "$code" = 400 ] && ok || bad "router: a .. path got $code, not 400"
	kill "$(cat "$T/router.pid")" 2>/dev/null; rm -f "$T/router.pid"
else
	echo "php missing: router checks not run"
fi

echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
