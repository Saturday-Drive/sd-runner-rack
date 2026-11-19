/**
 * The rules, tested with real packets (no root on the machine): a throwaway
 * user + network namespace plays the rack host and routes between a job, a
 * mirror, a "home LAN" host and an "internet" host (test/netns/topology.sh).
 *
 * Each probe runs twice: once with NO rules (the control: it must get
 * through, proving the path exists, so a "blocked" later means the rules
 * did it) and once with the generated inet table.
 *
 * Not covered here: job <-> job on the same bridge, which the `bridge sdrr`
 * table drops at layer 2. That needs the kernel's nftables bridge family,
 * which WSL2's kernel lacks; it's in the M4 manual checklist for s5.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateInet } from "../src/ruleset.ts";
import { canUseNetns, spec } from "./fixtures.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const tools = ["nsenter", "ip", "sysctl"].every((t) => spawnSync("which", [t]).status === 0);
const skip = canUseNetns() && tools ? false : "needs unprivileged user+net namespaces, nsenter, ip and sysctl";

function run(rules: string | null): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "sdrr-pkt-"));
  try {
    const file = join(dir, "rules.nft");
    if (rules) writeFileSync(file, rules);
    const r = spawnSync("unshare", ["-rn", "bash", join(HERE, "netns", "topology.sh"), rules ? file : "none",
      join(HERE, "netns", "probe.ts"), process.execPath], { encoding: "utf8", timeout: 120_000 });
    assert.equal(r.status, 0, `topology.sh failed: ${r.stderr}`);
    return Object.fromEntries(r.stdout.trim().split("\n").map((l) => {
      const [name, ...rest] = l.split(" ");
      return [name, rest.join(" ")];
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// What each probe must do with the rules loaded. "connected X" pins the
// source address the far end saw (masquerade on egress, none toward mirrors).
const EXPECT: Record<string, string> = {
  job_to_lan: "blocked",
  job_to_internet: "connected 203.0.113.1",
  job_to_home_public_ip: "blocked",            // hairpin NAT into the LAN (wan4)
  job_to_mirror_port: "connected 10.213.0.2",  // a listed mirror port (C6)
  job_to_mirror_other: "blocked",              // any other mirror port (C6)
  job_to_dns_cache: "connected 10.213.0.2",
  job_to_public_dns: "blocked",                // DNS only via the rack DNS cache
  job_to_public_https: "connected 203.0.113.1",
  job_to_host: "blocked",                      // the host's own services
  job_to_host_lan_ip: "blocked",
  lan_to_job: "blocked",
  mirror_to_job: "blocked",                    // mirrors never initiate to jobs (C6)
  mirror_to_lan: "blocked",                    // C4
  mirror_to_resolver: "connected 203.0.113.1",
  mirror_to_other_dns: "blocked",
  mirror_to_internet: "connected 203.0.113.1",
  mirror_to_host: "blocked",
  lan_to_internet: "blocked",                  // S5: ip_forward=1 must not make the host a router for the LAN
};

test("packets: without rules every path is open (the control)", { skip, timeout: 180_000 }, () => {
  const got = run(null);
  assert.deepEqual(Object.keys(got).sort(), Object.keys(EXPECT).sort());
  for (const [name, r] of Object.entries(got)) assert.match(r, /^connected /, `${name} must be reachable without rules, got ${r}`);
});

test("packets: with the generated rules each probe is blocked or allowed exactly as the policy says", { skip, timeout: 180_000 }, () => {
  const got = run(generateInet(spec()));
  assert.deepEqual(got, EXPECT);
});

test("packets: when the owner already forwarded (no foreign-forward drop), their routing still works and the rack policy is unchanged", { skip, timeout: 180_000 }, () => {
  const got = run(generateInet(spec({ dropForeignForward: false })));
  // The owner's own forwarding (LAN -> internet through this host) passes: the rack didn't break it.
  assert.match(got.lan_to_internet ?? "", /^connected /);
  // Every rack probe is exactly as with the drop.
  const { lan_to_internet: _a, ...rest } = got;
  const { lan_to_internet: _b, ...want } = EXPECT;
  assert.deepEqual(rest, want);
});
