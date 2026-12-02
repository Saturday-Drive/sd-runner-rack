/**
 * Repo policy for GitHub Actions workflows (SECURITY.md, THREAT-MODEL rule 3).
 *
 * The write guard (sdrr-guard.ts) catches violations while Claude edits a
 * workflow; this test catches them in CI, whoever wrote the change. Every
 * file in .github/workflows/ must:
 *   - pin every `uses:` to a full 40-char commit SHA (or a local ./ action,
 *     or a docker:// image by @sha256 digest);
 *   - declare top-level `permissions:` with no `write` grants at that level;
 *   - never use `pull_request_target` or `workflow_run` (PR code + secrets);
 *   - never run on self-hosted runners (this repo's CI must stay off the rack);
 *   - check out without keeping credentials (`persist-credentials: false`);
 *   - give a job any `write` permission only if its `if:` requires
 *     `github.ref == 'refs/heads/main'` as a top-level && term, so a pull
 *     request or a manual run of another branch never runs with a write token.
 *     Every write counts, id-token included: an OIDC token is a signing and
 *     cloud identity (cosign keyless here), as sensitive as packages: write.
 *
 * Plain-text checks, no YAML library (no dependencies): workflows here are
 * small and written in the usual block style.
 *
 * Run:  node --test .claude/tests/*.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WF_DIR = join(REPO, ".github", "workflows");

/** Every policy violation in one workflow's text ([] = compliant). */
export function workflowProblems(text: string): string[] {
  const problems: string[] = [];
  for (const m of text.matchAll(/^\s*-?\s*uses:\s*['"]?([^'"\s#]+)/gm)) {
    const ref = m[1];
    if (ref.startsWith("./")) continue;
    if (ref.startsWith("docker://")) {
      if (!/@sha256:[0-9a-f]{64}$/.test(ref)) problems.push(`docker action not pinned by digest: ${ref}`);
      continue;
    }
    if (!/@[0-9a-f]{40}$/.test(ref)) problems.push(`action not pinned to a full commit SHA: ${ref}`);
  }
  // Top-level permissions: a line starting at column 0.
  const top = /^permissions:\s*(.*)$/m.exec(text);
  if (!top) problems.push("no top-level permissions: block");
  else {
    // The block's indented lines, until the next top-level key.
    const block = text.slice(top.index).split("\n").slice(1).filter((l, i, a) =>
      a.slice(0, i + 1).every((x) => /^\s+\S|^\s*$/.test(x)));
    const inline = top[1].trim();
    if (/write/.test(inline) || block.some((l) => /:\s*write\b/.test(l))) {
      problems.push("top-level permissions grant write (grant it per job, only where needed)");
    }
  }
  if (/^\s*(?:pull_request_target|workflow_run)\s*:|\b(?:pull_request_target|workflow_run)\b\s*(?:\]|,|$)/m.test(text)) {
    problems.push("pull_request_target / workflow_run trigger");
  }
  if (/runs-on:[^\n]*\bself-hosted\b/.test(text)) problems.push("runs on self-hosted runners");
  // Each checkout step must say persist-credentials: false within its `with:`.
  for (const m of text.matchAll(/uses:\s*actions\/checkout@\S+[^\n]*\n((?:\s+(?!-\s)[^\n]*\n?)*)/g)) {
    if (!/persist-credentials:\s*false\b/.test(m[1])) problems.push("actions/checkout without persist-credentials: false");
  }
  problems.push(...writeJobProblems(text));
  return problems;
}

/** The guard a writing job's `if:` must contain as a top-level && term. */
const MAIN_GUARD = "github.ref == 'refs/heads/main'";

/** Split an expression on && at parenthesis depth 0 (strings kept whole). */
function andTerms(expr: string): string[] {
  const terms: string[] = [];
  let depth = 0, quote = false, cur = "";
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i]!;
    if (c === "'") quote = !quote;
    if (!quote && c === "(") depth++;
    if (!quote && c === ")") depth--;
    if (!quote && depth === 0 && expr.startsWith("&&", i)) { terms.push(cur.trim()); cur = ""; i++; continue; }
    cur += c;
  }
  terms.push(cur.trim());
  return terms;
}

/** Jobs that grant a write permission without requiring main in their `if:`. */
export function writeJobProblems(text: string): string[] {
  const problems: string[] = [];
  const jobsAt = /^jobs:\s*$/m.exec(text);
  if (!jobsAt) return problems;
  // Job blocks: a 2-space key under jobs:, up to the next one (or a top-level key).
  const lines = text.slice(jobsAt.index).split("\n").slice(1);
  const jobs: Array<{ name: string; body: string[] }> = [];
  for (const l of lines) {
    if (/^\S/.test(l)) break;
    const head = /^ {2}([\w-]+):\s*$/.exec(l);
    if (head) jobs.push({ name: head[1]!, body: [] });
    else jobs.at(-1)?.body.push(l);
  }
  for (const { name, body } of jobs) {
    // Job-level keys sit at 4 spaces; their block values are indented deeper.
    const value = (key: string): string | null => {
      const i = body.findIndex((l) => new RegExp(`^ {4}${key}:`).test(l));
      if (i < 0) return null;
      const rest = [body[i]!.replace(new RegExp(`^ {4}${key}:\\s*`), "")];
      for (const l of body.slice(i + 1)) { if (/^ {5,}\S/.test(l) || /^\s*$/.test(l)) rest.push(l.trim()); else break; }
      return rest.join(" ").trim();
    };
    const perms = value("permissions");
    if (perms === null || !/\bwrite\b/.test(perms)) continue;
    const cond = (value("if") ?? "").replace(/^>-?\s*|^\|-?\s*/, "").replace(/^\$\{\{\s*|\s*\}\}$/g, "");
    if (!andTerms(cond).includes(MAIN_GUARD)) {
      problems.push(`job ${name} grants write permissions but its if: doesn't require ${MAIN_GUARD} (as a top-level && term)`);
    }
  }
  return problems;
}

test("every workflow in .github/workflows follows the repo policy", () => {
  assert.ok(existsSync(WF_DIR), ".github/workflows is missing");
  const files = readdirSync(WF_DIR).filter((f) => /\.ya?ml$/.test(f));
  assert.ok(files.length > 0, "no workflows found");
  for (const f of files) {
    assert.deepEqual(workflowProblems(readFileSync(join(WF_DIR, f), "utf8")), [], f);
  }
});

const GOOD = `name: x
on: [pull_request]
permissions:
  contents: read
jobs:
  t:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@${"a".repeat(40)} # v7
        with:
          persist-credentials: false
      - uses: ./actions/local
      - run: echo ok
`;

test("policy: a compliant workflow passes", () => {
  assert.deepEqual(workflowProblems(GOOD), []);
});

test("policy: each violation is caught (negative cases)", () => {
  const cases: Array<[string, RegExp]> = [
    [GOOD.replace(/@a{40}/, "@v7"), /not pinned to a full commit SHA/],
    [GOOD.replace("- uses: ./actions/local", "- uses: docker://alpine:3"), /not pinned by digest/],
    [GOOD.replace("permissions:\n  contents: read\n", ""), /no top-level permissions/],
    [GOOD.replace("contents: read", "contents: write"), /grant write/],
    [GOOD.replace("permissions:\n  contents: read", "permissions: write-all"), /grant write/],
    [GOOD.replace("on: [pull_request]", "on: [pull_request_target]"), /pull_request_target/],
    [GOOD.replace("on: [pull_request]", "on:\n  workflow_run:\n    workflows: [ci]"), /workflow_run/],
    [GOOD.replace("ubuntu-24.04", "[self-hosted, sd-rack, linux, x64]"), /self-hosted/],
    [GOOD.replace("        with:\n          persist-credentials: false\n", ""), /persist-credentials/],
  ];
  for (const [text, want] of cases) {
    const problems = workflowProblems(text);
    assert.ok(problems.some((p) => want.test(p)), `expected ${want} in ${JSON.stringify(problems)}`);
  }
});

test("policy: per-job write permissions are allowed when the job requires main", () => {
  const perJob = GOOD.replace("    runs-on: ubuntu-24.04", "    if: github.ref == 'refs/heads/main'\n    permissions:\n      pull-requests: write\n    runs-on: ubuntu-24.04");
  assert.deepEqual(workflowProblems(perJob), []);
  // Folded multi-line if:, the guard as one && term among others.
  const folded = GOOD.replace("    runs-on: ubuntu-24.04", "    if: >-\n      github.ref == 'refs/heads/main' &&\n      (github.event_name == 'push' || github.event_name == 'workflow_dispatch')\n    permissions:\n      contents: write\n      id-token: write\n    runs-on: ubuntu-24.04");
  assert.deepEqual(workflowProblems(folded), []);
  // ${{ }} around the expression is fine too.
  const wrapped = GOOD.replace("    runs-on: ubuntu-24.04", "    if: ${{ github.ref == 'refs/heads/main' && github.event_name == 'schedule' }}\n    permissions: write-all\n    runs-on: ubuntu-24.04");
  assert.deepEqual(workflowProblems(wrapped), []);
  // A read-only job needs no guard.
  const readOnly = GOOD.replace("    runs-on: ubuntu-24.04", "    permissions:\n      contents: read\n    runs-on: ubuntu-24.04");
  assert.deepEqual(workflowProblems(readOnly), []);
});

test("policy: a write job without the main guard is caught (negative cases)", () => {
  const job = (ifLine: string, perms = "    permissions:\n      contents: write\n") =>
    GOOD.replace("    runs-on: ubuntu-24.04", `${ifLine}${perms}    runs-on: ubuntu-24.04`);
  const cases: Array<[string, string]> = [
    ["no if at all", job("")],
    ["schedule or dispatch, any branch (the watch-runner bug)", job("    if: github.event.schedule == '41 5 * * *' || github.event_name == 'workflow_dispatch'\n")],
    ["guard only inside an ||", job("    if: github.ref == 'refs/heads/main' || github.event_name == 'workflow_dispatch'\n")],
    ["guard inside parentheses with ||", job("    if: (github.ref == 'refs/heads/main' || true) && github.event_name == 'push'\n")],
    ["a different branch", job("    if: github.ref == 'refs/heads/dev'\n")],
    ["the guard negated", job("    if: ${{ !(github.ref == 'refs/heads/main') }}\n")],
    ["id-token: write alone counts", job("", "    permissions:\n      id-token: write\n")],
    ["inline write-all", job("", "    permissions: write-all\n")],
    ["guard on a step, not the job", GOOD.replace("    runs-on: ubuntu-24.04", "    permissions:\n      issues: write\n    runs-on: ubuntu-24.04").replace("      - run: echo ok", "      - if: github.ref == 'refs/heads/main'\n        run: echo ok")],
  ];
  for (const [why, text] of cases) {
    assert.ok(workflowProblems(text).some((p) => /grants write permissions/.test(p)), `${why}: ${JSON.stringify(workflowProblems(text))}`);
  }
  // Only the unguarded job is named when another job is guarded.
  const two = job("    if: github.ref == 'refs/heads/main'\n") + "  other:\n    runs-on: ubuntu-24.04\n    permissions:\n      packages: write\n    steps:\n      - run: echo hi\n";
  assert.deepEqual(writeJobProblems(two), ["job other grants write permissions but its if: doesn't require github.ref == 'refs/heads/main' (as a top-level && term)"]);
});

// ---------------------------------------------------------------- actions/ (our own actions)

/**
 * Our own actions (actions/<name>/action.yml) are called from other repos'
 * workflows, pick-runner with an id-token in scope. Each must:
 *   - pin every `uses:` to a full commit SHA (same rule as workflows), and
 *     use no local `./` action (that resolves against the CALLER's checkout);
 *   - be a composite action (no build step, no committed bundles);
 *   - never put a `${{ }}` expression inside a `run:` body: inputs go
 *     through `env:`, so an input value can't become shell code.
 */
export function actionProblems(text: string): string[] {
  const problems: string[] = [];
  for (const m of text.matchAll(/^\s*-?\s*uses:\s*['"]?([^'"\s#]+)/gm)) {
    const ref = m[1]!;
    if (ref.startsWith("docker://")) {
      if (!/@sha256:[0-9a-f]{64}$/.test(ref)) problems.push(`docker action not pinned by digest: ${ref}`);
    } else if (ref.startsWith("./")) {
      problems.push(`local action ${ref} (resolves against the caller's checkout, not this repo)`);
    } else if (!/@[0-9a-f]{40}$/.test(ref)) problems.push(`action not pinned to a full commit SHA: ${ref}`);
  }
  if (!/^\s+using:\s*['"]?composite['"]?\s*$/m.test(text)) problems.push("not a composite action");
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(lines[i]!);
    if (!m) continue;
    const body = [m[2]!];
    const indent = m[1]!.length;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j]!;
      if (/^\s*$/.test(l)) continue;
      if (/^(\s*)/.exec(l)![1]!.length <= indent) break;
      body.push(l);
    }
    if (body.some((l) => l.includes("${{"))) problems.push(`expression inside a run: body (line ${i + 1}); pass it through env:`);
  }
  return problems;
}

const ACTIONS_DIR = join(REPO, "actions");

test("every action in actions/ follows the action policy", () => {
  assert.ok(existsSync(ACTIONS_DIR), "actions/ is missing");
  const dirs = readdirSync(ACTIONS_DIR).filter((d) => existsSync(join(ACTIONS_DIR, d, "action.yml")));
  assert.ok(dirs.includes("pick-runner"), "actions/pick-runner/action.yml is missing");
  for (const d of dirs) assert.deepEqual(actionProblems(readFileSync(join(ACTIONS_DIR, d, "action.yml"), "utf8")), [], d);
  // No action.yaml twin that GitHub might read instead.
  for (const d of readdirSync(ACTIONS_DIR)) assert.ok(!existsSync(join(ACTIONS_DIR, d, "action.yaml")), `${d}/action.yaml`);
});

const GOOD_ACTION = `name: x
runs:
  using: composite
  steps:
    - uses: actions/setup-node@${"b".repeat(40)} # v7
    - shell: bash
      env:
        X: \${{ inputs.x }}
      run: bash "$GITHUB_ACTION_PATH/x.sh"
    - shell: bash
      run: |
        echo "$X"
        echo done
`;

test("action policy: a compliant action passes", () => {
  assert.deepEqual(actionProblems(GOOD_ACTION), []);
});

test("action policy: each violation is caught (negative cases)", () => {
  const cases: Array<[string, RegExp]> = [
    [GOOD_ACTION.replace(/@b{40}/, "@v7"), /not pinned to a full commit SHA/],
    [GOOD_ACTION.replace(/@b{40}/, "@main"), /not pinned to a full commit SHA/],
    [GOOD_ACTION.replace(/@b{40}/, `@${"b".repeat(39)}`), /not pinned to a full commit SHA/],
    [GOOD_ACTION.replace(/actions\/setup-node@b{40}/, "docker://alpine:3"), /not pinned by digest/],
    [GOOD_ACTION.replace(/actions\/setup-node@b{40}/, "./actions/other"), /local action/],
    [GOOD_ACTION.replace("using: composite", "using: node20"), /not a composite action/],
    [GOOD_ACTION.replace('run: bash "$GITHUB_ACTION_PATH/x.sh"', "run: echo ${{ inputs.x }}"), /expression inside a run/],
    [GOOD_ACTION.replace("        echo done", "        echo ${{ github.head_ref }}"), /expression inside a run/],
  ];
  for (const [text, want] of cases) {
    const problems = actionProblems(text);
    assert.ok(problems.some((p) => want.test(p)), `expected ${want} in ${JSON.stringify(problems)}`);
  }
});

// ---------------------------------------------------------------- images.yml: no pin-PR loop

/**
 * GitHub's `paths` filter, as documented: patterns in order, `*` within one
 * path segment, `**` across segments, and a later `!pattern` that matches
 * excludes a path an earlier pattern matched (a later positive pattern can
 * include it again). The workflow runs when at least one changed file is
 * still included at the end.
 */
export function pathsFilterMatches(patterns: string[], files: string[]): boolean {
  const re = (glob: string) => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, ".*")}$`);
  return files.some((f) => {
    let inc = false;
    for (const p of patterns) {
      if (p.startsWith("!")) { if (re(p.slice(1)).test(f)) inc = false; }
      else if (re(p).test(f)) inc = true;
    }
    return inc;
  });
}

/** The `paths:` list of one trigger (`push` or `pull_request`) in a workflow, block or flow style. */
export function triggerPaths(text: string, event: string): string[] {
  const on = /^on:\s*\n((?:[ \t]+.*\n|\s*\n)*)/m.exec(text);
  if (!on) return [];
  const block = new RegExp(`^ {2}${event}:\\s*\\n((?: {4,}.*\\n|\\s*\\n)*)`, "m").exec(on[1]!);
  if (!block) return [];
  const flow = /^ {4}paths:\s*\[(.*)\]\s*$/m.exec(block[1]!);
  if (flow) return flow[1]!.split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
  const list = /^ {4}paths:\s*\n((?: {6}(?:-.*|#.*)\n|\s*\n)*)/m.exec(block[1]!);
  return list ? [...list[1]!.matchAll(/^ {6}- ["']?([^"'\n]+?)["']?\s*$/gm)].map((m) => m[1]!) : [];
}

const IMAGES_WF = readFileSync(join(WF_DIR, "images.yml"), "utf8");

test("images.yml: merging the digest-pins PR doesn't publish again (no pin-PR loop)", async () => {
  const { PIN_FILES } = await import("../../config/bump-pins.ts");
  const pins: string[] = Object.values(PIN_FILES);
  const push = triggerPaths(IMAGES_WF, "push");
  assert.ok(push.length > 0, "push has a paths filter");
  assert.equal(pathsFilterMatches(push, pins), false, `a pin-only push must not trigger images.yml: ${JSON.stringify(push)}`);
  for (const p of pins) assert.equal(pathsFilterMatches(push, [p]), false, p);
  // Every real build input still triggers the publish, alone or next to the pins.
  const inputs = [
    "images/flavors.Dockerfile", "images/fetch-toolchains.sh", "images/keys/nodejs.asc", "images/apt/ondrej-php.sources",
    "images/mirrors/unbound.Dockerfile", "images/mirrors/verdaccio.Dockerfile", "packages/mirrors/src/configs.ts", ".github/workflows/images.yml",
    "images/mirrors/cache-mirror.Dockerfile", "images/mirrors/cache-mirror.Dockerfile.dockerignore", "packages/mirrors/src/cache-mirror-server.ts",
    "images/NOTICE",
  ];
  for (const f of inputs) {
    assert.equal(pathsFilterMatches(push, [f]), true, `${f} must still publish`);
    assert.equal(pathsFilterMatches(push, [...pins, f]), true, `${f} with the pins must still publish`);
  }
  // A runner pin PR (Dockerfile + flavors.json) publishes, so the digest PR follows it.
  assert.equal(pathsFilterMatches(push, ["images/flavors.Dockerfile", "images/flavors.json"]), true);
  // Pull requests still test a pin change (once CI is started on the bot's PR).
  const pr = triggerPaths(IMAGES_WF, "pull_request");
  assert.equal(pathsFilterMatches(pr, ["images/flavors.json"]), true);
  assert.equal(pathsFilterMatches(pr, ["packages/mirrors/src/catalog.ts"]), true);
});

test("images.yml: the excluded pin files really aren't build inputs", async () => {
  const { PIN_FILES } = await import("../../config/bump-pins.ts");
  const excluded = triggerPaths(IMAGES_WF, "push").filter((p) => p.startsWith("!")).map((p) => p.slice(1));
  assert.ok(excluded.length > 0);
  assert.deepEqual(excluded.filter((p) => !(Object.values(PIN_FILES) as string[]).includes(p)), [], "only pin files are excluded");
  // Each Dockerfile copies named files only (no `COPY .` or globs), and never an excluded one.
  const dockerfiles = ["images/flavors.Dockerfile", ...readdirSync(join(REPO, "images", "mirrors")).filter((f) => f.endsWith(".Dockerfile")).map((f) => `images/mirrors/${f}`)];
  for (const d of dockerfiles) {
    for (const m of readFileSync(join(REPO, d), "utf8").matchAll(/^(?:COPY|ADD)\s+(?!--from=)(?:--\S+\s+)*(.+)$/gm)) {
      const srcs = m[1]!.trim().split(/\s+/).slice(0, -1);
      for (const s of srcs) {
        assert.ok(!/[*?]/.test(s) && s !== "." && s !== "./", `${d}: ${m[0]} copies a whole directory or glob`);
        const base = s.replace(/\/$/, "");
        for (const e of excluded) assert.ok(!e.endsWith(`/${base}`) && !e.startsWith(`images/${base}/`), `${d} copies ${s}, which is excluded from the publish trigger`);
      }
    }
  }
});

test("path filter model: GitHub's documented semantics (negative cases)", () => {
  assert.equal(pathsFilterMatches(["images/**"], ["images/flavors.json"]), true, "without the exclusion a pin-only push would publish (the loop)");
  assert.equal(pathsFilterMatches(["images/**", "!images/flavors.json"], ["images/flavors.json"]), false);
  assert.equal(pathsFilterMatches(["!images/flavors.json", "images/**"], ["images/flavors.json"]), true, "order matters: a later positive re-includes");
  assert.equal(pathsFilterMatches(["images/*"], ["images/mirrors/x"]), false, "* stays within a segment");
  assert.equal(pathsFilterMatches(["images/**", "!images/flavors.json"], ["images/flavors.json", "images/x.sh"]), true, "any included file triggers");
  assert.deepEqual(triggerPaths('on:\n  push:\n    paths: ["a/**", "b"]\n', "push"), ["a/**", "b"]);
  assert.deepEqual(triggerPaths('on:\n  push:\n    paths:\n      - "a/**"\n      # c\n      - "!a/x"\n  schedule:\n', "push"), ["a/**", "!a/x"]);
});

/** One job's block in a workflow (its lines under `  <name>:`). */
const jobBlock = (text: string, name: string) => new RegExp(`\\n {2}${name}:\\n([\\s\\S]*?)(?=\\n {2}[a-z-]+:\\n|$)`).exec(text)?.[1] ?? "";
const jobPerms = (job: string) => [...(/^ {4}permissions:\n((?: {6}.*\n)+)/m.exec(job)?.[1] ?? "").matchAll(/^ {6}([a-z-]+):\s*(\w+)/gm)].map((m) => `${m[1]}:${m[2]}`).sort();

test("images.yml: the digest bump runs npm without a write token; the PR job has the token and runs no npm", () => {
  const bump = jobBlock(IMAGES_WF, "pin-digests"), open = jobBlock(IMAGES_WF, "open-pin-pr");
  assert.ok(bump && open, "both jobs exist");
  // pin-digests: after publish, read-only, the digests from publish's outputs.
  assert.match(bump, /^ {4}needs: publish$/m);
  assert.match(bump, /^ {4}if: github\.ref == 'refs\/heads\/main'$/m);
  assert.deepEqual(jobPerms(bump), ["contents:read"]);
  assert.match(bump, /DIGESTS: \$\{\{ toJSON\(needs\.publish\.outputs\) \}\}/);
  assert.match(bump, /node config\/bump-pins\.ts digests/);
  assert.ok(!/GH_TOKEN|secrets\.|ghcr\.io|imagetools|docker (pull|buildx)/.test(bump), "no token, and no registry re-read");
  // open-pin-pr: the only writer of the pin branch, no npm, no repo TypeScript.
  assert.match(open, /^ {4}needs: pin-digests$/m);
  assert.match(open, /^ {4}if: github\.ref == 'refs\/heads\/main' && needs\.pin-digests\.outputs\.changed == 'true'$/m);
  assert.deepEqual(jobPerms(open), ["contents:write", "issues:write", "pull-requests:write"]);
  for (const job of [bump, open]) {
    assert.match(job, /^ {4}runs-on: ubuntu-24\.04$/m);
    assert.ok(!/id-token|packages:/.test(job), "no signing identity or registry write");
  }
  const openCode = open.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.ok(!/\bnpm\b|\bnode\b|setup-node|\.ts\b/.test(openCode), "the token job runs no npm and no repo TypeScript");
  assert.match(open, /bash images\/open-pin-pr\.sh "\$RUNNER_TEMP\/pins\.patch"/);
});

test("open-pin-pr.sh: one fixed branch, a leased rewrite, never main, hooks off", () => {
  // Code lines only: the header comment may say "main".
  const sh = readFileSync(join(REPO, "images", "open-pin-pr.sh"), "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.match(sh, /^branch="bot\/image-digests"$/m, "one fixed branch");
  assert.match(sh, /^\s*git -c "http\.extraheader=\$auth" push -q origin "HEAD:refs\/heads\/\$branch"$/m, "a new branch is pushed to bot/image-digests only");
  assert.match(sh, /--force-with-lease="refs\/heads\/\$branch:\$remote"/, "a rewrite of the bot branch is leased");
  assert.ok(!/push[^\n]*(?:\s-f\b|--force(?!-with-lease))/.test(sh), "no blind force push");
  assert.ok(!/push[^\n]*\bmain\b/.test(sh), "never pushes to main");
  assert.match(sh, /^export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core\.hooksPath GIT_CONFIG_VALUE_0=\/dev\/null$/m, "no git hook runs with the token");
});

test("images.yml and open-pin-pr.sh: every authenticated git call passes the token per call (private repo, persist-credentials false)", () => {
  const sh = readFileSync(join(REPO, "images", "open-pin-pr.sh"), "utf8");
  for (const [name, text, min] of [["images.yml", IMAGES_WF, 2], ["open-pin-pr.sh", sh, 4]] as const) {
    const calls = [...text.matchAll(/^[^\n#]*\bgit\b[^\n]*\b(?:ls-remote|fetch|push)\b[^\n]*$/gm)].map((m) => m[0]);
    assert.ok(calls.length >= min, `${name}: ${JSON.stringify(calls)}`);
    for (const c of calls) assert.match(c, /git -c "http\.extraheader=\$auth"/, `${name}: ${c.trim()}`);
  }
});
