/**
 * Where the mirrors live on the sdrr-svc bridge, and the names jobs use.
 *
 * Jobs (on sdrr0) reach the mirrors by NAME, e.g. npm.mirror.sdrr.internal,
 * baked into the image flavors' environment (images/flavors.Dockerfile). The
 * rack DNS cache, the only resolver a job can reach (NETWORK-ISOLATION), answers
 * those names from its own local data with these fixed addresses. `.internal`
 * is reserved for private use (ICANN, 2024), so it can never collide with a
 * public name, and the DNS cache refuses every other `.internal` name.
 *
 * Contract gap (reported to the parent): the sdrr0 and sdrr-svc subnets belong
 * in @sdrr/shared's NETWORK constants, because the isolation rules (M4) must
 * use the same values. They're defined here until they move.
 */

export const MIRROR_DOMAIN = "mirror.sdrr.internal";

export interface NetworkPlan {
  /** sdrr0: job containers. */
  jobSubnet: string;
  /** sdrr-svc: mirrors and the DNS cache. */
  serviceSubnet: string;
  /** The rack DNS cache's address: what every job container gets as --dns. */
  dnsIp: string;
  /** Fixed address of each mirror on sdrr-svc, by mirror name. */
  ips: Readonly<Record<MirrorName, string>>;
}

export type MirrorName = "dns" | "npm" | "pypi" | "apt" | "cache";

/** Default plan. Private ranges, so lan-deny already blocks them for anything but the listed ports. */
export const DEFAULT_NETWORK: NetworkPlan = Object.freeze({
  jobSubnet: "10.213.20.0/24",
  serviceSubnet: "10.213.21.0/24",
  dnsIp: "10.213.21.53",
  ips: Object.freeze({
    dns: "10.213.21.53",
    npm: "10.213.21.10",
    pypi: "10.213.21.11",
    apt: "10.213.21.12",
    cache: "10.213.21.13",
  }),
});

/** The DNS name jobs use for a mirror, e.g. "npm.mirror.sdrr.internal". */
export function mirrorHost(name: Exclude<MirrorName, "dns">): string {
  return `${name}.${MIRROR_DOMAIN}`;
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export function ipToInt(ip: string): number {
  if (!IPV4.test(ip)) throw new Error(`not an IPv4 address: ${ip}`);
  return ip.split(".").reduce((n, o) => n * 256 + Number(o), 0);
}

/** Parse "a.b.c.d/n" into [network, prefix]; refuses host bits set. */
export function parseCidr(cidr: string): [number, number] {
  const [ip, len, extra] = cidr.split("/");
  const prefix = Number(len);
  if (extra !== undefined || ip === undefined || len === undefined || !/^\d+$/.test(len) || prefix > 32) {
    throw new Error(`bad CIDR (want a.b.c.d/n): ${cidr}`);
  }
  const net = ipToInt(ip);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  if ((net & mask) >>> 0 !== net) throw new Error(`CIDR has host bits set: ${cidr}`);
  return [net, prefix];
}

export function inSubnet(ip: string, cidr: string): boolean {
  const [net, prefix] = parseCidr(cidr);
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return ((ipToInt(ip) & mask) >>> 0) === net;
}

/**
 * Every problem with a plan ([] = usable): the two subnets must not overlap,
 * every address must sit inside sdrr-svc and not be its network, gateway (.1)
 * or broadcast address, and no two mirrors may share an address.
 */
export function networkProblems(p: NetworkPlan): string[] {
  const problems: string[] = [];
  let job: [number, number], svc: [number, number];
  try {
    job = parseCidr(p.jobSubnet);
    svc = parseCidr(p.serviceSubnet);
  } catch (e) {
    return [(e as Error).message];
  }
  // Bridges need room for hosts but must stay small and private-sized.
  for (const [where, [, pre]] of [["jobSubnet", job], ["serviceSubnet", svc]] as const) {
    if (pre < 16 || pre > 28) problems.push(`${where} prefix /${pre} must be between /16 and /28`);
  }
  const size = (pre: number) => 2 ** (32 - pre);
  const overlap = job[0] < svc[0] + size(svc[1]) && svc[0] < job[0] + size(job[1]);
  if (overlap) problems.push(`jobSubnet ${p.jobSubnet} overlaps serviceSubnet ${p.serviceSubnet}`);
  const seen = new Map<string, string>();
  const all: Array<[string, string]> = [["dnsIp", p.dnsIp], ...Object.entries(p.ips).map(([k, v]) => [`ips.${k}`, v] as [string, string])];
  for (const [where, ip] of all) {
    try {
      if (!inSubnet(ip, p.serviceSubnet)) { problems.push(`${where} ${ip} is outside ${p.serviceSubnet}`); continue; }
      const host = ipToInt(ip) - svc[0];
      if (host === 0 || host === 1 || host === size(svc[1]) - 1) problems.push(`${where} ${ip} is the network, gateway or broadcast address`);
    } catch (e) {
      problems.push(`${where}: ${(e as Error).message}`);
      continue;
    }
    if (where !== "dnsIp") {
      const other = seen.get(ip);
      if (other) problems.push(`${where} and ${other} share ${ip}`);
      seen.set(ip, where);
    }
  }
  if (p.dnsIp !== p.ips.dns) problems.push(`dnsIp ${p.dnsIp} must equal ips.dns ${p.ips.dns}`);
  return problems;
}
