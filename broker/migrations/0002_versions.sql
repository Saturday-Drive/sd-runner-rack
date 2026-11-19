-- PR #8: one rack configuration across every runner (ARCHITECTURE "One rack configuration").
-- What each machine last reported in its heartbeat. NULL = never reported
-- (an agent from before this check): /jit treats that machine as outdated.
-- Apply with: wrangler d1 migrations apply sdrr-broker --remote  (a person does that; docs/MANUAL-CHECKLIST.md)
ALTER TABLE machines ADD COLUMN agent_version TEXT;
ALTER TABLE machines ADD COLUMN agent_commit TEXT;
ALTER TABLE machines ADD COLUMN rack_config_hash TEXT;
