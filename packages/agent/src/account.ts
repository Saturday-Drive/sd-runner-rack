/**
 * The locked system user the net process runs as (`sdrr-agent`,
 * docs/ARCHITECTURE.md "Trust boundaries"), read from /etc/passwd,
 * /etc/group and /etc/shadow as plain text, so every check is testable and
 * nothing depends on NSS answers.
 *
 * What makes the account acceptable (accountProblems), all of it:
 *   - a system uid and gid (1..999: Ubuntu's SYS_UID_MAX), never root, and
 *     never a job uid (jobs are 61000/61001 inside their containers);
 *   - its own group of the same name, which has NO other members (the
 *     group is what may open the agent socket and read the log spool);
 *   - no login shell (/usr/sbin/nologin or /bin/false);
 *   - no usable password (locked: "!" or "*" in /etc/shadow);
 *   - a home it can't write to (/nonexistent, or missing).
 */

import { NET_USER } from "@sdrr/shared";

export interface Account { name: string; uid: number; gid: number; home: string; shell: string }

/** Ubuntu's SYS_UID_MAX / SYS_GID_MAX (login.defs). */
export const SYSTEM_ID_MAX = 999;
export const NOLOGIN_SHELLS = ["/usr/sbin/nologin", "/sbin/nologin", "/bin/false", "/usr/bin/false"] as const;

/** One /etc/passwd entry by name (null if absent). */
export function passwdEntry(passwd: string, name: string): Account | null {
  for (const line of passwd.split("\n")) {
    const f = line.split(":");
    if (f.length !== 7 || f[0] !== name) continue;
    const uid = Number(f[2]), gid = Number(f[3]);
    if (!/^\d+$/.test(f[2]!) || !/^\d+$/.test(f[3]!)) return null;
    return { name, uid, gid, home: f[5]!, shell: f[6]! };
  }
  return null;
}

/** One /etc/group entry by name: its gid and listed members (null if absent). */
export function groupEntry(group: string, name: string): { gid: number; members: string[] } | null {
  for (const line of group.split("\n")) {
    const f = line.split(":");
    if (f.length !== 4 || f[0] !== name || !/^\d+$/.test(f[2]!)) continue;
    return { gid: Number(f[2]), members: f[3]!.split(",").map((s) => s.trim()).filter(Boolean) };
  }
  return null;
}

/** The password field from /etc/shadow (null if the user has no entry). */
export function shadowPassword(shadow: string, name: string): string | null {
  for (const line of shadow.split("\n")) {
    const f = line.split(":");
    if (f[0] === name && f.length >= 2) return f[1]!;
  }
  return null;
}

/**
 * Why the account isn't the locked system user the net process may run as
 * ([] = it is). `shadow` null = couldn't be read: that is a problem too
 * (fail closed: the password can't be shown to be locked).
 */
export function accountProblems(t: { passwd: string; group: string; shadow: string | null }, name: string = NET_USER): string[] {
  const a = passwdEntry(t.passwd, name);
  if (!a) return [`there is no user ${name}`];
  const p: string[] = [];
  if (a.uid === 0 || a.gid === 0) p.push(`${name} is root (uid ${a.uid}, gid ${a.gid})`);
  if (a.uid < 1 || a.uid > SYSTEM_ID_MAX) p.push(`${name} has uid ${a.uid}: not a system account (1..${SYSTEM_ID_MAX})`);
  if (a.gid < 1 || a.gid > SYSTEM_ID_MAX) p.push(`${name} has gid ${a.gid}: not a system group (1..${SYSTEM_ID_MAX})`);
  if (!(NOLOGIN_SHELLS as readonly string[]).includes(a.shell)) p.push(`${name} has the login shell ${a.shell}: it must be /usr/sbin/nologin`);
  if (a.home !== "/nonexistent" && a.home !== "/") p.push(`${name} has the home ${a.home}: it must be /nonexistent`);
  const g = groupEntry(t.group, name);
  if (!g) p.push(`there is no group ${name}`);
  else {
    if (g.gid !== a.gid) p.push(`${name}'s primary group isn't the ${name} group`);
    if (g.members.some((m) => m !== name)) p.push(`the ${name} group has other members (${g.members.filter((m) => m !== name).join(", ")}): only ${name} may open the agent socket`);
  }
  // Another account whose PRIMARY group is this one would be a member too.
  for (const line of t.passwd.split("\n")) {
    const f = line.split(":");
    if (f.length === 7 && f[0] !== name && g && Number(f[3]) === g.gid && /^\d+$/.test(f[3]!)) p.push(`user ${f[0]} has the ${name} group as its primary group`);
  }
  if (t.shadow === null) p.push(`can't read /etc/shadow to check that ${name}'s password is locked`);
  else {
    const pw = shadowPassword(t.shadow, name);
    if (pw === null) p.push(`${name} has no /etc/shadow entry`);
    else if (!(pw.startsWith("!") || pw === "*")) p.push(`${name} has a usable password: it must be locked`);
  }
  return p;
}
