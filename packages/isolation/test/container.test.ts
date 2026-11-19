import { test } from "node:test";
import assert from "node:assert/strict";
import { ContainerSpecError, PROBE_MOUNT, containerArgsProblems, jobContainerArgs, type JobContainerSpec } from "../src/container.ts";
import { RuntimeRefused } from "../src/runtime.ts";

const IMAGE = `ghcr.io/saturday-drive/sdrr-base@sha256:${"a".repeat(64)}`;
const SPEC: JobContainerSpec = {
  name: "sdrr-job-0-abc123", runtime: "gvisor", image: IMAGE,
  scratch: "/var/lib/sdrr/scratch/0-abc123", scratchRoot: "/var/lib/sdrr/scratch",
  memory: "5.5g", cpus: "4", pidsLimit: 4096, dnsIp: "10.214.0.53",
  env: { SDRR_JIT_CONFIG: "eyJhIjoxfQ==" }, cmd: ["/bin/sh", "-c", 'exec /home/runner/run.sh --jitconfig "$SDRR_JIT_CONFIG"'],
};
const OPTS = { scratchRoot: "/var/lib/sdrr/scratch" };

test("a job container's args pass the checker", () => {
  const args = jobContainerArgs(SPEC);
  assert.deepEqual(containerArgsProblems(args, OPTS), []);
  // Spot-check the important ones literally.
  const s = args.join(" ");
  for (const want of ["--runtime runsc", "--network sdrr0", "--read-only", "--cap-drop ALL", "--security-opt no-new-privileges",
    "--user 61001:61001", "--memory 5.5g --memory-swap 5.5g", "--log-driver none", "--dns 10.214.0.53", "--hostname sdrr-job",
    "-v /var/lib/sdrr/scratch/0-abc123/work:/home/runner/_work", "-v /var/lib/sdrr/scratch/0-abc123/tmp:/tmp"]) {
    assert.ok(s.includes(want), want);
  }
  // The JIT config only ever travels as an env var, never on the command line itself.
  assert.ok(args.includes("SDRR_JIT_CONFIG=eyJhIjoxfQ=="));
  assert.ok(!args.slice(args.indexOf(IMAGE)).some((a) => a.includes("eyJhIjoxfQ")));
});

test("the probe is mounted read-only, and only when asked", () => {
  const args = jobContainerArgs({ ...SPEC, probeDir: "/opt/sdrr/probe" });
  assert.ok(args.includes(`/opt/sdrr/probe:${PROBE_MOUNT}:ro`));
  assert.deepEqual(containerArgsProblems(args, { ...OPTS, probeDir: "/opt/sdrr/probe" }), []);
  assert.ok(!jobContainerArgs(SPEC).some((a) => a.includes(PROBE_MOUNT)));
});

test("bad specs are refused before anything runs", () => {
  assert.throws(() => jobContainerArgs({ ...SPEC, runtime: "runc" as never }), RuntimeRefused);
  assert.throws(() => jobContainerArgs({ ...SPEC, image: "ghcr.io/x/y:latest" }), /pinned by digest/);
  assert.throws(() => jobContainerArgs({ ...SPEC, scratch: "/home/owner/work" }), /must be inside/);
  assert.throws(() => jobContainerArgs({ ...SPEC, scratch: "/var/lib/sdrr/scratch/../../../etc" }), /must be inside/);
  assert.throws(() => jobContainerArgs({ ...SPEC, name: "mycontainer" }), ContainerSpecError);
  assert.throws(() => jobContainerArgs({ ...SPEC, memory: "lots" }), /memory/);
  assert.throws(() => jobContainerArgs({ ...SPEC, pidsLimit: 10 }), /pids/);
  assert.throws(() => jobContainerArgs({ ...SPEC, env: { "bad-name": "x" } }), /env name/);
});

/** Remove one flag (and its value) from a good arg list. */
function without(args: string[], flag: string, hasValue = true): string[] {
  const i = args.indexOf(flag);
  assert.ok(i > 0, `${flag} not in args`);
  return [...args.slice(0, i), ...args.slice(i + (hasValue ? 2 : 1))];
}
/** Insert extra flags right after "run". */
const plus = (args: string[], ...extra: string[]) => ["run", ...extra, ...args.slice(1)];

test("removing ANY hardening flag is caught (negative cases)", () => {
  const good = jobContainerArgs(SPEC);
  const cases: Array<[string, boolean, RegExp]> = [
    ["--rm", false, /missing --rm/], ["--read-only", false, /missing --read-only/], ["-d", false, /missing -d/],
    ["--cap-drop", true, /cap-drop/], ["--security-opt", true, /no-new-privileges/], ["--ipc", true, /ipc/],
    ["--cgroupns", true, /cgroupns/], ["--pids-limit", true, /pids-limit/], ["--memory", true, /memory/],
    ["--memory-swap", true, /memory-swap/], ["--cpus", true, /cpus/], ["--user", true, /user/],
    ["--log-driver", true, /log-driver/], ["--network", true, /network/], ["--hostname", true, /hostname/],
    ["--runtime", true, /runtime/], ["--name", true, /name/], ["--dns", true, /dns/],
  ];
  for (const [flag, hasValue, want] of cases) {
    const p = containerArgsProblems(without(good, flag, hasValue), OPTS);
    assert.ok(p.some((x) => want.test(x)), `${flag}: ${JSON.stringify(p)}`);
  }
});

test("adding ANY weakening flag is caught, in either spelling (negative cases)", () => {
  const good = jobContainerArgs(SPEC);
  const cases: Array<[string[], RegExp]> = [
    [["--privileged"], /--privileged is forbidden/],
    [["--cap-add", "NET_ADMIN"], /--cap-add/],
    [["--cap-add=SYS_ADMIN"], /--cap-add/],
    [["--device", "/dev/kvm"], /--device/],
    [["--tmpfs", "/work"], /--tmpfs/],
    [["--mount", "type=bind,src=/,dst=/h"], /--mount/],
    [["-v", "/var/run/docker.sock:/var/run/docker.sock"], /docker socket/],
    [["-v", "/home/owner:/h"], /source must be inside/],
    [["-v", "/var/lib/sdrr/scratch/0-abc123/work:/etc"], /not one of the scratch mounts/],
    [["--security-opt", "seccomp=unconfined"], /seccomp=unconfined is forbidden/],
    [["--security-opt=apparmor=unconfined"], /apparmor=unconfined/],
    [["--security-opt", "systempaths=unconfined"], /systempaths/],
    [["-p", "8080:80"], /-p is forbidden/],
    [["--pid", "host"], /--pid is forbidden/],
    [["--userns", "host"], /--userns is forbidden/],
    [["--sysctl", "net.ipv4.ip_forward=1"], /--sysctl/],
  ];
  for (const [extra, want] of cases) {
    const p = containerArgsProblems(plus(good, ...extra), OPTS);
    assert.ok(p.some((x) => want.test(x)), `${extra.join(" ")}: ${JSON.stringify(p)}`);
  }
});

test("weakened VALUES are caught: runc, host network, root user, low uid, swap, unpinned image", () => {
  const good = jobContainerArgs(SPEC);
  const swap = (from: string, to: string) => good.map((a) => (a === from ? to : a));
  const cases: Array<[string[], RegExp]> = [
    [swap("runsc", "runc"), /runtime/],
    [swap("sdrr0", "host"), /network/],
    [swap("sdrr0", "container:abc"), /network/],
    [swap("61001:61001", "0:0"), /user/],
    [swap("61001:61001", "1000:1000"), /user/],
    [good.map((a, i) => (good[i - 1] === "--memory-swap" ? "-1" : a)), /memory-swap must equal memory/],
    [swap(IMAGE, "ghcr.io/x/y:latest"), /not pinned by digest/],
    [swap("private", "host"), /ipc|namespace sharing/],
    [swap("none", "json-file"), /log-driver/],
  ];
  for (const [args, want] of cases) {
    const p = containerArgsProblems(args, OPTS);
    assert.ok(p.some((x) => want.test(x)), `${JSON.stringify(p)}`);
  }
  assert.deepEqual(containerArgsProblems(["ps"], OPTS), ["not a `docker run` argument list"]);
});

test("a read-write probe mount is refused", () => {
  const args = jobContainerArgs({ ...SPEC, probeDir: "/opt/sdrr/probe" }).map((a) => (a.endsWith(":ro") ? a.replace(/:ro$/, "") : a));
  assert.ok(containerArgsProblems(args, { ...OPTS, probeDir: "/opt/sdrr/probe" }).some((p) => /probe must be read-only/.test(p)));
});
