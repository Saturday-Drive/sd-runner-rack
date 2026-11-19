/** watchdog.ts (pure parts) and store.ts (the SQL, on real SQLite with the real migration). */

import { test } from "node:test";
import assert from "node:assert/strict";
import { compareGroup, checkGroup, mintingAllowed, STALE_AFTER_S } from "../src/watchdog.ts";
import { Store } from "../src/store.ts";
import { SqliteD1 } from "./helpers/d1.ts";
import { CONFIG, FACTS } from "./helpers/world.ts";

const GROUP = { id: 7, name: "sd-runner-rack", visibility: "selected", allows_public_repositories: false, restricted_to_workflows: false, selected_workflows: [] as string[] };
const REPOS = [{ full_name: "Saturday-Drive/nf-four", private: true }, { full_name: "Saturday-Drive/ninja-forms", private: true }];

test("watchdog: the expected group passes; every kind of drift is named", () => {
  assert.deepEqual(compareGroup(CONFIG, GROUP, REPOS), []);
  assert.deepEqual(compareGroup(CONFIG, GROUP, REPOS.map((r) => ({ ...r, full_name: r.full_name.toUpperCase() }))), [], "case-insensitive");
  const cases: Array<[typeof GROUP, typeof REPOS, RegExp]> = [
    [{ ...GROUP, visibility: "all" }, REPOS, /visibility/],
    [{ ...GROUP, visibility: "private" }, REPOS, /visibility/],
    [{ ...GROUP, allows_public_repositories: true }, REPOS, /public repositories are allowed/],
    [{ ...GROUP, name: "renamed" }, REPOS, /group name/],
    [GROUP, [...REPOS, { full_name: "Saturday-Drive/extra", private: true }], /unexpected repository.*extra/],
    [GROUP, REPOS.slice(0, 1), /missing.*ninja-forms/],
    [GROUP, [REPOS[0]!, { full_name: "Saturday-Drive/ninja-forms", private: false }], /not private/],
    [GROUP, [], /missing/],
  ];
  for (const [g, r, re] of cases) {
    const p = compareGroup(CONFIG, g, r);
    assert.ok(p.some((x) => re.test(x)), `${re} in ${JSON.stringify(p)}`);
  }
});

test("watchdog: an unconfigured group, a GitHub error or a different id is a failed verdict", async () => {
  const ok = { getRunnerGroup: async () => GROUP, listRunnerGroupRepos: async () => REPOS };
  assert.equal((await checkGroup(CONFIG, ok, "2026-11-19T12:00:00.000Z")).ok, true);
  assert.equal((await checkGroup({ ...CONFIG, group_id: null }, ok, "t")).ok, false);
  assert.equal((await checkGroup(CONFIG, { ...ok, getRunnerGroup: async () => { throw new Error("down"); } }, "t")).ok, false);
  assert.equal((await checkGroup(CONFIG, { ...ok, getRunnerGroup: async () => ({ ...GROUP, id: 8 }) }, "t")).ok, false);
});

test("mintingAllowed: no verdict, a failed verdict, a stale one or one from the future: no minting", () => {
  const now = Date.parse("2026-11-19T12:00:00.000Z");
  const at = (s: number) => new Date(now - s * 1000).toISOString();
  assert.equal(mintingAllowed(null, now).allowed, false);
  assert.equal(mintingAllowed({ ok: false, problems: ["x"], checked_at: at(0) }, now).allowed, false);
  assert.equal(mintingAllowed({ ok: true, problems: [], checked_at: at(60) }, now).allowed, true);
  assert.equal(mintingAllowed({ ok: true, problems: [], checked_at: at(STALE_AFTER_S + 1) }, now).allowed, false);
  assert.equal(mintingAllowed({ ok: true, problems: [], checked_at: at(-3600) }, now).allowed, false);
  assert.equal(mintingAllowed({ ok: true, problems: [], checked_at: "garbage" }, now).allowed, false);
});

const T = "2026-11-19T12:00:00.000Z";
const machine = { id: "abcdefgh23", public_key: "k".repeat(43), owner: "alice", facts: FACTS, labels: ["self-hosted"], runtime: "gvisor", enrolled_at: T };

test("store: nonces are single-use per machine", async () => {
  const s = new Store(new SqliteD1());
  assert.equal(await s.checkAndStore("m1", "n1", 10), false);
  assert.equal(await s.checkAndStore("m1", "n1", 10), true, "replay");
  assert.equal(await s.checkAndStore("m2", "n1", 10), false, "another machine may use the same nonce");
  assert.equal(await s.deleteExpiredNonces(11), 2);
});

test("store: fixed-window rate limit counts, refuses past the limit, resets next window", async () => {
  const s = new Store(new SqliteD1());
  const w = 3600_000, t0 = 10 * w + 5;
  for (let i = 0; i < 3; i++) assert.equal(await s.rateHit("k", 3, w, t0 + i), true);
  assert.equal(await s.rateHit("k", 3, w, t0 + 10), false);
  assert.equal(await s.rateHit("other", 3, w, t0), true, "keys are independent");
  assert.equal(await s.rateHit("k", 3, w, t0 + w), true, "new window");
});

test("store: one open JIT per slot (unique partial index), reservations, closing frees the slot", async () => {
  const s = new Store(new SqliteD1());
  await s.insertMachine(machine);
  assert.equal(await s.reserveSlot("sdrr-abcdefgh23-0-1", machine.id, 0, T), true);
  assert.equal(await s.reserveSlot("sdrr-abcdefgh23-0-2", machine.id, 0, T), false, "slot 0 taken");
  assert.equal(await s.reserveSlot("sdrr-abcdefgh23-1-3", machine.id, 1, T), true, "slot 1 is separate");
  assert.equal(await s.countOpenJit(), 2);
  await s.closeJit("sdrr-abcdefgh23-0-1", "gone", T);
  assert.equal(await s.reserveSlot("sdrr-abcdefgh23-0-2", machine.id, 0, T), true, "freed");
  await s.dropReservation("sdrr-abcdefgh23-0-2");
  assert.equal(await s.openJitFor(machine.id, 0), null);
  await s.setRunnerId("sdrr-abcdefgh23-1-3", 5);
  await s.dropReservation("sdrr-abcdefgh23-1-3");
  assert.notEqual(await s.openJitFor(machine.id, 1), null, "a reservation with a GitHub runner id is never dropped");
});

test("store: enrollments are consumed once; status transitions are guarded; revoked keys stop signing", async () => {
  const s = new Store(new SqliteD1());
  await s.createEnrollment({ id: "e1".padEnd(20, "x"), machine_id: machine.id, public_key: machine.public_key, facts: FACTS, runtime: "gvisor", created_at: T, expires_at: T });
  assert.equal(await s.consumeEnrollment("e1".padEnd(20, "x")), true);
  assert.equal(await s.consumeEnrollment("e1".padEnd(20, "x")), false);
  await s.insertMachine(machine);
  assert.equal(await s.transition(machine.id, ["approved"], "unhealthy", T), false, "pending can't become unhealthy");
  assert.equal(await s.transition(machine.id, ["pending"], "approved", T, "nico"), true);
  assert.equal((await s.getMachine(machine.id))?.approved_by, "nico");
  assert.equal(await s.transition(machine.id, ["pending"], "approved", T, "eve"), false, "approve twice");
  assert.equal(await s.publicKeyFor(machine.id), machine.public_key);
  assert.equal(await s.transition(machine.id, ["pending", "approved", "unhealthy"], "revoked", T), true);
  assert.equal(await s.publicKeyFor(machine.id), null);
  assert.equal(await s.transition(machine.id, ["pending", "approved", "unhealthy"], "revoked", T), false, "revoked is terminal");
  assert.equal(await s.nextRunnerN(machine.id), 1);
  assert.equal(await s.nextRunnerN(machine.id), 2);
});

test("store: the schema refuses an invalid status and an out-of-range slot", async () => {
  const db = new SqliteD1();
  const s = new Store(db);
  await s.insertMachine(machine);
  await assert.rejects(db.prepare("UPDATE machines SET status = 'superuser' WHERE id = ?").bind(machine.id).run());
  await assert.rejects(s.reserveSlot("sdrr-abcdefgh23-16-1", machine.id, 16, T));
});
