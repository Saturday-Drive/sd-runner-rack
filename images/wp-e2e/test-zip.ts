/**
 * Writes a zip archive with exactly the members it is given, for
 * images/test-plugin-pins.sh: the plugin pin script's refusals need archives
 * `zip` won't make (a symlink member next to a `..` one, a duplicate name,
 * a set-id mode, a member stored from a non-Unix system). Stored entries
 * only (no compression), so the bytes are predictable. Test helper only:
 * nothing in the image or the build runs it.
 *
 *   node images/wp-e2e/test-zip.ts <out.zip> <members.json>
 *
 * members.json: [{ "name": "slug/a.php", "data": "<?php", "mode": "100644", "os": "unx" | "fat" }, ...]
 * `mode` is octal (100644 file, 40755 directory, 120777 symlink whose data is
 * the target); `os` defaults to unx.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { crc32 } from "node:zlib";

type Member = { name: string; data?: string; mode?: string; os?: "unx" | "fat" };

export function makeZip(members: Member[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const m of members) {
    const name = Buffer.from(m.name, "utf8");
    const data = Buffer.from(m.data ?? "", "utf8");
    const mode = parseInt(m.mode ?? (m.name.endsWith("/") ? "40755" : "100644"), 8);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0x5b21, 12); // date (2025-09-01)
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    // Version made by: high byte the host system (3 = Unix, 0 = MS-DOS/FAT).
    central.writeUInt16LE(((m.os ?? "unx") === "unx" ? 3 << 8 : 0) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5b21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attributes
    // External attributes: the Unix mode in the high 16 bits, MS-DOS directory bit 0x10.
    central.writeUInt32LE(((mode << 16) | ((mode & 0o170000) === 0o040000 ? 0x10 : 0)) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop()!)) {
  const [out, spec] = process.argv.slice(2);
  if (!out || !spec) {
    console.error("usage: node images/wp-e2e/test-zip.ts <out.zip> <members.json>");
    process.exit(2);
  }
  writeFileSync(out, makeZip(JSON.parse(readFileSync(spec, "utf8")) as Member[]));
}
