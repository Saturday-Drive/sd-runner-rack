import { test } from "node:test";
import assert from "node:assert/strict";
import { BLOCKED_IPV4 } from "@sdrr/shared";
import {
  CHAIN_LINES, FOREIGN_FORWARD_DROP, chainLines, cidrRange, generateBridge, generateInet, generateRuleset, inCidr, isBlockedAddress, nftBlocks,
  nftSetElements, serviceElements, specProblems, verifyBridge, verifyInet, verifyLoaded,
} from "../src/ruleset.ts";
import { canUseBridgeFamily, canUseNetns, loadAndList, spec } from "./fixtures.ts";
import { FIXTURE_BRIDGE, FIXTURE_INET } from "./listing-fixtures.ts";

const NETNS = canUseNetns();
const BRIDGE = canUseBridgeFamily();
const skip = NETNS ? false : "unprivileged user+net namespaces unavailable here";
const skipBridge = BRIDGE ? false : "this kernel has no nftables bridge family (CONFIG_NF_TABLES_BRIDGE)";

test("ipv4 helpers", () => {
  assert.deepEqual(cidrRange("10.213.0.7/24"), [ (10 << 24) + (213 << 16), (10 << 24) + (213 << 16) + 255 ].map((n) => n >>> 0));
  assert.equal(cidrRange("10.0.0.0/33"), null);
  assert.equal(cidrRange("nope/8"), null);
  assert.ok(inCidr("10.214.0.53", "10.214.0.0/24"));
  assert.ok(!inCidr("10.215.0.1", "10.214.0.0/24"));
  assert.ok(isBlockedAddress("192.168.1.1") && isBlockedAddress("10.213.0.0/24") && isBlockedAddress("255.255.255.255"));
  assert.ok(!isBlockedAddress("9.9.9.9") && !isBlockedAddress("203.0.113.99"));
});

test("svc_allow is the DNS cache plus active mirrors; flagged mirrors only when enabled", () => {
  const off = serviceElements(spec());
  assert.ok(off.includes("10.214.0.10 . tcp . 4873") && off.includes("10.214.0.53 . udp . 53") && off.includes("10.214.0.53 . tcp . 53"));
  assert.ok(!off.some((e) => e.includes("8088")), "cache mirror is behind a flag");
  const on = serviceElements(spec({ mirrors: spec().mirrors.map((m) => (m.flag ? { ...m, enabled: true } : m)) }));
  assert.ok(on.includes("10.214.0.20 . tcp . 8088"));
});

test("specProblems: a good spec passes; every bad field is refused (negative cases)", () => {
  assert.deepEqual(specProblems(spec()), []);
  const bad: Array<[Partial<ReturnType<typeof spec>>, RegExp]> = [
    [{ jobSubnet: "203.0.113.0/24" }, /jobSubnet .* must be inside the lan-deny/],
    [{ svcSubnet: "10.213.0.0/24" }, /overlap/],
    [{ dnsCacheIp: "10.213.0.53" }, /dnsCacheIp/],
    [{ resolvers: ["192.168.1.1"] }, /resolver 192\.168\.1\.1 must be a public/],
    [{ resolvers: [] }, /no upstream resolvers/],
    [{ wan4: ["10.0.0.1"] }, /wan4/],
    [{ mirrors: [{ name: "x", ip: "10.213.0.9", ports: [1], upstreams: ["a.example.org"] }] }, /must be an address in svcSubnet/],
    [{ mirrors: [{ name: "x", ip: "10.214.0.9", ports: [70000], upstreams: ["a.example.org"] }] }, /bad port/],
    [{ mirrors: [{ name: "x", ip: "10.214.0.9", ports: [1], upstreams: [] }] }, /no upstreams/],
    [{ mirrors: [{ name: "x", ip: "10.214.0.9", ports: [1], upstreams: ["192.168.1.5"] }] }, /must be a public host name or public IP/],
    [{ mirrors: [{ name: "Bad Name", ip: "10.214.0.9", ports: [1], upstreams: ["a.example.org"] }] }, /plain lowercase name/],
    // The forward-drop flag must be decided, never left to truthiness.
    [{ dropForeignForward: undefined as unknown as boolean }, /dropForeignForward must be true or false/],
    [{ dropForeignForward: "yes" as unknown as boolean }, /dropForeignForward must be true or false/],
  ];
  for (const [over, want] of bad) {
    const p = specProblems(spec(over));
    assert.ok(p.some((x) => want.test(x)), `${JSON.stringify(over)} -> ${JSON.stringify(p)}`);
    assert.throws(() => generateRuleset(spec(over)), /refusing to generate/);
  }
});

test("generated ruleset: every rule is a drop or the nat masquerade, never an accept/jump", () => {
  const r = generateRuleset(spec());
  const stmts = r.split("\n").map((l) => l.trim()).filter((l) => /^(iif|oif|meta|ct)/.test(l));
  assert.ok(stmts.length >= 18);
  for (const s of stmts) assert.match(s, /counter (drop|masquerade)$/, s);
  assert.doesNotMatch(r, /\b(jump|goto|return|queue)\b/);
  assert.equal((r.match(/\baccept\b/g) ?? []).length, 4, "only the 4 chain policies say accept");
  for (const b of BLOCKED_IPV4) assert.ok(r.includes(b), b);
});

test("the inet table loads in a real kernel and the verifier accepts exactly it", { skip }, () => {
  const listed = loadAndList(generateInet(spec()), ["inet"]);
  assert.deepEqual(verifyInet(listed.inet, spec()), []);
  // And refuses it against a different spec (the table must be the one we'd generate).
  assert.ok(verifyInet(listed.inet, spec({ wan4: [] })).some((p) => /set wan4 differs; extra: 203\.0\.113\.99/.test(p)));
  // The captured fixture below is what this kernel really prints.
  assert.equal(listed.inet.trim(), FIXTURE_INET.trim());
});

test("the full ruleset (inet + bridge) loads and verifies on a kernel with the bridge family", { skip: skipBridge }, () => {
  const listed = loadAndList(generateRuleset(spec()));
  assert.deepEqual(verifyLoaded(listed, spec()), []);
});

test("without the bridge family the whole load fails: neither table appears (fail closed)", { skip: NETNS && !BRIDGE ? false : "needs a kernel WITHOUT the bridge family" }, () => {
  assert.throws(() => loadAndList(generateRuleset(spec()), ["inet"]), /Operation not supported/);
});

test("generateRuleset is the inet part plus the bridge part", () => {
  const full = generateRuleset(spec());
  assert.ok(full.includes(generateInet(spec())) && full.includes(generateBridge()));
  assert.ok(full.indexOf("table inet sdrr {") < full.indexOf("table bridge sdrr {"));
});

/** A real listing when this kernel can produce it, else the captured fixture. */
function realOrFixtureListing(): { inet: string; bridge: string } {
  return {
    inet: NETNS ? loadAndList(generateInet(spec()), ["inet"]).inet : FIXTURE_INET,
    bridge: BRIDGE ? loadAndList(generateBridge(), ["bridge"]).bridge : FIXTURE_BRIDGE,
  };
}

test("verifier refuses weakened tables, not only missing ones (negative cases)", () => {
  const good = realOrFixtureListing();
  assert.deepEqual(verifyLoaded(good, spec()), []);
  const cases: Array<[string, (s: string) => string, RegExp]> = [
    ["extra resolver", (s) => s.replace("1.1.1.2, 9.9.9.9", "1.1.1.2, 8.8.8.8, 9.9.9.9"), /set resolvers4 differs; extra: 8\.8\.8\.8/],
    ["extra svc_allow hole", (s) => s.replace("10.214.0.10 . tcp . 4873", "10.214.0.10 . tcp . 22, 10.214.0.10 . tcp . 4873"), /set svc_allow differs; extra: 10\.214\.0\.10 \. tcp \. 22/],
    ["missing blocked range", (s) => s.replace(/192\.168\.0\.0\/16,\s*/, ""), /set blocked4 differs; missing: 192\.168\.0\.0\/16/],
    ["hairpin entry removed", (s) => s.replace(/elements = \{ 203\.0\.113\.99 \}\n/, ""), /set wan4 differs; missing: 203\.0\.113\.99/],
    ["accept before the drops", (s) => s.replace(/(policy accept;\n)/, '$1\t\tiifname "sdrr0" accept\n'), /'accept' statement, which can skip the drops/],
    ["jump", (s) => s.replace(/(policy accept;\n)/, '$1\t\tjump other\n'), /'jump' statement/],
    ["narrowed drop", (s) => s.replace('iifname "sdrr0" ip daddr @blocked4 ip daddr . meta l4proto . th dport != @svc_allow counter', 'iifname "sdrr0" ip daddr @blocked4 tcp dport 9 counter'), /lacks: iifname "sdrr0" ip daddr @blocked4/],
    ["drop turned into accept", (s) => s.replace(/(iifname "sdrr0" counter packets \d+ bytes \d+) drop/, "$1 accept"), /lacks: iifname "sdrr0" counter drop/],
    ["masquerade removed", (s) => s.replace(/\t\tiifname "sdrr-svc" oifname != \{ "sdrr0", "sdrr-svc" \} counter packets \d+ bytes \d+ masquerade\n/, ""), /chain postrouting lacks/],
    ["old marker", (s) => s.replace('comment "sdrr v1"', 'comment "sdrr v0"'), /isn't "sdrr v1"/],
    // S5: the host must not route for anyone else.
    ["non-rack forward drop removed", (s) => s.replace(/\t\tiifname != \{ "sdrr0", "sdrr-svc" \} oifname != \{ "sdrr0", "sdrr-svc" \} counter packets \d+ bytes \d+ drop\n/, ""), /chain forward lacks: iifname != \{ "sdrr0", "sdrr-svc" \} oifname != \{ "sdrr0", "sdrr-svc" \} counter drop/],
    // G5: anything beyond the generated sets and chains is refused.
    ["extra dnat chain", (s) => s.replace(/(\tchain postrouting \{)/, '\tchain prerouting {\n\t\ttype nat hook prerouting priority dstnat; policy accept;\n\t\tiifname "sdrr0" tcp dport 443 dnat ip to 192.168.77.1:443\n\t}\n\n$1'), /unexpected chain prerouting/],
    ["extra set", (s) => s.replace(/(\tset wan4 \{)/, "\tset extra {\n\t\ttype ipv4_addr\n\t}\n\n$1"), /unexpected set extra/],
    ["extra map", (s) => s.replace(/(\tset wan4 \{)/, "\tmap m {\n\t\ttype ipv4_addr : verdict\n\t}\n\n$1"), /unexpected map m/],
    ["dormant table", (s) => s.replace('comment "sdrr v1"', 'comment "sdrr v1"\n\tflags dormant'), /unexpected table-level statement: flags dormant/],
    ["second table", (s) => `${s}table inet sdrr {\n\tcomment "sdrr v1"\n}\n`, /holds 2 tables/],
  ];
  for (const [what, edit, want] of cases) {
    const edited = edit(good.inet);
    assert.notEqual(edited, good.inet, `edit '${what}' didn't apply`);
    const p = verifyInet(edited, spec());
    assert.ok(p.some((x) => want.test(x)), `${what}: ${JSON.stringify(p)}`);
  }
  // Order matters too: same statements, swapped.
  const lines = good.inet.split("\n");
  const i = lines.findIndex((l) => l.includes('iifname "sdrr0" oifname "sdrr0"'));
  [lines[i], lines[i + 1]] = [lines[i + 1]!, lines[i]!];
  assert.ok(verifyInet(lines.join("\n"), spec()).some((p) => /wrong order/.test(p)));
  // Missing tables.
  assert.ok(verifyInet("", spec()).some((p) => /missing/.test(p)));
  assert.ok(verifyBridge("").some((p) => /missing/.test(p)));
});

// Task: the foreign-forward drop only when enroll turned ip_forward on.
const FWD_DROP_LISTED = /\t\tiifname != \{ "sdrr0", "sdrr-svc" \} oifname != \{ "sdrr0", "sdrr-svc" \} counter packets \d+ bytes \d+ drop\n/;

test("generator: the foreign-forward drop is the forward chain's first rule iff dropForeignForward", () => {
  const on = generateInet(spec({ dropForeignForward: true }));
  const off = generateInet(spec({ dropForeignForward: false }));
  assert.ok(on.includes(`\t\t${FOREIGN_FORWARD_DROP}\n`));
  assert.ok(!off.includes(FOREIGN_FORWARD_DROP), "left out when the owner already forwarded");
  // First rule after the hook line, so nothing before it can let foreign traffic through.
  assert.deepEqual(chainLines(spec({ dropForeignForward: true }), "forward").slice(0, 2), [CHAIN_LINES.forward[0], FOREIGN_FORWARD_DROP]);
  // Nothing else differs between the two.
  assert.equal(on.replace(`\t\t${FOREIGN_FORWARD_DROP}\n`, ""), off);
  // Only the forward chain ever gets it.
  for (const c of ["input", "postrouting"] as const) assert.deepEqual(chainLines(spec({ dropForeignForward: true }), c), CHAIN_LINES[c]);
});

test("verifier: requires exactly what dropForeignForward says, both ways (negative cases)", () => {
  const withDrop = realOrFixtureListing().inet; // generated from spec() = dropForeignForward: true
  assert.match(withDrop, FWD_DROP_LISTED);
  const withoutDrop = withDrop.replace(FWD_DROP_LISTED, "");
  // The right pairs verify.
  assert.deepEqual(verifyInet(withDrop, spec({ dropForeignForward: true })), []);
  assert.deepEqual(verifyInet(withoutDrop, spec({ dropForeignForward: false })), []);
  // Should have it, doesn't: the host would route for the LAN.
  assert.ok(verifyInet(withoutDrop, spec({ dropForeignForward: true })).some((p) => /chain forward lacks: iifname != \{ "sdrr0", "sdrr-svc" \} oifname != \{ "sdrr0", "sdrr-svc" \} counter drop/.test(p)));
  // Shouldn't have it, does: the owner's own forwarding is broken (and the table isn't the generated one).
  assert.ok(verifyInet(withDrop, spec({ dropForeignForward: false })).some((p) => /chain forward has an unexpected statement: iifname != \{ "sdrr0", "sdrr-svc" \}/.test(p)));
});

test("the inet table without the foreign-forward drop loads in a real kernel and verifies", { skip }, () => {
  const s = spec({ dropForeignForward: false });
  const listed = loadAndList(generateInet(s), ["inet"]);
  assert.deepEqual(verifyInet(listed.inet, s), []);
  assert.ok(verifyInet(listed.inet, spec()).some((p) => /chain forward lacks/.test(p)));
});

test("bridge verifier refuses an accept or a removed layer-2 drop", () => {
  const good = realOrFixtureListing().bridge;
  assert.deepEqual(verifyBridge(good), []);
  assert.ok(verifyBridge(good.replace(/\t\tmeta ibrname "sdrr0" counter packets \d+ bytes \d+ drop\n/, "")).some((p) => /lacks: meta ibrname "sdrr0"/.test(p)));
  assert.ok(verifyBridge(good.replace(/(policy accept;\n)/, '$1\t\tmeta ibrname "sdrr0" accept\n')).some((p) => /'accept'/.test(p)));
  // G5: an extra chain in the bridge table is refused too.
  const extra = good.replace(/(\tchain forward \{)/, "\tchain prerouting {\n\t\ttype filter hook prerouting priority dstnat; policy accept;\n\t}\n$1");
  assert.ok(verifyBridge(extra).some((p) => /unexpected chain prerouting/.test(p)), JSON.stringify(verifyBridge(extra)));
});

test("nftBlocks / nftSetElements parse multi-line listings", () => {
  const b = nftBlocks(FIXTURE_INET);
  assert.ok(b["set svc_allow"] && b["chain forward"] && b["chain postrouting"]);
  assert.ok(nftSetElements(b["set blocked4"]!).includes("240.0.0.0/4"));
  assert.ok(nftSetElements(b["set svc_allow"]!).includes("10.214.0.53 . udp . 53"));
  assert.equal(CHAIN_LINES.input.length, 3);
});

