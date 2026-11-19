/**
 * mDNS reverse lookup: ask the local network who `d.c.b.a.in-addr.arpa` is,
 * so Macs, Linux boxes running Avahi and some Windows machines show their
 * `.local` name in the scan table (ARCHITECTURE "Scanning": reverse DNS and
 * mDNS).
 *
 * One PTR question, sent to 224.0.0.251:5353 with the "unicast response"
 * bit set (RFC 6762 section 5.4), so only the owner answers, directly to us.
 * Read-only: it asks a name question, nothing else.
 */

import { createSocket } from "node:dgram";

const MDNS_ADDR = "224.0.0.251";
const MDNS_PORT = 5353;
const TYPE_PTR = 12;
const CLASS_IN = 1;
/** Top bit of the question class: "please answer by unicast" (RFC 6762 5.4). */
const QU_BIT = 0x8000;

/** "192.168.1.20" -> "20.1.168.192.in-addr.arpa" */
export function reverseName(ip: string): string {
  return `${ip.split(".").reverse().join(".")}.in-addr.arpa`;
}

/** Encode a DNS name as length-prefixed labels. */
function encodeName(name: string): Buffer {
  const parts = name.split(".").filter(Boolean);
  const bufs = parts.map((p) => {
    const b = Buffer.from(p, "ascii");
    if (b.length > 63) throw new Error(`label too long: ${p}`);
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  return Buffer.concat([...bufs, Buffer.from([0])]);
}

/** A one-question PTR query for `ip`'s reverse name, with the QU bit. */
export function buildPtrQuery(ip: string, id = 0): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0); // mDNS queries use id 0
  header.writeUInt16BE(1, 4); // QDCOUNT = 1
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(TYPE_PTR, 0);
  tail.writeUInt16BE(CLASS_IN | QU_BIT, 2);
  return Buffer.concat([header, encodeName(reverseName(ip)), tail]);
}

/**
 * Read a (possibly compressed) DNS name at `offset`. Returns the name and the
 * offset just past it in the original stream. Pointer loops and overruns
 * return null instead of throwing: a reply comes from any device on the LAN,
 * so it's untrusted input.
 */
export function readName(buf: Buffer, offset: number): { name: string; next: number } | null {
  const labels: string[] = [];
  let pos = offset;
  let next = -1;
  for (let hops = 0; hops < 32; hops++) {
    if (pos >= buf.length) return null;
    const len = buf[pos]!;
    if (len === 0) {
      return { name: labels.join("."), next: next === -1 ? pos + 1 : next };
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) return null;
      if (next === -1) next = pos + 2;
      pos = ((len & 0x3f) << 8) | buf[pos + 1]!;
      continue;
    }
    if (len > 63 || pos + 1 + len > buf.length) return null;
    labels.push(buf.subarray(pos + 1, pos + 1 + len).toString("latin1"));
    pos += 1 + len;
  }
  return null; // too many pointers: a loop
}

/**
 * The PTR target for `ip` in an mDNS response, or undefined. Only answers to
 * exactly our question are used, and the name must look like a hostname, so a
 * hostile responder can't inject arbitrary text into the scan table.
 */
export function parsePtrResponse(buf: Buffer, ip: string): string | undefined {
  if (buf.length < 12) return undefined;
  const flags = buf.readUInt16BE(2);
  if (!(flags & 0x8000)) return undefined; // not a response
  const qd = buf.readUInt16BE(4);
  const an = buf.readUInt16BE(6);
  let pos = 12;
  for (let i = 0; i < qd; i++) {
    const q = readName(buf, pos);
    if (!q || q.next + 4 > buf.length) return undefined;
    pos = q.next + 4;
  }
  const want = reverseName(ip).toLowerCase();
  for (let i = 0; i < an; i++) {
    const rr = readName(buf, pos);
    if (!rr || rr.next + 10 > buf.length) return undefined;
    const type = buf.readUInt16BE(rr.next);
    const rdlen = buf.readUInt16BE(rr.next + 8);
    const rdata = rr.next + 10;
    if (rdata + rdlen > buf.length) return undefined;
    if (type === TYPE_PTR && rr.name.toLowerCase() === want) {
      const target = readName(buf, rdata);
      const name = target?.name.replace(/\.$/, "");
      if (name && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}))*$/.test(name) && name.length <= 253) {
        return name;
      }
    }
    pos = rdata + rdlen;
  }
  return undefined;
}

/** Ask once, wait up to timeoutMs for the owner's unicast answer. */
export function mdnsReverse(ip: string, timeoutMs: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const sock = createSocket({ type: "udp4", reuseAddr: true });
    let done = false;
    const finish = (name: string | undefined) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.close();
      resolve(name);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    timer.unref();
    sock.on("error", () => finish(undefined));
    sock.on("message", (msg) => {
      const name = parsePtrResponse(msg, ip);
      if (name) finish(name);
    });
    sock.bind(0, () => {
      sock.send(buildPtrQuery(ip), MDNS_PORT, MDNS_ADDR, (err) => {
        if (err) finish(undefined);
      });
    });
  });
}
