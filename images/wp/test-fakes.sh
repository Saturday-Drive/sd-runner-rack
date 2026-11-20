#!/usr/bin/env bash
# Fakes for images/test-wp-db.sh and images/test-wp-test-setup.sh: a pretend
# MariaDB (server, client, installer) and zstd, so wp-db's own logic is tested
# with no database and no root. Source it, then call `make_fakes <dir>`; it
# writes the fakes into <dir> and exports the SDRR_* hooks wp-db reads.
# Every call is logged to $FAKE_LOG.
#
# Behaviour switches (environment, read by the fakes at call time):
#   FAKE_MARIADBD=die    the server exits at once (a bad datadir, say)
#   FAKE_NOT_READY=1     the client never gets an answer (a hung server)
#   FAKE_ID_U=<n>        what `id -u` says (when <dir> is first on PATH)

make_fakes() {
	local d="$1"
	mkdir -p "$d"
	export FAKE_LOG="$d/calls.log"; : > "$FAKE_LOG"
	cat > "$d/mariadbd" <<'SH'
#!/usr/bin/env bash
echo "mariadbd $*" >> "$FAKE_LOG"
[ "${1:-}" = "--defaults-file=${SDRR_WP_DB_CNF}" ] || { echo "defaults-file must come first" >> "$FAKE_LOG"; exit 3; }
for a in "$@"; do
	case "$a" in
		--pid-file=*) pid="${a#--pid-file=}" ;;
		--socket=*) sock="${a#--socket=}" ;;
		--log-error=*) err="${a#--log-error=}" ;;
	esac
done
if [ "${FAKE_MARIADBD:-}" = die ]; then echo "[ERROR] fake: can't start" > "$err"; exit 1; fi
echo $$ > "$pid"; : > "$sock"; echo "[Note] fake: ready" > "$err"
exec sleep 300
SH
	cat > "$d/mariadb" <<'SH'
#!/usr/bin/env bash
q="" sock=""
for a in "$@"; do case "$a" in --socket=*) sock="${a#--socket=}" ;; esac; done
prev=""; for a in "$@"; do [ "$prev" = -e ] && q="$a"; prev="$a"; done
echo "mariadb $q" >> "$FAKE_LOG"
[ -e "$sock" ] && [ -z "${FAKE_NOT_READY:-}" ] || exit 1
case "$q" in
	"SELECT 1") echo 1 ;;
	*SHUTDOWN*) kill "$(cat "$(dirname "$sock")/mysqld.pid")"; rm -f "$sock" ;;
esac
SH
	cat > "$d/mariadb-install-db" <<'SH'
#!/usr/bin/env bash
echo "mariadb-install-db $*" >> "$FAKE_LOG"
for a in "$@"; do case "$a" in --datadir=*) mkdir -p "${a#--datadir=}/mysql" ;; esac; done
SH
	# The tests' archives are plain tars named .tar.zst: "decompressing" is cat.
	cat > "$d/zstd" <<'SH'
#!/usr/bin/env bash
echo "zstd $*" >> "$FAKE_LOG"
exec cat "${@: -1}"
SH
	cat > "$d/id" <<'SH'
#!/usr/bin/env bash
if [ "${1:-}" = -u ] && [ -n "${FAKE_ID_U:-}" ]; then echo "$FAKE_ID_U"; else exec /usr/bin/id "$@"; fi
SH
	chmod +x "$d"/*
	printf '[mysqld]\nskip-networking\n' > "$d/mariadb.cnf"
	export SDRR_MARIADBD="$d/mariadbd" SDRR_MARIADB="$d/mariadb" SDRR_MARIADB_INSTALL_DB="$d/mariadb-install-db" SDRR_WP_DB_CNF="$d/mariadb.cnf"
	export PATH="$d:$PATH"
}
