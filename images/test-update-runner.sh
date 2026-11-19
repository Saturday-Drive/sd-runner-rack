#!/usr/bin/env bash
# Offline tests for images/update-runner.sh. Run: bash images/test-update-runner.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
S="$HERE/update-runner.sh"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }
eq()  { if [ "$2" = "$3" ]; then ok; else bad "$1: got '$2', want '$3'"; fi; }

# now = 2026-11-19T00:00:00Z
NOW=1795046400
cat > "$T/releases.json" <<'JSON'
[
  {"tag_name": "v2.339.0", "published_at": "2026-11-15T10:00:00Z", "prerelease": false, "draft": false},
  {"tag_name": "v2.338.9", "published_at": "2026-11-01T10:00:00Z", "prerelease": true,  "draft": false},
  {"tag_name": "v2.338.2", "published_at": "2026-10-26T14:45:12Z", "prerelease": false, "draft": false},
  {"tag_name": "v2.338.10","published_at": "2026-11-02T10:00:00Z", "prerelease": false, "draft": true},
  {"tag_name": "v2.338.0", "published_at": "2026-10-06T13:55:11Z", "prerelease": false, "draft": false},
  {"tag_name": "weird",    "published_at": "2026-01-01T00:00:00Z", "prerelease": false, "draft": false}
]
JSON
eq "pick: skips too-new, prerelease, draft and odd tags" "$(bash "$S" pick "$T/releases.json" "$NOW")" "2.338.2"
eq "pick: cooldown 0 takes the newest" "$(bash "$S" pick "$T/releases.json" "$NOW" 0)" "2.339.0"
eq "pick: numeric, not string, ordering" "$(printf '[{"tag_name":"v2.9.0","published_at":"2026-01-01T00:00:00Z","prerelease":false,"draft":false},{"tag_name":"v2.10.0","published_at":"2026-01-02T00:00:00Z","prerelease":false,"draft":false}]' > "$T/r2.json"; bash "$S" pick "$T/r2.json" "$NOW")" "2.10.0"
eq "pick: nothing eligible prints nothing" "$(echo '[]' > "$T/r3.json"; bash "$S" pick "$T/r3.json" "$NOW")" ""
if bash "$S" pick "$T/releases.json" yesterday 2>/dev/null; then bad "pick: non-numeric now accepted"; else ok; fi

cp "$HERE/flavors.Dockerfile" "$T/flavors.Dockerfile"
cp "$HERE/flavors.json" "$T/flavors.json"
eq "current" "$(bash "$S" current "$T/flavors.json")" "$(jq -r .runnerVersion "$HERE/flavors.json")"
D="sha256:$(printf 'ab%.0s' {1..32})"
bash "$S" apply 2.339.0 "$D" "$T/flavors.Dockerfile" "$T/flavors.json" >/dev/null || bad "apply failed"
grep -qxF "ARG RUNNER_IMAGE=ghcr.io/actions/actions-runner:2.339.0@$D" "$T/flavors.Dockerfile" && ok || bad "apply: pin not rewritten"
eq "apply: runnerVersion" "$(jq -r .runnerVersion "$T/flavors.json")" "2.339.0"
eq "apply: exactly one RUNNER_IMAGE line" "$(grep -c '^ARG RUNNER_IMAGE=' "$T/flavors.Dockerfile")" "1"
# Nothing else in the Dockerfile changed except the pin and its comment.
eq "apply: only two lines differ" "$(diff "$HERE/flavors.Dockerfile" "$T/flavors.Dockerfile" | grep -c '^>')" "2"
# Refusals leave the files untouched.
cp "$T/flavors.Dockerfile" "$T/before"
for args in "2.339 $D" "2.339.0 sha256:short" "2.339.0 md5:abc" "v2.339.0 $D"; do
	# shellcheck disable=SC2086
	if bash "$S" apply $args "$T/flavors.Dockerfile" "$T/flavors.json" 2>/dev/null; then bad "apply accepted bad input: $args"; else ok; fi
done
cmp -s "$T/before" "$T/flavors.Dockerfile" && ok || bad "a refused apply changed the Dockerfile"
printf 'FROM scratch\n' > "$T/nopin.Dockerfile"
if bash "$S" apply 2.339.0 "$D" "$T/nopin.Dockerfile" "$T/flavors.json" 2>/dev/null; then bad "apply without a pin line succeeded"; else ok; fi

echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
