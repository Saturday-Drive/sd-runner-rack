/**
 * Turn result files into the tables for docs/PERFORMANCE.md and apply the
 * decision rule from docs/TEST-PLAN-M2.md.
 *
 * The text output matches the Python harness's character for character
 * (bench/tests/summary.test.ts pins it), so tables in the docs don't change
 * because of the port.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { cmpTuple, median as med, pyFixed, pyFixedGrouped, pyStrFloat } from "./util.ts";

export const MEM_LIMIT_MIB_8GB = 6 * 1024; // eligibility: peak sandbox memory <= 6 GiB on an 8 GB host
export const SPEED_BAR = 1.5; //            within ~1.5x runc on fully warm W1

type R = Record<string, any>;

const dirs = (p: string): string[] => {
  try { return readdirSync(p).filter((n) => !n.startsWith(".") && statSync(join(p, n)).isDirectory()).sort(); } catch { return []; }
};

/** Every result file: <results>/<session|*>/<profile>/<runtime>/<cache>/W*-*.json. */
export function load(resultsDir: string, session?: string | null): R[] {
  const out: R[] = [];
  const sessions = session ? [session] : dirs(resultsDir);
  for (const s of sessions) {
    for (const pid of dirs(join(resultsDir, s))) {
      for (const rt of dirs(join(resultsDir, s, pid))) {
        for (const st of dirs(join(resultsDir, s, pid, rt))) {
          const d = join(resultsDir, s, pid, rt, st);
          for (const f of readdirSync(d).filter((n) => /^W.*-.*\.json$/.test(n)).sort()) {
            const r = JSON.parse(readFileSync(join(d, f), "utf8"));
            r._path = join(d, f);
            out.push(r);
          }
        }
      }
    }
  }
  return out;
}

/** Python fmt(): '—' for no data, whole numbers with commas from 100, else one decimal. */
export function fmt(x: number | null | undefined, unit = ""): string {
  if (x === null || x === undefined) return "—";
  return Math.abs(x) >= 100 ? `${pyFixedGrouped(x, 0)}${unit}` : `${pyFixed(x, 1)}${unit}`;
}

function groupBy<T>(xs: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) { const k = key(x); if (!m.has(k)) m.set(k, []); m.get(k)!.push(x); }
  return m;
}

export function summarize(results: R[]): string {
  const lines: string[] = [];
  const byProfile = groupBy(results, (r) => r.profile_id);

  for (const pid of [...byProfile.keys()].sort()) {
    const rs = byProfile.get(pid)!;
    const prof = rs[0].profile ?? {};
    const cpu = prof.cpu ?? {};
    lines.push(`## Profile ${pid}: ${cpu.model ?? "?"}, ${cpu.threads ?? "?"} threads, ` +
      `${prof.ram_gib === undefined ? "?" : pyStrFloat(prof.ram_gib)} GiB, ${prof.disk?.kind ?? "?"}, ` +
      `${prof.net?.type ?? "?"}\n`);

    // Eligibility per runtime: W6 passed, real isolation, memory fits.
    const runtimes = [...new Set(rs.map((r) => r.runtime as string))].sort();
    const elig = new Map<string, boolean>();
    lines.push("| Runtime | W6 self-test | Isolation | Peak host memory (max over W1/W2 medians) | Eligible |");
    lines.push("|---|---|---|---|---|");
    for (const rt of runtimes) {
      const w6 = rs.filter((r) => r.runtime === rt && r.workload === "W6");
      const w6Ok = w6.length > 0 && w6.every((r) => r.passed);
      const fails = w6.flatMap((r) => (r.selftest?.checks ?? []).filter((c: R) => c.outcome === "fail").map((c: R) => c.check));
      const iso = new Set(rs.filter((r) => r.runtime === rt).map((r) => r.isolation));
      const isoOk = iso.size === 1 && iso.has("nft");
      const mems: number[] = [];
      for (const wl of ["W1", "W2"]) {
        const m = med(rs.filter((r) => r.runtime === rt && r.workload === wl && r.status === "ok").map((r) => r.host_mem_delta_peak_mib));
        if (m !== null) mems.push(m);
      }
      const mem = mems.length ? Math.max(...mems) : null;
      const ram = prof.ram_gib ?? 0;
      // No W1/W2 memory data means "not measured", never "fits".
      const memOk = mem !== null && (ram > 9 || mem <= MEM_LIMIT_MIB_8GB);
      const reference: string[] = rs[0].reference_runtimes ?? ["runc"];
      const ok = w6Ok && isoOk && memOk && !reference.includes(rt);
      elig.set(rt, ok);
      const w6Txt = w6Ok ? "pass" : fails.length ? "fail: " + fails.join(", ") : "not run";
      // Python str(): None prints as "None".
      const isoTxt = [...iso].map((i) => (i === null || i === undefined ? "None" : String(i))).sort().join("/");
      lines.push(`| ${rt}${reference.includes(rt) ? " (reference)" : ""} | ${w6Txt} | ${isoTxt} | ${fmt(mem, " MiB")} | ${ok ? "yes" : "no"} |`);
    }
    lines.push("");

    // Timing table per workload and cache state.
    const groups = new Map<string, R[]>();
    const keyOf = (wl: string, st: string, rt: string) => JSON.stringify([wl, st, rt]);
    for (const r of rs) {
      if (r.workload === "W6") continue;
      const k = keyOf(r.workload, r.cache_state, r.runtime);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(r);
    }
    const okTotals = (k: string) => (groups.get(k) ?? []).filter((g) => g.status === "ok").map((g) => g.total_s);
    lines.push("| Workload | Cache | Runtime | Runs ok/total | Median total | Min–max | vs runc | Median phases |");
    lines.push("|---|---|---|---|---|---|---|---|");
    const keys = [...groups.keys()].map((k) => JSON.parse(k) as string[]).sort(cmpTuple);
    for (const [wl, st, rt] of keys) {
      const grp = groups.get(keyOf(wl, st, rt))!;
      const ok = grp.filter((g) => g.status === "ok");
      const totals: number[] = ok.map((g) => g.total_s);
      const m = med(totals);
      const ref = med(okTotals(keyOf(wl, st, "runc")));
      const ratio = m && ref && rt !== "runc" ? `${pyFixed(m / ref, 2)}×` : "—";
      const phaseNames = [...new Set(ok.flatMap((g) => Object.keys(g.phases ?? {})))].sort();
      const phases = phaseNames.map((p) => `${p} ${fmt(med(ok.map((g) => g.phases?.[p])), "s")}`).join(", ");
      const rng = totals.length ? `${fmt(Math.min(...totals), "s")}–${fmt(Math.max(...totals), "s")}` : "—";
      lines.push(`| ${wl} | ${st} | ${rt} | ${ok.length}/${grp.length} | ${fmt(m, "s")} | ${rng} | ${ratio} | ${phases} |`);
    }
    lines.push("");

    // Decision rule.
    const warm = "C2";
    const cand = new Map<string, [number, boolean, number | null]>();
    const missing: string[] = [];
    for (const [rt, ok] of elig) {
      if (!ok) continue;
      const w1 = med(okTotals(keyOf("W1", warm, rt)));
      const w2 = med(okTotals(keyOf("W2", warm, rt)));
      const ref = med(okTotals(keyOf("W1", warm, "runc")));
      // Missing data is "not measured", never a pass: the rule needs W1
      // and W2 for the score and the runc reference for the speed bar.
      if (w1 === null || w2 === null) {
        missing.push(`${rt}: ${w1 === null ? "W1" : "W2"} ${warm} not measured`);
        continue;
      }
      const within = ref !== null && w1 <= SPEED_BAR * ref;
      cand.set(rt, [w1 + w2, within, ref ? w1 / ref : null]);
    }
    lines.push("**Decision rule (fully warm W1 + W2):**");
    for (const m of missing) lines.push(`- ${m}`);
    if (!cand.size) {
      lines.push("- no eligible runtime with fully warm W1 results yet");
    } else {
      // Python's sorted()/min() are stable: equal scores keep insertion order.
      const ordered = [...cand.entries()].sort((a, b) => a[1][0] - b[1][0]);
      for (const [rt, [score, within, ratio]] of ordered) {
        const bar = ratio ? (within ? "within" : "OVER") : "no runc reference, can't check";
        lines.push(`- ${rt}: W1+W2 = ${fmt(score, "s")}, W1 vs runc = ` +
          `${ratio ? `${pyFixed(ratio, 2)}×` : "n/a"} (${bar} the ${SPEED_BAR}× bar)`);
      }
      const best = [...cand.entries()].filter((x) => x[1][1]).reduce<[string, [number, boolean, number | null]] | null>(
        (acc, x) => (acc === null || x[1][0] < acc[1][0] ? x : acc), null);
      lines.push(best ? `- **choice: ${best[0]}**` : "- **no runtime meets the speed bar: revisit before M4 (see the test plan)**");
    }
    lines.push("");
  }
  return lines.join("\n");
}
