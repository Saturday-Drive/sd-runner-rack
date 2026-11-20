/**
 * Refuse to deploy a broker/wrangler.toml that still holds a REPLACE_WITH_
 * placeholder (src/config-check.ts). Run by wrangler itself before it
 * bundles (`[build] command` in wrangler.toml), and by hand first
 * (docs/MANUAL-CHECKLIST.md step 4.4):
 *
 *   node check-deploy.ts [path/to/wrangler.toml]     (from broker/)
 *
 * Exit 0: no placeholder. Exit 1: lists each setting still to fill in.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { wranglerPlaceholders } from "./src/config-check.ts";

const file = process.argv[2] ?? fileURLToPath(new URL("./wrangler.toml", import.meta.url));
let text: string;
try { text = readFileSync(file, "utf8"); } catch (e) {
  process.stderr.write(`check-deploy: can't read ${file}: ${(e as Error).message}\n`);
  process.exit(1);
}
const left = wranglerPlaceholders(text);
if (left.length) {
  process.stderr.write(
    `check-deploy: refusing to deploy: ${file} still has placeholders for ${left.join(", ")}.\n`
    + "  Fill them in by reviewed PR (docs/MANUAL-CHECKLIST.md step 4.1), then deploy from main.\n",
  );
  process.exit(1);
}
process.stdout.write(`check-deploy: ${file} has no placeholders.\n`);
