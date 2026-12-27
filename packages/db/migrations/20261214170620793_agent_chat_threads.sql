-- Migration: agent_chat_threads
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
-- mixed-version-safe: both checks only widen (add 'notice' and 'thread'); code from before this migration never writes either value, and the new code writes them only after this migration runs (migrations land before the rollout). The new columns are nullable and old code never reads them.
--   [ ] Any ALTER TYPE ... ADD VALUE needs:

-- Decoupled Agent chat (.agents/skills/kortix-bot/references/decoupled-chat.md):
-- a message belongs to a thread (its root message), and a `thread` run is the
-- worker session of one thread. Indexes: the next migration (concurrent).
ALTER TABLE "kortix"."agent_chat_messages" ADD COLUMN "thread_root_id" uuid;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_runs" ADD COLUMN "thread_root_id" uuid;--> statement-breakpoint
-- The checks swap NOT VALID, so nothing is scanned while ACCESS EXCLUSIVE is
-- held; a later migration validates them. Every existing row passes.
ALTER TABLE "kortix"."agent_chat_messages" DROP CONSTRAINT "agent_chat_messages_source_check";--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_messages" ADD CONSTRAINT "agent_chat_messages_source_check" CHECK ("kortix"."agent_chat_messages"."source" in ('person', 'cli', 'auto', 'notice')) NOT VALID;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_runs" DROP CONSTRAINT "agent_chat_runs_trigger_check";--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_runs" ADD CONSTRAINT "agent_chat_runs_trigger_check" CHECK ("kortix"."agent_chat_runs"."trigger" in ('chat', 'child', 'thread')) NOT VALID;
