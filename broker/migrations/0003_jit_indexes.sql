-- #40 B5: the jit table is pruned by the cron (closed rows past
-- LIMITS.jitRetentionMs, broker/src/app.ts), and per-machine history queries
-- (jitsInWindow) use an index instead of a table scan.
-- Append-only: 0001 and 0002 are applied and never edited for schema.
-- Apply with: wrangler d1 migrations apply sdrr-broker --remote  (a person does that; docs/MANUAL-CHECKLIST.md)
CREATE INDEX jit_machine_created ON jit (machine_id, created_at);
CREATE INDEX jit_closed_at ON jit (closed_at) WHERE state = 'closed';
