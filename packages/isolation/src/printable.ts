/**
 * Text that came from a job, made safe to print on a terminal or store.
 *
 * Ported from bench/lib/util.ts (reviewed there). Terminal escape sequences
 * (CSI `ESC [ ...`, OSC `ESC ] ... BEL|ST`, any other `ESC x`) and every
 * control character except newline and tab (C0, DEL, C1) are removed, then
 * the result is capped at `max` characters, keeping the END (log tails are
 * read from the bottom).
 *
 * Why: the agent runs as root, and some text it logs or uploads comes from a
 * job (runner diag lines, container log tails, file names in scratch). A job
 * could otherwise write the owner's clipboard (OSC 52), retitle the terminal,
 * or hide lines with cursor moves when someone reads `journalctl`.
 */
export function printable(s: unknown, max = Infinity): string {
  const clean = String(s ?? "")
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g, "") // OSC ... BEL / ST (or to the end)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]?/g, "") // CSI ... final byte
    .replace(/\x1b[\s\S]?/g, "") // any other ESC x
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""); // C0 (but \t \n), DEL, C1
  return clean.length > max ? clean.slice(clean.length - max) : clean;
}
