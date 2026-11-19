/**
 * A minimal ustar writer: regular files only, flat names, mode 0644, owner
 * 0/0, a fixed mtime. Enough for "gzip of a tar of _diag" (the broker's
 * /logs contract) without spawning `tar` or adding a dependency, and the
 * archive can never carry a symlink, device or setuid bit.
 */

import { gzipSync } from "node:zlib";

const BLOCK = 512;

function octal(n: number, width: number): string {
  return `${n.toString(8).padStart(width - 1, "0")}\0`;
}

function header(name: string, size: number, mtime: number): Buffer {
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(name)) throw new Error(`tar: unsupported name ${JSON.stringify(name)}`);
  const h = Buffer.alloc(BLOCK, 0);
  h.write(name, 0, 100, "ascii");
  h.write(octal(0o644, 8), 100, "ascii");
  h.write(octal(0, 8), 108, "ascii");     // uid
  h.write(octal(0, 8), 116, "ascii");     // gid
  h.write(octal(size, 12), 124, "ascii");
  h.write(octal(mtime, 12), 136, "ascii");
  h.write("        ", 148, "ascii");       // checksum placeholder (8 spaces)
  h.write("0", 156, "ascii");              // typeflag: regular file
  h.write("ustar\0", 257, "ascii");
  h.write("00", 263, "ascii");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return h;
}

export interface TarFile { name: string; data: Buffer }

/** A .tar (uncompressed) of `files`. */
export function tar(files: TarFile[], mtime = 0): Buffer {
  const parts: Buffer[] = [];
  for (const f of files) {
    parts.push(header(f.name, f.data.length, mtime), f.data);
    const pad = (BLOCK - (f.data.length % BLOCK)) % BLOCK;
    if (pad) parts.push(Buffer.alloc(pad, 0));
  }
  parts.push(Buffer.alloc(BLOCK * 2, 0)); // end of archive
  return Buffer.concat(parts);
}

export function tarGz(files: TarFile[], mtime = 0): Buffer {
  return gzipSync(tar(files, mtime), { level: 6 });
}
