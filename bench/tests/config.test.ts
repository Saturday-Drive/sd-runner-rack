/**
 * Config invariants that protect the host, checked on every test run.
 *
 * Job uids: a job must never run as a uid that is (or could become) a real
 * account on the host. Under runc, files a job writes into its scratch are
 * owned on the host by the job's uid, and a container escape lands as that
 * uid. Uid 1000 is the first human account on Ubuntu (on the WSL dev box it's
 * the owner, who is in the `docker` group, which is effectively root). Ubuntu
 * hands out account uids from 1000 to UID_MAX = 60000 (/etc/login.defs), so
 * job uids live above that range: 61000 for jobs, 61001 for the W5 runner.
 *
 * Run:  node --test bench/tests/*.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BENCH = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const config = JSON.parse(readFileSync(join(BENCH, "config.example.json"), "utf8"));
const dockerfile = readFileSync(join(BENCH, "images", "base.Dockerfile"), "utf8");

/** Ubuntu's UID_MAX: uids above it are never given to accounts by adduser/useradd. */
const UID_MAX = 60000;

function parseUser(spec: string): [number, number] {
  const m = /^(\d+):(\d+)$/.exec(spec);
  assert.ok(m, `user must be numeric "uid:gid", got ${JSON.stringify(spec)}`);
  return [Number(m[1]), Number(m[2])];
}

/** Every "user" value in the config: job.user plus any per-workload override. */
function configuredUsers(): Array<[string, string]> {
  const users: Array<[string, string]> = [["job.user", config.job.user]];
  for (const [name, w] of Object.entries<any>(config.workloads)) {
    if (w.user) users.push([`workloads.${name}.user`, w.user]);
  }
  return users;
}

test("every job uid and gid is outside the host account range", () => {
  const users = configuredUsers();
  assert.ok(users.length >= 2, "expected job.user and W5's user");
  for (const [where, spec] of users) {
    const [uid, gid] = parseUser(spec);
    assert.ok(uid > UID_MAX, `${where} uid ${uid} could be a host account (must be > ${UID_MAX})`);
    assert.ok(gid > UID_MAX, `${where} gid ${gid} could be a host group (must be > ${UID_MAX})`);
  }
});

test("job.user is 61000:61000 and W5 runs as 61001:61001", () => {
  assert.equal(config.job.user, "61000:61000");
  assert.equal(config.workloads.W5.user, "61001:61001");
});

test("the bench image's USER matches config job.user", () => {
  const users = [...dockerfile.matchAll(/^USER\s+(\S+)\s*$/gm)].map((m) => m[1]);
  assert.ok(users.length > 0, "base.Dockerfile has no USER line");
  assert.equal(users.at(-1), config.job.user, "the final USER must be the job user");
});

test("the image creates its user with the job uid, never 1000", () => {
  const [uid] = parseUser(config.job.user);
  const m = /useradd\b[^\n]*--uid\s+(\d+)/.exec(dockerfile);
  assert.ok(m, "base.Dockerfile has no `useradd --uid`");
  assert.equal(Number(m[1]), uid);
});

test("no configured user is root", () => {
  for (const [where, spec] of configuredUsers()) {
    const [uid, gid] = parseUser(spec);
    assert.notEqual(uid, 0, `${where} runs as root`);
    assert.notEqual(gid, 0, `${where} has gid 0`);
  }
});

test("parseUser rejects names and partial specs", () => {
  assert.throws(() => parseUser("runner"));
  assert.throws(() => parseUser("61000"));
  assert.deepEqual(parseUser("61000:61000"), [61000, 61000]);
});
