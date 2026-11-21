-- sd-runner-rack broker schema (D1 / SQLite). ARCHITECTURE "State".
-- Apply with: wrangler d1 migrations apply sdrr-broker --remote  (a person does that; see docs/MANUAL-CHECKLIST.md)
-- Times are ISO-8601 UTC strings unless the column name ends in _ms (epoch milliseconds).

-- Machines: one row per enrolled machine. Never deleted (revoked is terminal and keeps the audit trail).
CREATE TABLE machines (
  id              TEXT PRIMARY KEY CHECK (length(id) = 10),
  public_key      TEXT NOT NULL UNIQUE,           -- raw Ed25519, base64url
  owner           TEXT NOT NULL,                  -- GitHub login that enrolled it
  facts_json      TEXT NOT NULL,                  -- HardwareFacts at enrollment (+ flavor updates)
  labels_json     TEXT NOT NULL,                  -- derived by the broker (deriveLabels): the machine never sends labels, but the img-* flavor labels follow the flavors its heartbeat reports (accepted risk, THREAT-MODEL; comment corrected in #40 S7, wrangler tracks migrations by file name only)
  runtime         TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'unhealthy', 'revoked')),
  enrolled_at     TEXT NOT NULL,
  approved_by     TEXT,
  approved_at     TEXT,
  revoked_at      TEXT,
  last_seen       TEXT,
  health_detail   TEXT NOT NULL DEFAULT '',
  runner_version  TEXT,
  next_runner_n   INTEGER NOT NULL DEFAULT 1,
  owner_checked_at TEXT,                          -- last daily check that the owner is still an org member
  owner_left_at   TEXT                            -- set when the owner left the org: no JIT configs, ever, until re-enrolled
);
CREATE INDEX machines_pending ON machines (status, enrolled_at);

-- Enrollments in progress: /enroll/start creates one, /enroll/finish consumes it.
CREATE TABLE enrollments (
  id          TEXT PRIMARY KEY,
  machine_id  TEXT NOT NULL UNIQUE,
  public_key  TEXT NOT NULL,
  facts_json  TEXT NOT NULL,
  runtime     TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  finished    INTEGER NOT NULL DEFAULT 0
);

-- JIT runners the broker minted. At most one OPEN per (machine, slot): the
-- unique partial index enforces it even under concurrent requests.
CREATE TABLE jit (
  runner_name  TEXT PRIMARY KEY,
  machine_id   TEXT NOT NULL REFERENCES machines(id),
  slot         INTEGER NOT NULL CHECK (slot BETWEEN 0 AND 15),
  runner_id    INTEGER,                           -- GitHub's id, once created
  created_at   TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('open', 'closed')),
  closed_at    TEXT,
  close_reason TEXT
);
CREATE UNIQUE INDEX jit_one_open_per_slot ON jit (machine_id, slot) WHERE state = 'open';
CREATE INDEX jit_open ON jit (state) WHERE state = 'open';

-- Replay protection for signed machine requests (NonceStore).
CREATE TABLE nonces (
  machine_id     TEXT NOT NULL,
  nonce          TEXT NOT NULL,
  expires_at_ms  INTEGER NOT NULL,
  PRIMARY KEY (machine_id, nonce)
);
CREATE INDEX nonces_expiry ON nonces (expires_at_ms);

-- Fixed-window rate limits (per machine, per client IP, per repository).
CREATE TABLE rate_limits (
  key              TEXT PRIMARY KEY,
  window_start_ms  INTEGER NOT NULL,
  count            INTEGER NOT NULL
);
CREATE INDEX rate_limits_window ON rate_limits (window_start_ms);

-- Small key/value state: the watchdog verdict, last EOL check, alert de-duplication.
CREATE TABLE state (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

-- Uploaded runner logs (bytes live in R2), kept 14 days. The row is
-- inserted (complete = 0) BEFORE the R2 write: the primary key makes the
-- first upload for a runner the only one that may write its object, so two
-- concurrent uploads can't overwrite each other. complete = 1 once stored.
CREATE TABLE logs (
  runner_name  TEXT PRIMARY KEY,
  machine_id   TEXT NOT NULL,
  r2_key       TEXT NOT NULL,
  bytes        INTEGER NOT NULL,
  stored_at    TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  complete     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX logs_expiry ON logs (expires_at);

-- Audit log of every enroll, approve, jit, revoke and watchdog event. Append-only from the code's side.
CREATE TABLE audit (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  event       TEXT NOT NULL,
  actor       TEXT NOT NULL,                      -- "machine:<id>", "user:<login>", "watchdog", "system"
  machine_id  TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_at ON audit (at);
