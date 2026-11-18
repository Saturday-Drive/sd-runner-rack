/**
 * Human output for `sdrr scan`: one block per machine, with the command to
 * run on that machine next to it (INSTALL "3. Find candidate machines").
 *
 * Everything printed that came from the network (names) was already reduced
 * to hostname characters by cleanName(), so no device on the LAN can put
 * terminal control sequences on the person's screen.
 */

import type { Assessed, PortState, ScanReport } from "./types.ts";

const LOOKS_LIKE: Record<Assessed["verdict"], string> = {
  router: "router",
  ssh: "Linux/macOS (SSH)",
  windows: "Windows (RDP)",
  "file-share": "file share (SMB)",
  unknown: "unknown",
};

function port(s: PortState | undefined): string {
  return s === "open" ? "open" : s === "closed" ? "closed" : s ? "-" : " ";
}

export function formatReport(r: ScanReport): string {
  const out: string[] = [];
  const shown = r.candidates;
  out.push(`sdrr scan: ${shown.length} device${shown.length === 1 ? "" : "s"} found in ${(r.duration_ms / 1000).toFixed(1)} s (report only: nothing was logged in to or changed)`);
  out.push("");
  if (shown.length) {
    const rows = shown.map((c) => [c.address, c.hostname ?? "", c.mac ?? "", port(c.ports.ssh), port(c.ports.smb), port(c.ports.rdp), LOOKS_LIKE[c.verdict]]);
    const head = ["ADDRESS", "NAME", "MAC", "SSH", "SMB", "RDP", "LOOKS LIKE"];
    const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
    const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
    out.push(line(head));
    shown.forEach((c, i) => {
      out.push(line(rows[i]!));
      out.push(`  -> ${c.next}`);
    });
    out.push("");
  }
  for (const [name, m] of Object.entries(r.methods)) {
    out.push(`${name}: ${m.ran ? `${m.found} found, ${m.note}` : m.note}`);
  }
  for (const w of r.warnings) {
    out.push(`warning: ${w.message}${w.fix ? `\n  fix: ${w.fix}` : ""}`);
  }
  out.push("");
  out.push("Enrolling happens on the machine itself: scan never logs in to anything. Use a spare machine, never a daily laptop (INSTALL.md).");
  return out.join("\n");
}
