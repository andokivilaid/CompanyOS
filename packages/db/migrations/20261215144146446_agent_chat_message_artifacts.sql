-- Migration: agent_chat_message_artifacts
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- REVIEW THE GENERATED SQL BELOW. drizzle-kit writes it from the diff between
-- kortix.ts and the snapshot; it knows the target shape, not how to reach it
-- without downtime. Check the same list `migrate:create` prints:
--   [ ] Bare NOT NULL added to an existing populated table (needs a backfill first).
--   [ ] Plain CREATE INDEX / DROP INDEX on an EXISTING table -- move it to
--       `pnpm migrate:create <slug> --concurrent`; it blocks writes here.
--   [ ] New FK/constraint on an existing table -- add NOT VALID, VALIDATE after.
--   [ ] A DROP/RENAME/ALTER ... TYPE the generator proposed from a STALE
--       snapshot. Delete anything already applied by an earlier migration.
--   [ ] Any DROP/RENAME/ALTER ... TYPE/DROP NOT NULL needs the enforced line:
-- mixed-version-safe: expand only. Old code never names the new column: its inserts take the default '[]' and its selects list their own columns, so it neither writes nor reads it. A message an old replica stores carries no artifacts, which new code reads as none.
--   [ ] Any ALTER TYPE ... ADD VALUE needs:
-- enum-value-checked: <how you verified every env, including any faked baseline, has this value>

-- Artifacts on chat replies (packages/api-contract/src/bots.ts, BotMessage.artifacts):
-- a message stores [{ artifact_id }]; the API adds each one's URL on read.
-- A constant default: metadata-only on PG >= 11, no table rewrite and no scan.

ALTER TABLE "kortix"."agent_chat_messages" ADD COLUMN "artifacts" jsonb DEFAULT '[]'::jsonb NOT NULL;