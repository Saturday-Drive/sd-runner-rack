/**
 * Reading a file that someone less trusted could have replaced.
 *
 * Root reads a few files that live where another account can write: the
 * machine key in /etc/sdrr-agent (owned by the locked sdrr-agent user, read
 * by root's `sdrr remove`), the status file in /run/sdrr-status (written by
 * the net side, read by `sdrr status`), and the agent's source while
 * enroll copies it. A plain readFileSync there follows a planted symlink
 * (root then reads, and may print, any file on the host) and blocks
 * forever on a planted FIFO.
 *
 * readRegularFileNoFollow opens with O_NOFOLLOW (a symlink as the last
 * component fails with ELOOP) and O_NONBLOCK (opening a FIFO doesn't wait
 * for a writer), then decides on fstat of THAT descriptor: only a regular
 * file is read, so there is no window between the check and the read.
 */

import { closeSync, constants as fsc, fstatSync, openSync, readFileSync } from "node:fs";

/** A regular file's bytes, with the mode and owner fstat reported for the same open descriptor. */
export interface RegularFile { data: Buffer; mode: number; uid: number }

/** Why a file wasn't read: a symlink, not a regular file, too big, or an open/read error (with its errno code). */
export class NotRegularFile extends Error {
  readonly reason: "symlink" | "not-regular" | "too-big" | "unreadable";
  constructor(reason: NotRegularFile["reason"], message: string) {
    super(message);
    this.reason = reason;
  }
}

/** Default cap: every file read this way is small (a key, a status, a source file). */
export const SAFE_READ_MAX_BYTES = 8 * 1024 * 1024;

export function readRegularFileNoFollow(abs: string, maxBytes = SAFE_READ_MAX_BYTES): RegularFile {
  let fd: number;
  try {
    fd = openSync(abs, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw new NotRegularFile("symlink", `${abs} is a symlink`);
    throw new NotRegularFile("unreadable", `can't read ${abs} (${code ?? String(e)})`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new NotRegularFile("not-regular", `${abs} isn't a regular file`);
    if (st.size > maxBytes) throw new NotRegularFile("too-big", `${abs} is ${st.size} bytes, more than the ${maxBytes} expected`);
    return { data: readFileSync(fd), mode: st.mode, uid: st.uid };
  } finally { closeSync(fd); }
}
