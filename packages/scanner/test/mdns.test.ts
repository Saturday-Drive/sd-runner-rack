import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPtrQuery, parsePtrResponse, readName, reverseName } from "../src/index.ts";

function name(n: string): Buffer {
  return Buffer.concat([...n.split(".").map((p) => Buffer.concat([Buffer.from([p.length]), Buffer.from(p)])), Buffer.from([0])]);
}

/** A response with one PTR answer; the answer name is a pointer to the question name (offset 12). */
function ptrResponse(ip: string, target: string, opts: { flags?: number; type?: number } = {}): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(opts.flags ?? 0x8400, 2); // response, authoritative
  header.writeUInt16BE(1, 4); // QDCOUNT
  header.writeUInt16BE(1, 6); // ANCOUNT
  const q = Buffer.concat([name(reverseName(ip)), Buffer.from([0, 12, 0x80, 1])]);
  const rdata = name(target);
  const rr = Buffer.alloc(10);
  rr.writeUInt16BE(opts.type ?? 12, 0);
  rr.writeUInt16BE(1, 2);
  rr.writeUInt32BE(120, 4);
  rr.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([header, q, Buffer.from([0xc0, 12]), rr, rdata]);
}

test("reverseName", () => {
  assert.equal(reverseName("192.168.77.20"), "20.77.168.192.in-addr.arpa");
});

test("buildPtrQuery: one PTR question for the reverse name, class IN with the unicast-response bit", () => {
  const q = buildPtrQuery("192.168.77.20");
  assert.equal(q.readUInt16BE(0), 0, "mDNS id 0");
  assert.equal(q.readUInt16BE(2), 0, "a query, no flags");
  assert.equal(q.readUInt16BE(4), 1, "one question");
  assert.equal(q.readUInt16BE(6) + q.readUInt16BE(8) + q.readUInt16BE(10), 0, "no answers/authority/additional");
  const n = readName(q, 12)!;
  assert.equal(n.name, "20.77.168.192.in-addr.arpa");
  assert.equal(q.readUInt16BE(n.next), 12, "type PTR");
  assert.equal(q.readUInt16BE(n.next + 2), 0x8001, "class IN | QU");
  assert.equal(q.length, n.next + 4);
});

test("parsePtrResponse: the owner's answer gives its name", () => {
  assert.equal(parsePtrResponse(ptrResponse("192.168.77.20", "spare-laptop.local"), "192.168.77.20"), "spare-laptop.local");
});

test("parsePtrResponse: wrong IP, a query, a non-PTR answer, truncation give nothing", () => {
  const r = ptrResponse("192.168.77.20", "spare-laptop.local");
  assert.equal(parsePtrResponse(r, "192.168.77.21"), undefined);
  assert.equal(parsePtrResponse(ptrResponse("192.168.77.20", "x.local", { flags: 0 }), "192.168.77.20"), undefined);
  assert.equal(parsePtrResponse(ptrResponse("192.168.77.20", "x.local", { type: 1 }), "192.168.77.20"), undefined);
  for (let cut = 0; cut < r.length; cut += 7) assert.equal(parsePtrResponse(r.subarray(0, cut), "192.168.77.20"), undefined, `cut at ${cut}`);
});

test("parsePtrResponse: a hostile name with control characters is refused", () => {
  const evil = ptrResponse("192.168.77.20", "\x1b]52;c;ZXZpbA==\x07.local");
  assert.equal(parsePtrResponse(evil, "192.168.77.20"), undefined);
});

test("readName: compression pointers work; loops and overruns return null", () => {
  const buf = Buffer.concat([name("a.local"), Buffer.from([1, 0x62, 0xc0, 0])]); // "b" + pointer to offset 0
  assert.equal(readName(buf, 0)!.name, "a.local");
  const viaPtr = readName(buf, name("a.local").length)!;
  assert.equal(viaPtr.name, "b.a.local");
  assert.equal(viaPtr.next, buf.length, "next is just past the pointer");
  assert.equal(readName(Buffer.from([0xc0, 0]), 0), null, "pointer to itself");
  assert.equal(readName(Buffer.from([5, 0x61]), 0), null, "label runs past the end");
  assert.equal(readName(Buffer.from([]), 0), null);
});
