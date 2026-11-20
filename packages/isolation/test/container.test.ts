import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ContainerSpecError, PROBE_MOUNT, REGISTRY_ENV_KEYS, containerArgsProblems, jobContainerArgs, registryEnvProblem, scratchFor, type JobContainerSpec,
} from "../src/container.ts";
import { RuntimeRefused } from "../src/runtime.ts";

const IMAGE = `ghcr.io/saturday-drive/sdrr-base@sha256:${"a".repeat(64)}`;
const SPEC: JobContainerSpec = {
  name: "sdrr-job-0-abc123", runtime: "gvisor", image: IMAGE, scratchRoot: "/var/lib/sdrr/scratch",
  memory: "5.5g", cpus: "4", pidsLimit: 4096, dnsIp: "10.214.0.53",
  passEnv: ["SDRR_JIT_CONFIG"], cmd: ["/bin/sh", "-c", 'exec /home/runner/run.sh --jitconfig "$jit"'],
};
const OPTS = { scratchRoot: "/var/lib/sdrr/scratch", dnsIp: "10.214.0.53" };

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
  // B1: the JIT config is passed by NAME only; its value is never in argv.
  assert.equal(args[args.indexOf("SDRR_JIT_CONFIG") - 1], "-e");
  assert.ok(!args.some((a) => a.startsWith("SDRR_JIT_CONFIG=")));
  assert.equal(scratchFor("sdrr-job-0-abc123", "/var/lib/sdrr/scratch/"), "/var/lib/sdrr/scratch/0-abc123");
});

test("the probe is mounted read-only, and only when asked", () => {
  const args = jobContainerArgs({ ...SPEC, probeDir: "/opt/sdrr/probe" });
  assert.ok(args.includes(`/opt/sdrr/probe:${PROBE_MOUNT}:ro`));
  assert.deepEqual(containerArgsProblems(args, { ...OPTS, probeDir: "/opt/sdrr/probe" }), []);
  assert.ok(!jobContainerArgs(SPEC).some((a) => a.includes(PROBE_MOUNT)));
  // A probe mount where none is expected is refused.
  assert.ok(containerArgsProblems(args, OPTS).some((p) => /not one of this job's own scratch mounts/.test(p)));
});

test("bad specs are refused before anything runs", () => {
  assert.throws(() => jobContainerArgs({ ...SPEC, runtime: "runc" as never }), RuntimeRefused);
  assert.throws(() => jobContainerArgs({ ...SPEC, image: "ghcr.io/x/y:latest" }), /pinned by digest/);
  assert.throws(() => jobContainerArgs({ ...SPEC, scratchRoot: "relative/scratch" }), /must be absolute/);
  assert.throws(() => jobContainerArgs({ ...SPEC, name: "mycontainer" }), ContainerSpecError);
  assert.throws(() => jobContainerArgs({ ...SPEC, name: "sdrr-job-../../etc" }), ContainerSpecError);
  assert.throws(() => jobContainerArgs({ ...SPEC, memory: "lots" }), /memory/);
  assert.throws(() => jobContainerArgs({ ...SPEC, pidsLimit: 10 }), /pids/);
  assert.throws(() => jobContainerArgs({ ...SPEC, dnsIp: "cache.local" }), /DNS address/);
  assert.throws(() => jobContainerArgs({ ...SPEC, passEnv: ["PATH"] }), /can't be passed by name/);
});

/** Remove one flag (and its value) from a good arg list. */
function without(args: string[], flag: string, hasValue = true): string[] {
  const i = args.indexOf(flag);
  assert.ok(i > 0, `${flag} not in args`);
  return [...args.slice(0, i), ...args.slice(i + (hasValue ? 2 : 1))];
}
/** Insert extra flags right after "run". */
const plus = (args: string[], ...extra: string[]) => ["run", ...extra, ...args.slice(1)];
/** Insert extra flags right before the image. */
const beforeImage = (args: string[], ...extra: string[]) => { const i = args.indexOf(IMAGE); return [...args.slice(0, i), ...extra, ...args.slice(i)]; };

test("removing ANY hardening flag is caught (negative cases)", () => {
  const good = jobContainerArgs(SPEC);
  const cases: Array<[string, boolean, RegExp]> = [
    ["--rm", false, /missing --rm/], ["--read-only", false, /missing --read-only/], ["-d", false, /missing -d/],
    ["--cap-drop", true, /cap-drop/], ["--security-opt", true, /security-opt/], ["--ipc", true, /ipc/],
    ["--cgroupns", true, /cgroupns/], ["--pids-limit", true, /pids-limit/], ["--memory", true, /memory/],
    ["--memory-swap", true, /memory-swap/], ["--cpus", true, /cpus/], ["--user", true, /user/],
    ["--log-driver", true, /log-driver/], ["--network", true, /network/], ["--hostname", true, /hostname/],
    ["--runtime", true, /runtime/], ["--name", true, /name/], ["--dns", true, /dns/], ["--dns-search", true, /dns-search/],
  ];
  for (const [flag, hasValue, want] of cases) {
    const p = containerArgsProblems(without(good, flag, hasValue), OPTS);
    assert.ok(p.some((x) => want.test(x)), `${flag}: ${JSON.stringify(p)}`);
  }
  // A scratch mount or a fixed env var removed.
  assert.ok(containerArgsProblems(without(good, "-v"), OPTS).some((x) => /expected exactly once, got 0/.test(x)));
  const noHome = good.filter((a, i) => !(a.startsWith("HOME=") || (a === "-e" && good[i + 1]!.startsWith("HOME="))));
  assert.ok(containerArgsProblems(noHome, OPTS).some((x) => /missing env HOME/.test(x)));
});

test("adding ANY weakening flag is caught, in every spelling (negative cases)", () => {
  const good = jobContainerArgs(SPEC);
  const cases: Array<[string[], RegExp]> = [
    [["--privileged"], /--privileged is forbidden/],
    [["--cap-add", "NET_ADMIN"], /--cap-add/],
    [["--cap-add=SYS_ADMIN"], /--cap-add/],
    [["--device", "/dev/kvm"], /--device/],
    [["--tmpfs", "/work"], /--tmpfs/],
    [["--mount", "type=bind,src=/,dst=/h"], /--mount/],
    [["-v", "/var/run/docker.sock:/var/run/docker.sock"], /docker socket/],
    [["-v", "/home/owner:/h"], /not one of this job's own scratch mounts/],
    [["-v", "/var/lib/sdrr/scratch/0-abc123/work:/etc"], /not one of this job's own scratch mounts/],
    [["--volume", "/home/owner:/h"], /--volume is forbidden/],
    [["--security-opt", "seccomp=unconfined"], /security-opt given 2 times/],
    [["--security-opt=apparmor=unconfined"], /--flag=value spelling is refused/],
    [["-p", "8080:80"], /-p is forbidden/],
    [["--pid", "host"], /--pid is forbidden/],
    [["--userns", "host"], /--userns is forbidden/],
    [["--sysctl", "net.ipv4.ip_forward=1"], /--sysctl/],
    // S1: newer / less obvious ways out.
    [["--use-api-socket"], /--use-api-socket is forbidden/],
    [["--cgroup-parent", "/"], /--cgroup-parent is forbidden/],
    [["--oom-kill-disable"], /--oom-kill-disable is forbidden/],
    [["--oom-score-adj", "-1000"], /--oom-score-adj is forbidden.*outrank the agent and the DNS cache/],
    [["--env-file", "/etc/sd-runner-rack/agent.env"], /--env-file is forbidden/],
    [["--env", "X=1"], /--env is forbidden/],
    [["--some-future-flag", "x"], /flag --some-future-flag is not allowed/],
  ];
  for (const [extra, want] of cases) {
    const p = containerArgsProblems(plus(good, ...extra), OPTS);
    assert.ok(p.some((x) => want.test(x)), `${extra.join(" ")}: ${JSON.stringify(p)}`);
  }
});

test("S1/G4: an unknown or boolean flag can never swallow the next one (negative cases)", () => {
  const good = jobContainerArgs(SPEC);
  // Before the fix, an unknown flag was assumed to take a value and hid --privileged entirely.
  for (const extra of [["--no-healthcheck", "--privileged"], ["-it", "--privileged"], ["--init", "--privileged"]]) {
    const p = containerArgsProblems(plus(good, ...extra), OPTS);
    assert.ok(p.some((x) => /--privileged is forbidden/.test(x)), `${extra.join(" ")}: ${JSON.stringify(p)}`);
    assert.ok(p.some((x) => x.includes(extra[0]!)), `${extra[0]} itself is reported: ${JSON.stringify(p)}`);
  }
  // A value that looks like a flag is never taken as a value.
  const p = containerArgsProblems(plus(good, "--memory", "--privileged"), OPTS);
  assert.ok(p.some((x) => /--memory needs a value/.test(x)) && p.some((x) => /--privileged is forbidden/.test(x)), JSON.stringify(p));
});

test("G4: =value on booleans, repeated single-value flags, and a second security-opt are refused (negative cases)", () => {
  const good = jobContainerArgs(SPEC);
  const cases: Array<[string[], RegExp]> = [
    [plus(good, "--read-only=false"), /--read-only=false: the --flag=value spelling is refused/],
    [plus(good, "--rm=false"), /--rm=false/],
    [beforeImage(good, "--memory-swap", "-1"), /--memory-swap needs a value/],
    [beforeImage(good, "--memory-swap", "9g"), /--memory-swap given 2 times/],
    [beforeImage(good, "--security-opt", "no-new-privileges=false"), /--security-opt given 2 times/],
    [beforeImage(good, "--user", "0:0"), /--user given 2 times/],
    [beforeImage(good, "--network", "host"), /--network given 2 times/],
    [beforeImage(good, "--read-only"), /--read-only given 2 times/],
  ];
  for (const [args, want] of cases) {
    const p = containerArgsProblems(args, OPTS);
    assert.ok(p.some((x) => want.test(x)), `${JSON.stringify(p)}`);
  }
});

test("G4: mounts must be exactly THIS job's scratch: another job's scratch is refused (negative cases)", () => {
  const good = jobContainerArgs(SPEC);
  const other = good.map((a) => a.replace("/scratch/0-abc123/", "/scratch/1-zzz999/"));
  assert.ok(containerArgsProblems(other, OPTS).some((x) => /\/scratch\/1-zzz999\/work:\/home\/runner\/_work: not one of this job's own scratch mounts/.test(x)));
  // The same mount twice.
  const twice = beforeImage(good, "-v", "/var/lib/sdrr/scratch/0-abc123/work:/home/runner/_work");
  assert.ok(containerArgsProblems(twice, OPTS).some((x) => /expected exactly once, got 2/.test(x)));
  // A different scratch root than the agent's.
  assert.ok(containerArgsProblems(good, { ...OPTS, scratchRoot: "/srv/other" }).length > 0);
});

test("S1: --dns must be the configured rack cache, not any IPv4 (negative cases)", () => {
  const good = jobContainerArgs(SPEC);
  const p = containerArgsProblems(good.map((a) => (a === "10.214.0.53" ? "8.8.8.8" : a)), OPTS);
  assert.ok(p.some((x) => /dns \(must be the rack DNS cache\): bad value "8\.8\.8\.8"/.test(x)), JSON.stringify(p));
  assert.ok(containerArgsProblems(good, { ...OPTS, dnsIp: "10.214.0.54" }).some((x) => /rack DNS cache/.test(x)));
});

test("B1: the JIT config inline (-e KEY=value) is refused; other by-name env too (negative cases)", () => {
  const good = jobContainerArgs(SPEC);
  const inline = good.map((a) => (a === "SDRR_JIT_CONFIG" ? "SDRR_JIT_CONFIG=eyJhIjoxfQ==" : a));
  assert.ok(containerArgsProblems(inline, OPTS).some((x) => /SDRR_JIT_CONFIG must never be KEY=value/.test(x)));
  assert.ok(containerArgsProblems(beforeImage(good, "-e", "SDRR_JIT_CONFIG"), OPTS).some((x) => /SDRR_JIT_CONFIG given twice/.test(x)));
  assert.ok(containerArgsProblems(beforeImage(good, "-e", "AWS_SECRET_ACCESS_KEY"), OPTS).some((x) => /passed by name isn't allowed/.test(x)));
  assert.ok(containerArgsProblems(beforeImage(good, "-e", "LD_PRELOAD=/x.so"), OPTS).some((x) => /LD_PRELOAD isn't one of the job's fixed or registry variables/.test(x)));
  assert.ok(containerArgsProblems(good.map((a) => (a === "TMPDIR=/tmp" ? "TMPDIR=/home/runner" : a)), OPTS).some((x) => /env TMPDIR must be \/tmp/.test(x)));
});

test("registry overrides (a mirror is off): public https URLs pass, in the builder and the checker", () => {
  const registryEnv = {
    NPM_CONFIG_REGISTRY: "https://registry.npmjs.org/", YARN_REGISTRY: "https://registry.npmjs.org/",
    YARN_NPM_REGISTRY_SERVER: "https://registry.npmjs.org/", COREPACK_NPM_REGISTRY: "https://registry.npmjs.org/",
    PIP_INDEX_URL: "https://pypi.org/simple/", PIP_TRUSTED_HOST: "",
  };
  const args = jobContainerArgs({ ...SPEC, registryEnv });
  assert.deepEqual(containerArgsProblems(args, OPTS), []);
  assert.equal(args[args.indexOf("NPM_CONFIG_REGISTRY=https://registry.npmjs.org/") - 1], "-e");
  assert.ok(args.includes("PIP_TRUSTED_HOST="));
  for (const k of REGISTRY_ENV_KEYS) assert.ok(k in registryEnv, `${k} covered`);
});

test("registry overrides: anything else is refused by the builder AND the checker (negative cases)", () => {
  const bad: Array<[string, string, RegExp]> = [
    ["NODE_OPTIONS", "--require /tmp/x.js", /NODE_OPTIONS isn't one of the job's fixed or registry variables/],
    ["NPM_CONFIG_REGISTRY", "http://registry.npmjs.org/", /public https URL/],
    ["NPM_CONFIG_REGISTRY", "https://192.168.1.5/", /public https URL/],
    ["NPM_CONFIG_REGISTRY", "https://user:pw@registry.npmjs.org/", /public https URL/],
    ["NPM_CONFIG_REGISTRY", "https://registry.npmjs.org:8443/", /public https URL/],
    ["PIP_INDEX_URL", "https://pypi.org/simple/?x=1", /public https URL/],
    ["PIP_INDEX_URL", "", /public https URL/],
    ["PIP_TRUSTED_HOST", "pypi.org", /PIP_TRUSTED_HOST may only be cleared/],
  ];
  for (const [k, v, want] of bad) {
    assert.match(registryEnvProblem(k, v) ?? "", want, `${k}=${v}`);
    assert.throws(() => jobContainerArgs({ ...SPEC, registryEnv: { [k]: v } }), (e: unknown) => e instanceof ContainerSpecError && want.test(e.message), `${k}=${v}`);
    const p = containerArgsProblems(beforeImage(jobContainerArgs(SPEC), "-e", `${k}=${v}`), OPTS);
    assert.ok(p.some((x) => want.test(x)), `${k}=${v}: ${JSON.stringify(p)}`);
  }
  // Given twice is refused too.
  const twice = beforeImage(jobContainerArgs({ ...SPEC, registryEnv: { PIP_INDEX_URL: "https://pypi.org/simple/" } }), "-e", "PIP_INDEX_URL=https://pypi.org/simple/");
  assert.ok(containerArgsProblems(twice, OPTS).some((x) => /PIP_INDEX_URL given twice/.test(x)));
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
    [good.map((a, i) => (good[i - 1] === "--memory-swap" ? "9g" : a)), /memory-swap must equal memory/],
    [swap(IMAGE, "ghcr.io/x/y:latest"), /not pinned by digest/],
    [swap("private", "host"), /ipc|cgroupns/],
    [swap("none", "json-file"), /log-driver/],
    [swap("ALL", "all"), /cap-drop/],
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
