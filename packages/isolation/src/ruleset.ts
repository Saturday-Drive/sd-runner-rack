/**
 * Layer 1 of network isolation: the nftables table `inet sdrr`
 * (docs/NETWORK-ISOLATION.md "Layer 1", "The policy", "Cache mirrors";
 * docs/CACHING.md C3, C4, C6).
 *
 * Two bridges on the rack's own Docker Engine:
 *   sdrr0     job containers
 *   sdrr-svc  cache mirrors and the rack DNS cache
 *
 * What the rules enforce:
 *   jobs  -> another job                      dropped
 *   jobs  -> private/LAN/host/reserved ranges dropped, EXCEPT the listed mirror
 *                                             ports and the DNS cache (svc_allow)
 *   jobs  -> DNS (53/853) anywhere else       dropped (only the rack DNS cache)
 *   jobs  -> the home's own public IP (wan4)  dropped (hairpin NAT into the LAN)
 *   anything -> jobs from a private source    dropped, except replies from
 *                                             svc_allow (mirror answers)
 *   mirrors -> jobs, new connections          dropped (mirrors never initiate)
 *   mirrors -> another mirror                 dropped, the DNS cache included (mirrors
 *                                             resolve through the pinned resolvers directly)
 *   mirrors -> private/LAN ranges             dropped
 *   mirrors -> DNS outside                    only the pinned resolvers
 *   jobs/mirrors -> the host itself           dropped (input chain)
 *   all IPv6 on both bridges                  dropped
 *   forwarding that touches neither bridge    dropped ONLY when enroll turned on
 *                                             net.ipv4.ip_forward (spec.dropForeignForward):
 *                                             the rack's NAT must not make the host a
 *                                             router for anything else (LAN to LAN, ...).
 *                                             If the owner already forwarded (their own
 *                                             Docker, VMs, a Tailscale subnet router),
 *                                             the rule is left out: the host was a router
 *                                             before the rack, and the rack mustn't break it
 * and masquerades both bridges' egress (the rack engine runs with Docker's
 * own iptables management off, as Docker documents for a second daemon, so
 * NAT is ours too).
 *
 * Every filter rule is a DROP. Allowed exceptions are written as negated set
 * lookups (`ip daddr . meta l4proto . th dport != @svc_allow`), never as an
 * `accept`: an accept in this chain ends it and would skip the drops after
 * it. The verifier below refuses any accept/jump/goto/return in the filter
 * chains, exactly like the bench's (reviewed) verifier.
 *
 * Port-based exceptions need a readable L4 header (issue #40 S4): when a
 * packet is too short for `th dport` / `th sport` to be read, nft doesn't
 * match that rule at all, and the packet would fall through to
 * `policy accept`. Only a raw socket (root inside a micro-VM guest) can
 * send one. So every port-based exception is preceded by ADDRESS-ONLY
 * drops, which need no L4 header:
 *   - to/from a blocked address that is not a service address (svc_ips:
 *     the DNS cache and the active mirrors): dropped, header or not;
 *   - to/from a service address, any protocol but TCP/UDP: dropped.
 * What's left for a short packet is a TCP/UDP packet to or from a listed
 * service address, which that service's own kernel discards as malformed.
 *
 * Limits, stated honestly:
 *   - Mirrors may reach any PUBLIC address on their ports; "only their fixed
 *     upstream hosts" (C3, C4) is enforced by each mirror's own config
 *     (upstreams are pinned there), because upstream CDNs don't have stable
 *     IPs. Filtering by name needs the egress proxy (v2 `github-only`).
 *   - DNS-over-HTTPS to a public resolver is ordinary HTTPS; lan-deny can't
 *     tell it apart (NETWORK-ISOLATION says so).
 */

import { BLOCKED_IPV4, NETWORK } from "@sdrr/shared";

export const NFT_FAMILY = NETWORK.nftFamily;
export const NFT_TABLE = NETWORK.nftTable;
export const JOB_BRIDGE = NETWORK.jobBridge;
export const SVC_BRIDGE = NETWORK.serviceBridge;
/** Table comment; bump when the rule shapes change, so an old table is never mistaken for the current one. */
export const NFT_MARKER = "sdrr v2";

export type Proto = "tcp" | "udp";
export interface ServicePort { proto: Proto; port: number }

/** A cache mirror on sdrr-svc that jobs may reach (docs/CACHING.md "Package mirrors"). */
export interface Mirror {
  name: string;
  /** Its address on sdrr-svc. Required to be listed in the ruleset. */
  ip?: string;
  /** Ports jobs may reach (C6: only these). Plain numbers mean TCP. */
  ports: Array<number | ServicePort>;
  /** The fixed upstream hosts it fetches from (C3). Enforced in the mirror's own config. */
  upstreams: string[];
  /** Behind a flag (the GitHub cache mirror): only listed when enabled. */
  flag?: string;
  enabled?: boolean;
}

export interface RulesetSpec {
  /** sdrr0's subnet, e.g. 10.213.0.0/24. Must be inside the blocked ranges. */
  jobSubnet: string;
  /** sdrr-svc's subnet, e.g. 10.214.0.0/24. Must be inside the blocked ranges. */
  svcSubnet: string;
  /** The rack DNS cache's address on sdrr-svc: the only DNS server jobs may reach. */
  dnsCacheIp: string;
  mirrors: Mirror[];
  /** Upstream resolvers for the DNS cache (and mirrors' own lookups). */
  resolvers: string[];
  /** The home connection's public IPv4 address(es): blocked for jobs (hairpin NAT). May be empty. */
  wan4: string[];
  /**
   * True when `sdrr enroll` turned net.ipv4.ip_forward on (it was 0 before;
   * recorded in the install manifest): then the forward chain's first rule
   * drops every forwarded packet that touches neither sdrr bridge
   * (FOREIGN_FORWARD_DROP), so the rack doesn't make the host a router.
   * False when the owner already had forwarding on: their own routing is
   * left alone. The verifier requires exactly what this says, both ways.
   */
  dropForeignForward: boolean;
}

// ---------------------------------------------------------------- IPv4 helpers

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export function isIpv4(s: string): boolean {
  return IPV4_RE.test(s);
}

export function ipToInt(ip: string): number {
  return ip.split(".").reduce((n, p) => n * 256 + Number(p), 0);
}

/** [network, broadcast] as integers for "a.b.c.d/n", or null if malformed. */
export function cidrRange(cidr: string): [number, number] | null {
  const m = /^(.+)\/(\d{1,2})$/.exec(cidr);
  if (!m || !isIpv4(m[1]!) || Number(m[2]) > 32) return null;
  const bits = Number(m[2]);
  const size = 2 ** (32 - bits);
  const base = Math.floor(ipToInt(m[1]!) / size) * size;
  return [base, base + size - 1];
}

export function inCidr(ip: string, cidr: string): boolean {
  const r = cidrRange(cidr);
  if (!r || !isIpv4(ip)) return false;
  const n = ipToInt(ip);
  return n >= r[0] && n <= r[1];
}

/** True if `ip` (or the whole `cidr`) is inside one of the lan-deny ranges. */
export function isBlockedAddress(ipOrCidr: string): boolean {
  const r: [number, number] | null = ipOrCidr.includes("/") ? cidrRange(ipOrCidr)
    : isIpv4(ipOrCidr) ? [ipToInt(ipOrCidr), ipToInt(ipOrCidr)] : null;
  if (!r) return false;
  return BLOCKED_IPV4.some((b) => {
    const br = cidrRange(b)!;
    return r[0] >= br[0] && r[1] <= br[1];
  });
}

// ---------------------------------------------------------------- spec

export function mirrorPorts(m: Mirror): ServicePort[] {
  return m.ports.map((p) => (typeof p === "number" ? { proto: "tcp" as const, port: p } : p));
}

/** Mirrors that are actually listed: flagged ones only when enabled. */
export function activeMirrors(spec: RulesetSpec): Mirror[] {
  return spec.mirrors.filter((m) => !m.flag || m.enabled === true);
}

/** `ip . proto . port` elements of svc_allow: the DNS cache plus every active mirror port. */
export function serviceElements(spec: RulesetSpec): string[] {
  const out = new Set(dnsElements(spec));
  for (const m of activeMirrors(spec)) {
    for (const p of mirrorPorts(m)) out.add(`${m.ip} . ${p.proto} . ${p.port}`);
  }
  return [...out].sort();
}

/**
 * The service ADDRESSES (no ports) behind svc_allow: the DNS cache plus every
 * active mirror. The address-only drops (S4) use this set, so it holds
 * exactly the addresses svc_allow names, never more.
 */
export function serviceIps(spec: RulesetSpec): string[] {
  return [...new Set(serviceElements(spec).map((e) => e.split(" . ")[0]!))].sort();
}

export function dnsElements(spec: RulesetSpec): string[] {
  return [`${spec.dnsCacheIp} . tcp . 53`, `${spec.dnsCacheIp} . udp . 53`];
}

/** Everything wrong with a spec ([] = usable). Generation refuses a bad spec. */
export function specProblems(spec: RulesetSpec): string[] {
  const p: string[] = [];
  for (const [what, cidr] of [["jobSubnet", spec.jobSubnet], ["svcSubnet", spec.svcSubnet]] as const) {
    if (!cidrRange(cidr)) p.push(`${what} ${JSON.stringify(cidr)} is not an IPv4 CIDR`);
    // Bridge subnets must be inside lan-deny: that's what makes job->job and
    // job->host traffic fall under the blocked-ranges drop as well.
    else if (!isBlockedAddress(cidr)) p.push(`${what} ${cidr} must be inside the lan-deny ranges (use 10.x)`);
  }
  const a = cidrRange(spec.jobSubnet), b = cidrRange(spec.svcSubnet);
  if (a && b && a[0] <= b[1] && b[0] <= a[1]) p.push("jobSubnet and svcSubnet overlap");
  if (!isIpv4(spec.dnsCacheIp) || !inCidr(spec.dnsCacheIp, spec.svcSubnet)) p.push(`dnsCacheIp ${spec.dnsCacheIp} must be an address in svcSubnet`);
  const names = new Set<string>();
  for (const m of spec.mirrors) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(m.name)) p.push(`mirror name ${JSON.stringify(m.name)} is not a plain lowercase name`);
    if (names.has(m.name)) p.push(`mirror ${m.name} listed twice`);
    names.add(m.name);
    const active = !m.flag || m.enabled === true;
    if (active && (!m.ip || !isIpv4(m.ip) || !inCidr(m.ip, spec.svcSubnet))) p.push(`mirror ${m.name}: ip ${m.ip ?? "(none)"} must be an address in svcSubnet`);
    if (!m.ports.length) p.push(`mirror ${m.name}: no ports`);
    for (const sp of mirrorPorts(m)) {
      if (!Number.isInteger(sp.port) || sp.port < 1 || sp.port > 65535) p.push(`mirror ${m.name}: bad port ${sp.port}`);
      if (sp.proto !== "tcp" && sp.proto !== "udp") p.push(`mirror ${m.name}: bad protocol ${String(sp.proto)}`);
    }
    if (!m.upstreams.length) p.push(`mirror ${m.name}: no upstreams (C3 needs a fixed list)`);
    for (const u of m.upstreams) {
      // A host name, or a "*." suffix pattern with at least two labels after
      // it (the cache mirror's "*.blob.core.windows.net": Azure storage
      // account names vary, and the mirror's own code checks the suffix).
      // Never a bare "*", "*.com", or a "*" anywhere else.
      if (!/^(\*\.)?(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/.test(u) && !(isIpv4(u) && !isBlockedAddress(u))) {
        p.push(`mirror ${m.name}: upstream ${JSON.stringify(u)} must be a public host name, a *.suffix of one, or a public IP (C3, C4)`);
      }
    }
  }
  if (!spec.resolvers.length) p.push("no upstream resolvers");
  for (const r of spec.resolvers) if (!isIpv4(r) || isBlockedAddress(r)) p.push(`resolver ${r} must be a public IPv4 address`);
  for (const w of spec.wan4) if (!isIpv4(w) || isBlockedAddress(w)) p.push(`wan4 ${w} must be a public IPv4 address`);
  // Exactly a boolean: a missing or mistyped flag is a bad spec, never a silent choice.
  if (typeof spec.dropForeignForward !== "boolean") p.push("dropForeignForward must be true or false (did enroll turn ip_forward on?)");
  return p;
}

// ---------------------------------------------------------------- the rules

const J = `"${JOB_BRIDGE}"`;
const S = `"${SVC_BRIDGE}"`;
const BOTH = `{ ${J}, ${S} }`;

/**
 * The statement lines of each chain, written exactly as `nft list` prints
 * them (with `counter` standing for `counter packets N bytes N`). The
 * generator and the verifier share this, so they can't drift apart.
 */
export const CHAIN_LINES = {
  forward: [
    "type filter hook forward priority filter - 10; policy accept;",
    // FOREIGN_FORWARD_DROP goes here when spec.dropForeignForward (chainLines).
    // jobs
    `iifname ${J} oifname ${J} counter drop`,
    `iifname ${J} meta nfproto ipv6 counter drop`,
    `oifname ${J} meta nfproto ipv6 counter drop`,
    // Address-only first (S4): these hold even when th dport can't be read.
    `iifname ${J} ip daddr @blocked4 ip daddr != @svc_ips counter drop`,
    `iifname ${J} ip daddr @svc_ips meta l4proto != { tcp, udp } counter drop`,
    `iifname ${J} ip daddr @blocked4 ip daddr . meta l4proto . th dport != @svc_allow counter drop`,
    `iifname ${J} meta l4proto { tcp, udp } th dport { 53, 853 } ip daddr . meta l4proto . th dport != @svc_dns counter drop`,
    `iifname ${J} ip daddr @wan4 counter drop`,
    // The way back, the same: address-only before the port-based exception (S4).
    `oifname ${J} ip saddr @blocked4 ip saddr != @svc_ips counter drop`,
    `oifname ${J} ip saddr @svc_ips meta l4proto != { tcp, udp } counter drop`,
    `oifname ${J} ip saddr @blocked4 ip saddr . meta l4proto . th sport != @svc_allow counter drop`,
    // mirrors
    `iifname ${S} oifname ${J} ct state != { established, related } counter drop`,
    `iifname ${S} meta nfproto ipv6 counter drop`,
    `oifname ${S} meta nfproto ipv6 counter drop`,
    `iifname ${S} oifname ${S} counter drop`,
    `iifname ${S} oifname != ${BOTH} ip daddr @blocked4 counter drop`,
    `iifname ${S} oifname != ${BOTH} meta l4proto { tcp, udp } th dport { 53, 853 } ip daddr != @resolvers4 counter drop`,
    `iifname ${S} ip daddr @wan4 counter drop`,
    `oifname ${S} iifname != ${BOTH} ip saddr @blocked4 counter drop`,
  ],
  input: [
    "type filter hook input priority filter - 10; policy accept;",
    `iifname ${J} counter drop`,
    `iifname ${S} counter drop`,
  ],
  postrouting: [
    "type nat hook postrouting priority srcnat; policy accept;",
    `iifname ${J} oifname != ${BOTH} counter masquerade`,
    `iifname ${S} oifname != ${BOTH} counter masquerade`,
  ],
} as const;

export type ChainName = keyof typeof CHAIN_LINES;

/**
 * Not rack traffic at all: the host is no router for anyone else (S5).
 * Replies to job/mirror traffic still pass: they leave through a bridge.
 * In the forward chain only when enroll turned forwarding on
 * (spec.dropForeignForward).
 */
export const FOREIGN_FORWARD_DROP = `iifname != ${BOTH} oifname != ${BOTH} counter drop`;

/**
 * A chain's statement lines for this spec: CHAIN_LINES, plus
 * FOREIGN_FORWARD_DROP as the forward chain's first rule when the spec asks
 * for it. The generator and the verifier both use this, so "present iff the
 * flag is set" holds in both directions: a table missing the rule when it
 * should have it is refused, and so is a table carrying it when it shouldn't.
 */
export function chainLines(spec: RulesetSpec, name: ChainName): readonly string[] {
  const lines = CHAIN_LINES[name];
  if (name !== "forward" || spec.dropForeignForward !== true) return lines;
  return [lines[0], FOREIGN_FORWARD_DROP, ...lines.slice(1)];
}

/** Every block `inet sdrr` holds: its sets and chains, nothing else. */
export const INET_MEMBERS: readonly string[] = [
  "set blocked4", "set resolvers4", "set svc_allow", "set svc_dns", "set svc_ips", "set wan4",
  "chain forward", "chain input", "chain postrouting",
];

/**
 * The `bridge sdrr` table: frames switched BETWEEN two ports of the same
 * bridge (job <-> job on sdrr0, mirror <-> mirror on sdrr-svc, including
 * ARP between them) never reach the inet forward chain unless br_netfilter
 * is loaded, and with Docker's iptables management off nothing guarantees
 * that. So they are dropped here, at layer 2, whatever br_netfilter does.
 * Frames to the bridge itself (a container talking to its gateway) are
 * "input" in this family, not "forward", so routing to the host still works
 * and is filtered by the inet rules above.
 */
export const BRIDGE_TABLE = NETWORK.nftTable;
export const BRIDGE_CHAIN_LINES = [
  "type filter hook forward priority filter; policy accept;",
  `meta ibrname ${J} counter drop`,
  `meta ibrname ${S} counter drop`,
] as const;

const setBlock = (name: string, type: string, interval: boolean, elements: readonly string[]) =>
  `\tset ${name} {\n\t\ttype ${type}\n${interval ? "\t\tflags interval\n" : ""}` +
  (elements.length ? `\t\telements = { ${elements.join(", ")} }\n` : "") + "\t}\n";

/**
 * The ruleset file for `nft -f`. Idempotent: it makes sure the table exists,
 * deletes it and defines it again, all in one atomic nft transaction (a
 * failed load leaves the previous table untouched).
 */
export function generateRuleset(spec: RulesetSpec): string {
  return [
    "#!/usr/sbin/nft -f",
    `# ${NFT_MARKER}: generated by @sdrr/isolation from the agent config. Don't edit;`,
    "# the agent re-applies and verifies it before every job. One file = one atomic",
    "# nft transaction: if either table can't load, neither changes (fail closed).",
    generateInet(spec),
    generateBridge(),
  ].join("\n");
}

/** The `inet sdrr` table part (filter + nat), idempotent: ensure, delete, define. */
export function generateInet(spec: RulesetSpec): string {
  const problems = specProblems(spec);
  if (problems.length) throw new Error(`refusing to generate rules from a bad spec: ${problems.join("; ")}`);
  const chain = (name: ChainName) => `\tchain ${name} {\n${chainLines(spec, name).map((l) => `\t\t${l}`).join("\n")}\n\t}\n`;
  return [
    `table ${NFT_FAMILY} ${NFT_TABLE} {}`,
    `delete table ${NFT_FAMILY} ${NFT_TABLE}`,
    "",
    `table ${NFT_FAMILY} ${NFT_TABLE} {`,
    `\tcomment "${NFT_MARKER}"`,
    setBlock("blocked4", "ipv4_addr", true, BLOCKED_IPV4),
    setBlock("resolvers4", "ipv4_addr", false, spec.resolvers),
    setBlock("svc_allow", "ipv4_addr . inet_proto . inet_service", false, serviceElements(spec)),
    setBlock("svc_dns", "ipv4_addr . inet_proto . inet_service", false, dnsElements(spec)),
    setBlock("svc_ips", "ipv4_addr", false, serviceIps(spec)),
    setBlock("wan4", "ipv4_addr", true, spec.wan4),
    chain("forward"),
    chain("input"),
    chain("postrouting"),
    "}",
    "",
  ].join("\n");
}

/**
 * The `bridge sdrr` table part. Needs the kernel's nftables bridge family
 * (CONFIG_NF_TABLES_BRIDGE: a module on Ubuntu's generic kernels; WSL2's
 * kernel doesn't have it). Without it the whole load fails and the agent
 * refuses to run jobs; `sdrr doctor` checks for it before enrolling.
 */
export function generateBridge(): string {
  return [
    `table bridge ${BRIDGE_TABLE} {}`,
    `delete table bridge ${BRIDGE_TABLE}`,
    "",
    `table bridge ${BRIDGE_TABLE} {`,
    `\tcomment "${NFT_MARKER}"`,
    `\tchain forward {\n${BRIDGE_CHAIN_LINES.map((l) => `\t\t${l}`).join("\n")}\n\t}`,
    "}",
    "",
  ].join("\n");
}

/** The commands that list what the verifier needs, in this order. */
export const LIST_COMMANDS: ReadonlyArray<readonly string[]> = [
  ["nft", "list", "table", NFT_FAMILY, NFT_TABLE],
  ["nft", "list", "table", "bridge", BRIDGE_TABLE],
];

// ---------------------------------------------------------------- the verifier

/** Map 'set <name>' / 'chain <name>' to its text, from `nft list table` (ported from bench). */
export function nftBlocks(text: string): Record<string, string> {
  const blocks: Record<string, string> = {};
  let name: string | null = null, depth = 0, buf: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(set|chain)\s+(\S+)\s*\{/.exec(line);
    if (name === null && m) { name = `${m[1]} ${m[2]}`; depth = 0; buf = []; }
    if (name !== null) {
      buf.push(line);
      depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
      if (depth <= 0) { blocks[name] = buf.join("\n"); name = null; }
    }
  }
  return blocks;
}

/** Members of a set block's `elements = { a, b, ... }` (may span lines), whitespace-normalized. */
export function nftSetElements(block: string): string[] {
  const m = /elements\s*=\s*\{([^}]*)\}/.exec(block);
  return m ? m[1]!.split(",").map((s) => s.trim().replace(/\s+/g, " ")).filter(Boolean) : [];
}

/** A chain's statement lines with counter values blanked (`counter packets 3 bytes 9` -> `counter`). */
export function chainStatements(block: string): string[] {
  return block.split("\n").slice(1, -1).map((l) => l.trim().replace(/counter packets \d+ bytes \d+/, "counter")).filter(Boolean);
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().join("|") === [...b].sort().join("|");

/**
 * What's wrong with a loaded table (`nft list table inet sdrr`) compared with
 * what the spec generates ([] = it enforces exactly that).
 *
 * Strict on purpose, like the bench verifier: the agent asks for a job only
 * if this returns []. So:
 *   - the marker must match (an old table is not the current one);
 *   - every set holds EXACTLY the expected elements (an extra svc_allow
 *     entry is a hole, an extra resolver a DNS leak, a missing wan4 entry a
 *     hairpin; fewer blocked ranges is a hole, more is still refused because
 *     the table must be the one we generated);
 *   - every chain holds EXACTLY the expected statements, in order. Anything
 *     else is refused, and verdicts that can skip the drops (accept, jump,
 *     goto, return, queue, continue) are named in the problem.
 */
export function verifyLoaded(listing: { inet: string; bridge: string }, spec: RulesetSpec): string[] {
  return [...verifyInet(listing.inet, spec), ...verifyBridge(listing.bridge)];
}

/**
 * What's in a listed table besides `want` (its expected "set X" / "chain X"
 * blocks) and the marker comment: extra chains (a `nat prerouting ... dnat`
 * chain would redirect job traffic without touching any expected chain),
 * extra sets, maps, flowtables, stateful objects, a `flags dormant` that
 * switches the whole table off, or a second table. The table must be exactly
 * the one we generated.
 */
export function tableStructureProblems(listing: string, table: string, want: readonly string[]): string[] {
  const problems: string[] = [];
  let depth = 0, tables = 0;
  for (const raw of listing.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (depth === 0) {
      if (/^table\s+\S+\s+\S+\s*\{$/.test(line)) tables++;
      else problems.push(`${table}: unexpected text outside the table: ${line}`);
    } else if (depth === 1) {
      const m = /^(\S+)\s+(\S+)\s*\{$/.exec(line);
      if (m) { if (!want.includes(`${m[1]} ${m[2]}`)) problems.push(`${table} has an unexpected ${m[1]} ${m[2]}: the table must be exactly the generated one`); }
      else if (line !== `comment "${NFT_MARKER}"` && line !== "}") problems.push(`${table} has an unexpected table-level statement: ${line}`);
    }
    depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
  }
  if (tables > 1) problems.push(`${table}: the listing holds ${tables} tables`);
  return problems;
}

/** Checks `nft list table bridge sdrr`: the marker and exactly the layer-2 drops. */
export function verifyBridge(listing: string): string[] {
  const problems: string[] = [];
  if (!listing.includes(`comment "${NFT_MARKER}"`)) problems.push(`table bridge ${BRIDGE_TABLE} is missing or isn't "${NFT_MARKER}"`);
  else problems.push(...tableStructureProblems(listing, `table bridge ${BRIDGE_TABLE}`, ["chain forward"]));
  const block = nftBlocks(listing)["chain forward"];
  if (block === undefined) return [...problems, "bridge chain forward is missing"];
  const have = chainStatements(block);
  for (const w of BRIDGE_CHAIN_LINES) if (!have.includes(w)) problems.push(`bridge chain forward lacks: ${w}`);
  for (const h of have) {
    if ((BRIDGE_CHAIN_LINES as readonly string[]).includes(h)) continue;
    const verdict = /\b(accept|jump|goto|return|queue|continue)\b/.exec(h.replace(/policy accept;$/, ""));
    problems.push(verdict
      ? `bridge chain forward has a '${verdict[1]}' statement, which can skip the drops: ${h}`
      : `bridge chain forward has an unexpected statement: ${h}`);
  }
  return problems;
}

/** Checks `nft list table inet sdrr` (see verifyLoaded). */
export function verifyInet(listing: string, spec: RulesetSpec): string[] {
  const problems: string[] = [];
  if (!listing.includes(`comment "${NFT_MARKER}"`)) problems.push(`table ${NFT_FAMILY} ${NFT_TABLE} is missing or isn't "${NFT_MARKER}"`);
  else problems.push(...tableStructureProblems(listing, `table ${NFT_FAMILY} ${NFT_TABLE}`, INET_MEMBERS));
  const b = nftBlocks(listing);
  const sets: Array<[string, readonly string[]]> = [
    ["blocked4", BLOCKED_IPV4], ["resolvers4", spec.resolvers], ["svc_allow", serviceElements(spec)],
    ["svc_dns", dnsElements(spec)], ["svc_ips", serviceIps(spec)], ["wan4", spec.wan4],
  ];
  for (const [name, want] of sets) {
    const block = b[`set ${name}`];
    if (block === undefined) { problems.push(`set ${name} is missing`); continue; }
    const have = nftSetElements(block);
    if (!sameSet(have, want)) {
      const extra = have.filter((x) => !want.includes(x));
      const missing = want.filter((x) => !have.includes(x));
      problems.push(`set ${name} differs${extra.length ? `; extra: ${extra.join(", ")}` : ""}${missing.length ? `; missing: ${missing.join(", ")}` : ""}`);
    }
  }
  for (const chain of Object.keys(CHAIN_LINES) as ChainName[]) {
    const block = b[`chain ${chain}`];
    if (block === undefined) { problems.push(`chain ${chain} is missing`); continue; }
    const have = chainStatements(block);
    const want = chainLines(spec, chain);
    for (const w of want) if (!have.includes(w)) problems.push(`chain ${chain} lacks: ${w}`);
    for (const h of have) {
      if ((want as readonly string[]).includes(h)) continue;
      const verdict = /\b(accept|jump|goto|return|queue|continue)\b/.exec(h.replace(/policy accept;$/, ""));
      problems.push(verdict
        ? `chain ${chain} has a '${verdict[1]}' statement, which can skip the drops: ${h}`
        : `chain ${chain} has an unexpected statement: ${h}`);
    }
    if (!problems.some((p) => p.startsWith(`chain ${chain} `)) && have.join("\n") !== want.join("\n")) {
      problems.push(`chain ${chain} has the right statements in the wrong order`);
    }
  }
  return problems;
}
