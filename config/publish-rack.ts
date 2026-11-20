/**
 * Publish config/rack.json from the reviewed draft (config/rack.draft.json),
 * once the broker is deployed and its URL is known. A rack admin runs it in
 * a clean checkout of main, then opens a PR with the result
 * (docs/MANUAL-CHECKLIST.md step 6.5):
 *
 *   node config/publish-rack.ts --broker-url https://<broker host> [--dry-run] [--out <file>]
 *
 * What it does, in order, and it stops (exit 1, nothing written) at the
 * first refusal:
 *   1. checks the broker URL (brokerUrlProblems): https, a public DNS name
 *      with no port, path, query or credentials; never an IP literal,
 *      localhost, a LAN or reserved name (.local, .internal, .test, ...),
 *      workers.dev (wrangler.toml has workers_dev = false) or a placeholder;
 *   2. refuses while broker/wrangler.toml still holds REPLACE_WITH_ values
 *      (then the broker can't have been deployed from this commit);
 *   3. checks the draft (draftProblems): only the agent's rack fields, and in
 *      step with images/flavors.json (the same digests and runner version),
 *      the mirror catalog (the mirrors that run by default, at their
 *      addresses and ports) and the job image (probe_node is the base
 *      image's Node);
 *   4. writes rack_config_version = the current one + 1 (0 -> 1), the URL and
 *      the draft's fields, then validates the TEXT it is about to write with
 *      the agent's own loader (buildAgentConfig: what enroll and the agent
 *      run) and the broker's (rackExpectation: what the Worker bundles), and
 *      refuses unless both accept it and agree on the hash;
 *   5. writes it (or prints it with --dry-run) and prints version and hash.
 *
 * It never deploys, pushes or opens anything: the result goes through a
 * reviewed PR like every rack.json change. CI (config/rack.test.ts) runs the
 * same checks on whatever rack.json is committed, so a hand-edited file
 * can't skip them.
 *
 * Exit codes: 0 written, 1 refused, 2 usage.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { RACK_HASH_RE, rackExpectation, type Result } from "@sdrr/shared";
import { buildAgentConfig } from "@sdrr/agent";
import { DEFAULT_NETWORK, mirrorCatalog, notRunnable, parseFlavorContract, type FlavorContract } from "@sdrr/mirrors";
import { wranglerPlaceholders } from "../broker/src/config-check.ts";

const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));
export const FILES = {
  rack: at("./rack.json"),
  draft: at("./rack.draft.json"),
  flavors: at("../images/flavors.json"),
  dockerfile: at("../images/flavors.Dockerfile"),
  wrangler: at("../broker/wrangler.toml"),
  runnerGroup: at("./runner-group.json"),
};

/** The draft holds the agent's rack fields minus broker_url, plus $comment and min_agent_version. */
export const DRAFT_FIELDS: readonly string[] = [
  "$comment", "min_agent_version", "runtime", "images", "runner_version", "runner_deadline", "probe_node",
  "network", "mirrors", "limits", "disk_floor_gib", "job_max_hours",
];

/** The published file's $comment (part of the hash, like every byte of the parsed file). */
export const PUBLISHED_COMMENT = "The rack-wide settings every runner enforces and the broker compares machines with (docs/ARCHITECTURE.md, One rack configuration). Written by `node config/publish-rack.ts --broker-url ...` from config/rack.draft.json: change the draft, re-run it (it bumps rack_config_version) and send the result by reviewed PR, then deploy the broker from main.";

/** Reserved, LAN-only or special-use names (RFC 2606, 6761, 6762, 8375; ICANN .internal) and common LAN suffixes. */
const RESERVED_SUFFIXES = [
  "localhost", "local", "internal", "test", "invalid", "example", "arpa", "home.arpa", "lan", "home", "corp",
  "intranet", "private", "localdomain", "onion", "alt",
];
/** RFC 2606 second-level example domains. */
const EXAMPLE_DOMAINS = ["example.com", "example.net", "example.org"];
/**
 * Public names that resolve to whatever address is written in them (a LAN
 * IP, loopback) or to a private tailnet: text that looks public but isn't.
 * This is a text check only: it can't see where a name really resolves, so
 * the reviewed PR still has to confirm the URL is the broker's own route.
 */
const PRIVATE_RESOLVING_DOMAINS = ["nip.io", "sslip.io", "xip.io", "traefik.me", "localtest.me", "lvh.me", "ts.net", "beta.tailscale.net"];

/**
 * Why `raw` can't be the rack's broker URL ([] = it can). The published value
 * is exactly `https://<host>` (no trailing slash): the form the agent's
 * validator (packages/agent config.ts) accepts.
 */
export function brokerUrlProblems(raw: string): string[] {
  const p: string[] = [];
  if (/replace[_-]?with|placeholder|changeme|<|>|\{|\}|your[-_]/i.test(raw)) return ["looks like a placeholder: pass the deployed broker's real URL"];
  let u: URL;
  try { u = new URL(raw); } catch { return ["not a URL"]; }
  if (u.protocol !== "https:") p.push(`must be https (got ${u.protocol.replace(/:$/, "")})`);
  if (u.username || u.password) p.push("must not carry credentials");
  if (u.port) p.push("must not name a port (the Worker's route is on 443)");
  if (u.pathname !== "/" || u.search || u.hash || /[?#]/.test(raw)) p.push("must be the bare origin, https://<host> (no path, query or fragment)");
  const host = u.hostname;
  if (host.startsWith("[") || /^[\d.]+$/.test(host) || /^0x/i.test(host)) p.push("must be a DNS name, not an IP address");
  const labels = host.split(".");
  if (labels.length < 2) p.push("must be a fully qualified public name (at least two labels)");
  if (host.length > 253 || !labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) p.push("has an invalid host name");
  else if (!/^[a-z]{2,63}$/.test(labels[labels.length - 1]!)) p.push("its top-level label must be letters (a public TLD)");
  const reserved = RESERVED_SUFFIXES.find((s) => host === s || host.endsWith(`.${s}`));
  if (reserved) p.push(`.${reserved} is a local or reserved name, not a public one`);
  if (EXAMPLE_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`))) p.push("is a reserved example domain");
  const priv = PRIVATE_RESOLVING_DOMAINS.find((d) => host === d || host.endsWith(`.${d}`));
  if (priv) p.push(`${priv} names resolve to a LAN, loopback or tailnet address, not a public broker`);
  if (host === "workers.dev" || host.endsWith(".workers.dev")) p.push("workers.dev is off for the broker (wrangler.toml workers_dev = false): use its route or custom domain");
  // The exact form the agent's validator accepts (lowercase, no slash): refuse what URL() silently changed.
  if (!p.length && raw !== `https://${host}` && raw !== `https://${host}/`) p.push(`write it exactly as https://${host}`);
  return p;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Everything that makes a draft (or the rack fields of a published
 * rack.json) disagree with this commit ([] = it agrees):
 *   - images: exactly each PINNED flavor's registry/image@digest from
 *     images/flavors.json (a flavor with a null digest stays out: not runnable);
 *   - runner_version: flavors.json's pinnedRunnerVersion (the runner inside the
 *     pinned images; runnerVersion may already be newer while the digest-pins
 *     PR is pending, and the rack keeps reporting what it really runs);
 *   - network: the mirror network plan (packages/mirrors DEFAULT_NETWORK),
 *     where the mirrors actually run;
 *   - mirrors: exactly the catalog mirrors that run by default (pinned,
 *     enabled), with their addresses, ports and upstream hosts, so jobs can
 *     reach every running mirror and nothing else;
 *   - probe_node: the base image's Node 24 (images/flavors.Dockerfile).
 */
export function draftProblems(rack: Record<string, unknown>, o: { flavors: FlavorContract; dockerfile: string }): string[] {
  const p: string[] = [];
  // Only pinned flavors run. A flavor whose digest is still null (a new one,
  // never published and verified, like wp until its first pin PR) must stay
  // OUT of the rack's images, so no machine pulls or advertises it: the agent
  // refuses a job for a flavor it has no image for (fail closed). base is the
  // default image of every job, so it must always be pinned.
  const pinned = o.flavors.flavors.filter((f) => f.digest);
  const want = Object.fromEntries(pinned.map((f) => [f.name, `${o.flavors.registry}/${f.image}@${f.digest}`]));
  if (!pinned.some((f) => f.name === "base")) p.push("images/flavors.json has no digest for base, the default image: pin it first");
  const images = isObj(rack.images) ? rack.images : {};
  for (const f of o.flavors.flavors.filter((x) => !x.digest)) {
    if (f.name in images) p.push(`images.${f.name}: images/flavors.json has no digest for ${f.name} yet, so the rack can't run it (pin it by reviewed PR first: MANUAL-CHECKLIST 6.3)`);
  }
  if (JSON.stringify(rack.images) !== JSON.stringify(want)) p.push(`images must be exactly ${JSON.stringify(want)} (images/flavors.json, pinned flavors only)`);
  if (rack.runner_version !== o.flavors.pinnedRunnerVersion) p.push(`runner_version must be ${o.flavors.pinnedRunnerVersion} (images/flavors.json pinnedRunnerVersion: the runner in the pinned images)`);
  const net = { job_subnet: DEFAULT_NETWORK.jobSubnet, svc_subnet: DEFAULT_NETWORK.serviceSubnet, dns_cache_ip: DEFAULT_NETWORK.dnsIp };
  const n = isObj(rack.network) ? rack.network : {};
  for (const [k, v] of Object.entries(net)) if (n[k] !== v) p.push(`network.${k} must be ${v} (packages/mirrors DEFAULT_NETWORK: where the mirrors run)`);
  const mirrors = mirrorCatalog().filter((m) => notRunnable(m) === null).map((m) => ({
    name: m.name, ip: m.ip, ports: m.ports.map((x) => ({ proto: x.proto, port: x.port })), upstreams: [...new Set(m.upstreams.map((u) => u.host))],
  }));
  if (JSON.stringify(rack.mirrors) !== JSON.stringify(mirrors)) p.push(`mirrors must be exactly the catalog's default mirrors: ${JSON.stringify(mirrors)}`);
  if (rack.probe_node !== "/opt/node24/bin/node" || !/^COPY --from=fetch \/out\/node24 \/opt\/node24$/m.test(o.dockerfile)) {
    p.push("probe_node must be /opt/node24/bin/node, the Node the base image ships (images/flavors.Dockerfile)");
  }
  return p;
}

/**
 * Once published, config/rack.json minus its header and broker_url must equal
 * the draft minus its $comment ([] = it does): otherwise a hand edit to one
 * of them would be silently undone (or mistaken for live) by the next
 * publish. CI (config/rack.test.ts) checks it on every published file.
 */
export function publishedProblems(rack: Record<string, unknown>, draft: Record<string, unknown>): string[] {
  const strip = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
  const a = strip(rack, ["$comment", "rack_config_version", "broker_url"]), b = strip(draft, ["$comment"]);
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  return keys.filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]))
    .map((k) => `${k} differs between config/rack.json and config/rack.draft.json: change the draft and re-run config/publish-rack.ts`);
}

export interface Published { text: string; version: number; hash: string }

/** Steps 1-4 above, on texts: the file to write, or why not. */
export async function publishRack(o: {
  brokerUrl: string; draftText: string; currentText: string; flavorsText: string; dockerfileText: string; wranglerText: string;
}): Promise<Result<Published>> {
  const no = (error: string): Result<Published> => ({ ok: false, error });
  const urlP = brokerUrlProblems(o.brokerUrl);
  if (urlP.length) return no(`--broker-url ${JSON.stringify(o.brokerUrl.slice(0, 200))}: ${urlP.join("; ")}`);
  const left = wranglerPlaceholders(o.wranglerText);
  if (left.length) return no(`broker/wrangler.toml still has placeholders (${left.join(", ")}): deploy the broker first (MANUAL-CHECKLIST step 4)`);
  let draft: unknown, current: unknown;
  try { draft = JSON.parse(o.draftText); } catch { return no("config/rack.draft.json: invalid JSON"); }
  try { current = JSON.parse(o.currentText); } catch { return no("config/rack.json: invalid JSON"); }
  if (!isObj(draft)) return no("config/rack.draft.json must be a JSON object");
  const extra = Object.keys(draft).filter((k) => !DRAFT_FIELDS.includes(k));
  if (extra.length) return no(`config/rack.draft.json may not hold ${extra.join(", ")} (broker_url and rack_config_version are written by this command; machine values never belong in it)`);
  const missing = DRAFT_FIELDS.filter((k) => k !== "$comment" && !(k in draft));
  if (missing.length) return no(`config/rack.draft.json lacks ${missing.join(", ")}`);
  let flavors: FlavorContract;
  try { flavors = parseFlavorContract(o.flavorsText); } catch (e) { return no((e as Error).message); }
  const dp = draftProblems(draft, { flavors, dockerfile: o.dockerfileText });
  if (dp.length) return no(`config/rack.draft.json: ${dp.join("; ")}`);
  const cur = isObj(current) ? current.rack_config_version : undefined;
  if (typeof cur !== "number" || !Number.isInteger(cur) || cur < 0) return no("config/rack.json has no valid rack_config_version");
  const version = cur + 1;
  // Header first, then the agent's fields in the agent validator's order: a stable, readable file.
  const { $comment: _c, min_agent_version, ...rest } = draft;
  const out: Record<string, unknown> = { $comment: PUBLISHED_COMMENT, rack_config_version: version, min_agent_version, broker_url: `https://${new URL(o.brokerUrl).hostname}`, ...rest };
  const text = `${JSON.stringify(out, null, 2)}\n`;
  // Validate exactly the text that will be written, with both sides' own code.
  const agent = await buildAgentConfig(text, { slots: 1, lan: { hosts: [], names: [] } });
  if (!agent.ok) return no(`the agent refuses the result: ${agent.error}`);
  const broker = await rackExpectation(JSON.parse(text));
  if (!broker.ok || !broker.value) return no(`the broker refuses the result: ${broker.ok ? "reads it as unpublished" : broker.error}`);
  if (agent.value.rack.hash !== broker.value.hash || !RACK_HASH_RE.test(broker.value.hash)) return no("the agent and the broker hash the result differently: refusing (this is a bug)");
  if (agent.value.rack.version !== version || broker.value.version !== version) return no("version mismatch after validation (this is a bug)");
  return { ok: true, value: { text, version, hash: broker.value.hash } };
}

const USAGE = "usage: node config/publish-rack.ts --broker-url https://<broker host> [--dry-run] [--out <file>]\n";

export async function main(argv: string[], io: { out: (s: string) => void; err: (s: string) => void } = {
  out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s),
}, files: typeof FILES = FILES): Promise<number> {
  let url: string | undefined, dry = false, outFile = files.rack;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--dry-run") dry = true;
    else if (a === "--broker-url" && i + 1 < argv.length) url = argv[++i];
    else if (a.startsWith("--broker-url=")) url = a.slice("--broker-url=".length);
    else if (a === "--out" && i + 1 < argv.length) outFile = argv[++i]!;
    else { io.err(USAGE); return 2; }
  }
  if (url === undefined) { io.err(USAGE); return 2; }
  const read = (f: string) => readFileSync(f, "utf8");
  const r = await publishRack({
    brokerUrl: url, draftText: read(files.draft), currentText: read(files.rack), flavorsText: read(files.flavors),
    dockerfileText: read(files.dockerfile), wranglerText: read(files.wrangler),
  });
  if (!r.ok) { io.err(`publish-rack: refused: ${r.error}\n  Nothing was written.\n`); return 1; }
  if (dry) io.out(r.value.text);
  else writeFileSync(outFile, r.value.text);
  const group = (JSON.parse(read(files.runnerGroup)) as { group_id: unknown }).group_id;
  io.err([
    `${dry ? "Would write" : "Wrote"} ${dry ? "config/rack.json" : outFile}: rack_config_version ${r.value.version}.`,
    `rack config hash ${r.value.hash}`,
    "  (the agent's loader and the broker's reader both accept it and agree on this hash)",
    group === null ? "  Note: config/runner-group.json group_id is still null: the broker keeps minting paused until that PR is deployed too." : "",
    "Next: a reviewed PR with config/rack.json, merge, deploy the broker from main (it bundles the file),",
    "then machines can run ./setup.sh (enrolled ones: ./setup.sh update).",
    "",
  ].filter((l) => l !== "").join("\n") + "\n");
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main(process.argv.slice(2));
