#!/usr/bin/env node
// The `sdrr` command's entry point (npx sdrr, node packages/cli/bin/sdrr.mjs).
// Plain JavaScript on purpose: the CLI itself is TypeScript, run directly by
// Node's built-in type stripping, and a Node without it can't even load a .ts
// file (ERR_UNKNOWN_FILE_EXTENSION, issue #20). Ubuntu's own nodejs package
// (22.22.1 on 26.04) is built without it, as is any Node older than 22.18.
// This shim says so in one line and exits 1, instead of a stack trace.
// ./setup.sh never needs it: it runs the CLI only with a Node it checked
// (node_problem in setup.sh) or the pinned one it installs.

const ts = process.features && process.features.typescript;
if (ts !== "strip" && ts !== "transform") {
  process.stderr.write(
    `sdrr: this Node (${process.version}, ${process.execPath}) can't run TypeScript ` +
    `(process.features.typescript is ${JSON.stringify(ts ?? null)}; Ubuntu's nodejs package is built without it). ` +
    "Run ./setup.sh node in this clone to install the pinned, verified Node 22 (or install Node 22.18+ from nodejs.org), then run it with that Node.\n",
  );
  process.exit(1);
}
const { runCli } = await import("../src/index.ts");
await runCli(process.argv.slice(2));
