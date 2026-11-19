#!/usr/bin/env bash
# Offline tests for the pick-runner action (pick.sh + check-secrets.sh).
#
# pick.sh runs for real against a fake broker + fake OIDC endpoint over
# HTTPS on 127.0.0.1 (test/fake-broker.ts, a throwaway self-signed cert made
# here with openssl; curl trusts it through CURL_CA_BUNDLE). Nothing leaves
# this machine. Every refusal is proven to refuse; every broker failure is
# proven to pick the hosted fallback and never the rack.
# Needs: bash, curl, jq, openssl, node 22.18+.
# Run: bash actions/pick-runner/test-pick-runner.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
T="$(cd "$(mktemp -d)" && pwd -P)"
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }

for tool in curl jq openssl node; do
	command -v "$tool" >/dev/null || { echo "test-pick-runner: $tool is required"; exit 1; }
done

# ---------------------------------------------------------------- the secrets guard

secrets() { # <json> -> exit code of check-secrets.sh, output in $T/sec.out
	SDRR_SECRETS_JSON="$1" bash "$HERE/check-secrets.sh" >"$T/sec.out" 2>&1
}
secrets '{"github_token":"***"}' && ok || bad "secrets: only github_token must pass"
secrets '{ "github_token" : "x" }' && ok || bad "secrets: whitespace around only github_token must pass"
for case in \
	'{"github_token":"***","PAT":"***"}' \
	'{"github_token":"***","APP_PRIVATE_KEY":"***","CODECOV_TOKEN":"***"}' \
	'{"PAT":"***"}' \
	'{}' \
	'{"GITHUB_TOKEN":"***"}' \
	'{"github_token":"***","github_token ":"***"}' \
	'' \
	'null' \
	'[]' \
	'"github_token"' \
	'{"github_token":"***"' \
	'not json' \
	'{"github_token":"***"} {"PAT":"***"}'; do
	if secrets "$case"; then bad "secrets: must refuse: $case"; else ok; fi
done
secrets '{"github_token":"***","PAT":"value-must-not-show"}'
grep -q 'PAT' "$T/sec.out" && ok || bad "secrets: the refusal names the extra key"
grep -q 'value-must-not-show' "$T/sec.out" && bad "secrets: a secret VALUE was printed" || ok
grep -q '^::error' "$T/sec.out" && ok || bad "secrets: the refusal is a GitHub ::error annotation"
# A key name with workflow-command characters is sanitised, never echoed raw.
secrets '{"github_token":"***","x\n::set-output name=runner::evil":"***"}'
grep -q '^::set-output' "$T/sec.out" && bad "secrets: a key name injected a workflow command" || ok
# No jq on PATH: fail closed (a PATH with only bash's own builtins + coreutils dir).
mkdir -p "$T/nojq"; ln -s "$(command -v bash)" "$T/nojq/bash"; ln -s "$(command -v printf 2>/dev/null || echo /usr/bin/printf)" "$T/nojq/printf" 2>/dev/null
if PATH="$T/nojq" SDRR_SECRETS_JSON='{"github_token":"***"}' "$T/nojq/bash" "$HERE/check-secrets.sh" >/dev/null 2>&1; then
	bad "secrets: without jq the guard must fail closed"
else ok; fi

# ---------------------------------------------------------------- a fake broker over HTTPS

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=127.0.0.1' \
	-addext 'subjectAltName=IP:127.0.0.1' -keyout "$T/key.pem" -out "$T/cert.pem" >/dev/null 2>&1 \
	|| { echo "test-pick-runner: openssl could not make a test cert"; exit 1; }
LOG="$T/requests.log"
node "$HERE/test/fake-broker.ts" "$T/cert.pem" "$T/key.pem" "$T/port" "$LOG" &
FAKE_PID=$!
trap 'kill "$FAKE_PID" 2>/dev/null; rm -rf "$T"' EXIT
for _ in $(seq 1 100); do [ -s "$T/port" ] && break; sleep 0.05; done
[ -s "$T/port" ] || { echo "test-pick-runner: the fake broker did not start"; exit 1; }
PORT="$(cat "$T/port")"
BROKER="https://127.0.0.1:$PORT"
LABELS='["self-hosted","sd-rack","linux","x64","img-node"]'
LABELS_C='["self-hosted","sd-rack","linux","x64","img-node"]'

# pick <mode> [VAR=value ...]: run pick.sh against the fake in <mode>.
# Sets $rc, $runner, $source; output in $T/pick.out.
pick() {
	local mode="$1"; shift
	printf '%s\n' "$mode" >"$LOG.mode"
	: >"$LOG"; : >"$T/out"
	env -i PATH="$PATH" HOME="$T" CURL_CA_BUNDLE="$T/cert.pem" GITHUB_OUTPUT="$T/out" \
		PICK_LABELS="$LABELS" PICK_FALLBACK='"ubuntu-latest"' PICK_BROKER_URL="$BROKER" PICK_TIMEOUT=2 \
		ACTIONS_ID_TOKEN_REQUEST_URL="$BROKER/oidc?api-version=2.0" ACTIONS_ID_TOKEN_REQUEST_TOKEN=request-token-1 \
		"$@" bash "$HERE/pick.sh" >"$T/pick.out" 2>&1
	rc=$?
	runner="$(sed -n 's/^runner=//p' "$T/out")"
	source="$(sed -n 's/^source=//p' "$T/out")"
}
expect_rack() { # <why>
	[ "$rc" = 0 ] && [ "$runner" = "$LABELS_C" ] && [ "$source" = rack ] && ok \
		|| bad "$1: want rack, got rc=$rc runner=$runner source=$source: $(tr '\n' ' ' <"$T/pick.out")"
}
expect_hosted() { # <why>
	[ "$rc" = 0 ] && [ "$runner" = '"ubuntu-latest"' ] && [ "$source" = hosted ] && ok \
		|| bad "$1: want hosted, got rc=$rc runner=$runner source=$source: $(tr '\n' ' ' <"$T/pick.out")"
	grep -q '^::warning' "$T/pick.out" || [ "$1" = "none idle" ] || bad "$1: the fallback should be a ::warning"
}
expect_refused() { # <why>
	[ "$rc" != 0 ] && [ -z "$runner" ] && grep -q '^::error' "$T/pick.out" && ok \
		|| bad "$1: want refused (no output), got rc=$rc runner=$runner: $(tr '\n' ' ' <"$T/pick.out")"
}

# An idle runner: the rack labels. And what was sent.
pick idle; expect_rack "idle"
grep -q '"path":"/oidc".*"audience":"sdrr-broker"' "$LOG" && ok || bad "the OIDC token must be asked for audience sdrr-broker: $(cat "$LOG")"
grep -q '"path":"/capacity".*"labels":"self-hosted,sd-rack,linux,x64,img-node"' "$LOG" && ok || bad "capacity labels query: $(cat "$LOG")"
grep -q '"path":"/capacity".*"authorization":"Bearer eyJ' "$LOG" && ok || bad "capacity must carry the OIDC token as a bearer"
grep -q '::add-mask::eyJ' "$T/pick.out" && ok || bad "the OIDC token must be masked"
[ "$(grep -c '"path":"/capacity"' "$LOG")" = 1 ] && ok || bad "exactly one capacity call"
# A trailing slash on the broker URL is fine.
pick idle PICK_BROKER_URL="$BROKER/"; expect_rack "broker url with a trailing slash"

# Broker failures: always the hosted fallback, never the rack.
pick none; expect_hosted "none idle"
grep -q '^::warning' "$T/pick.out" && bad "none idle is normal: no warning" || ok
pick 401; expect_hosted "broker 4xx"
grep -q 'HTTP 401' "$T/pick.out" && ok || bad "the warning names the status"
pick 503; expect_hosted "broker 5xx"
pick redirect; expect_hosted "broker redirect (not followed)"
[ "$(grep -c 'capacity-elsewhere' "$LOG")" = 0 ] && ok || bad "a redirect must not be followed"
start=$(date +%s); pick timeout; expect_hosted "broker timeout"
[ $(( $(date +%s) - start )) -le 4 ] && ok || bad "the timeout must cut the call off (PICK_TIMEOUT=2)"
pick malformed; expect_hosted "malformed JSON"
pick wrong-labels; expect_hosted "an answer for other labels"
pick float; expect_hosted "a non-integer idle"
pick negative; expect_hosted "a negative idle"
pick string-idle; expect_hosted "idle as a string"
pick big; expect_hosted "an answer over 64 KiB"
pick token-500; expect_hosted "the OIDC endpoint fails"
pick token-bad; expect_hosted "the OIDC answer isn't a JWT"
grep -q '"path":"/capacity"' "$LOG" && bad "a bad OIDC answer must not reach the broker" || ok
pick idle ACTIONS_ID_TOKEN_REQUEST_URL= ; expect_hosted "no id-token permission"
pick idle ACTIONS_ID_TOKEN_REQUEST_TOKEN=wrong; expect_hosted "the OIDC request token is refused"
# Nothing listening: a network error is the fallback.
pick idle PICK_BROKER_URL="https://127.0.0.1:1"; expect_hosted "broker unreachable"
# A plain-http broker is refused up front (the token never goes over http).
pick idle PICK_BROKER_URL="http://127.0.0.1:$PORT"; expect_refused "http broker url"
grep -q '"path":"/oidc"' "$LOG" && bad "an http broker url must be refused before any token is asked" || ok
# An http OIDC request URL (not GitHub's): curl refuses it (--proto =https), so the fallback.
pick idle ACTIONS_ID_TOKEN_REQUEST_URL="http://127.0.0.1:$PORT/oidc?x=1"; expect_hosted "http OIDC request url"

# Caller errors: refused, no output at all (fix the workflow).
for l in \
	'self-hosted,sd-rack' \
	'["self-hosted","sd-rack","x64,img-node"]' \
	'["self-hosted","sd-rack","img-node&labels=x"]' \
	'["self-hosted","sd-rack","IMG-NODE"]' \
	'["self-hosted","sd-rack","img node"]' \
	'["self-hosted","sd-rack","-x"]' \
	'["self-hosted","sd-rack","img-node","img-node"]' \
	'["self-hosted","sd-rack",""]' \
	'["self-hosted","sd-rack",1]' \
	'["sd-rack","linux"]' \
	'["self-hosted","linux"]' \
	'[]' \
	'"self-hosted"' \
	''; do
	pick idle PICK_LABELS="$l"; expect_refused "labels: $l"
done
[ -s "$LOG" ] && bad "a refused label set must not reach the broker" || ok
for f in '"self-hosted"' '["ubuntu-latest","self-hosted"]' '["SD-RACK"]' 'ubuntu-latest' '[]' '""' '["ubuntu latest"]' '{"group":"x"}' ''; do
	pick idle PICK_FALLBACK="$f"; expect_refused "fallback: $f"
done
pick none PICK_FALLBACK='["ubuntu-24.04"]'
[ "$rc" = 0 ] && [ "$runner" = '["ubuntu-24.04"]' ] && ok || bad "an array fallback is passed through: $runner"
for u in "" "ftp://x.example" "https://user@x.example" "https://x.example/?q=1" "https://x.example/#f" "https://x.example/a b" 'https://x.example/$(id)'; do
	pick idle PICK_BROKER_URL="$u"; expect_refused "broker url: $u"
done
for t in 0 61 abc -1; do pick idle PICK_TIMEOUT="$t"; expect_refused "timeout $t"; done

printf 'test-pick-runner: %d passed, %d failed\n' "$pass" "$fail"
[ "$fail" = 0 ]
