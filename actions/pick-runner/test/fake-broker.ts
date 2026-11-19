/**
 * A fake broker + fake GitHub OIDC token endpoint for test-pick-runner.sh,
 * over real HTTPS (a throwaway self-signed cert the test makes with
 * openssl), so pick.sh runs its real curl calls with --proto =https.
 *
 *   node fake-broker.ts <cert.pem> <key.pem> <port file> <log file>
 *
 * Listens on 127.0.0.1, a random port (written to <port file>). Behaviour is
 * read per request from <log file>.mode (one word), so one server serves
 * every case:
 *   idle | none | wrong-labels | malformed | float | negative | 401 | 503 |
 *   redirect | timeout | token-500 | token-bad | big
 * Each request is appended to <log file> as one JSON line (path, query,
 * authorization header), so the test can assert what pick.sh sent.
 */

import { createServer } from "node:https";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const [cert, key, portFile, logFile] = process.argv.slice(2);
if (!cert || !key || !portFile || !logFile) throw new Error("usage: fake-broker.ts <cert> <key> <port file> <log file>");

/** A JWT-shaped token (header.payload.signature); the fake broker only checks it's the one it handed out. */
const OIDC = "eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJzZHJyLWJyb2tlciJ9.c2lnbmF0dXJl";

const server = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => {
  const url = new URL(req.url ?? "/", "https://127.0.0.1");
  appendFileSync(logFile, JSON.stringify({
    path: url.pathname, query: url.search, labels: url.searchParams.get("labels"),
    audience: url.searchParams.get("audience"), authorization: req.headers["authorization"] ?? null,
  }) + "\n");
  let mode = "idle";
  try { mode = readFileSync(`${logFile}.mode`, "utf8").trim(); } catch { /* default */ }
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };

  if (url.pathname === "/oidc") {
    if (req.headers["authorization"] !== "Bearer request-token-1") return json(401, { message: "bad request token" });
    if (mode === "token-500") return json(500, { message: "down" });
    if (mode === "token-bad") return json(200, { value: "not a jwt; rm -rf /" });
    return json(200, { count: 1, value: OIDC });
  }
  if (url.pathname === "/capacity-elsewhere") return json(200, { labels: (url.searchParams.get("labels") ?? "").split(","), idle: 7 });
  if (url.pathname !== "/capacity") return json(404, { error: "not_found" });
  if (req.headers["authorization"] !== `Bearer ${OIDC}`) return json(401, { error: "unauthorized" });
  const labels = (url.searchParams.get("labels") ?? "").split(",");
  switch (mode) {
    case "idle": return json(200, { labels, idle: 2 });
    case "none": return json(200, { labels, idle: 0 });
    case "wrong-labels": return json(200, { labels: ["self-hosted", "sd-rack"], idle: 5 });
    case "malformed": return json(200, "{ idle: 3, ");
    case "float": return json(200, { labels, idle: 1.5 });
    case "negative": return json(200, { labels, idle: -1 });
    case "string-idle": return json(200, { labels, idle: "3" });
    case "401": return json(401, { error: "unauthorized" });
    case "503": return json(503, { error: "not_configured" });
    // To this same server, whose /capacity-elsewhere says "idle": following it would pick the rack.
    case "redirect": res.writeHead(302, { location: `https://${req.headers["host"]}/capacity-elsewhere?labels=${encodeURIComponent(labels.join(","))}` }); return res.end();
    case "timeout": setTimeout(() => json(200, { labels, idle: 9 }), 5000); return;
    case "big": return json(200, JSON.stringify({ labels, idle: 1, pad: "x".repeat(200_000) }));
    default: return json(500, { error: `unknown mode ${mode}` });
  }
});

server.listen(0, "127.0.0.1", () => {
  const a = server.address();
  if (a && typeof a === "object") writeFileSync(portFile, String(a.port));
});
