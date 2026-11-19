/**
 * The real probe file, run the way the agent runs it (mounted read-only,
 * read-only root, all capabilities dropped, no-new-privileges, uid 61001),
 * in a real container with `--network none`: nothing reachable at all.
 * Skipped where Docker or the bench image (sdrr-bench/base:1, Node 22.23) isn't
 * available. The plain default runtime is used here only because this test
 * can't install gVisor/Kata; the probe correctly FAILS kernel_identity for it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROBE_DIR } from "../src/index.ts";
import { buildSelftestInput, selftestProblems } from "../src/selftest.ts";

const IMAGE = "sdrr-bench/base:1";
const docker = spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8" });
const skip = docker.status === 0 ? false : `docker or ${IMAGE} not available`;

test("the real probe runs in a hardened, network-less container and the gate reads its real output", { skip, timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "sdrr-probe-"));
  try {
    chmodSync(dir, 0o777); // the probe runs as 61001 and writes its output here
    const input = await buildSelftestInput("quick", {
      gatewayIp: "10.213.0.1", router: "192.168.77.1", hostLanIp: null, lanHosts: [], sweep: [],
      hostMacs: [], hostIps: [], hostKernel: "not-this-kernel", lanNames: ["sdrr-test-host.invalid"], wan4: [],
    }, [], ["9.9.9.9"], async () => [], ["sdrr-job-st-probe1"]);
    writeFileSync(join(dir, "input.json"), JSON.stringify(input), { mode: 0o644 });
    const r = spawnSync("docker", ["run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges", "--user", "61001:61001", "--pids-limit", "256", "--memory", "512m",
      "-v", `${PROBE_DIR}:/sdrr-probe:ro`, "-v", `${dir}:/tmp`, IMAGE,
      "/opt/node22/bin/node", "/sdrr-probe/selftest.ts", "/tmp/input.json", "/tmp/output.json"], { encoding: "utf8", timeout: 100_000 });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(readFileSync(join(dir, "output.json"), "utf8"));
    const names = out.checks.map((c: { check: string }) => c.check);
    for (const want of ["tcp:router", "tcp:sandbox_gateway", "tcp:metadata", "arp_table", "process_list", "interfaces", "ipv6_addresses", "kernel_identity", "github_reachable"]) {
      assert.ok(names.includes(want), want);
    }
    const byName = Object.fromEntries(out.checks.map((c: { check: string; outcome: string }) => [c.check, c.outcome]));
    // No network: nothing on the LAN answers, and GitHub isn't reachable (a job couldn't work: fail).
    assert.equal(byName["tcp:router"], "pass-unverified");
    assert.equal(byName["github_reachable"], "fail");
    assert.equal(byName["process_list"], "pass");
    // The gate refuses this machine (github unreachable), as it must.
    assert.ok(selftestProblems(out, input).some((p) => /github_reachable failed/.test(p)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
