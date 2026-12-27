-- Migration: agent_file_defaults_all
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Decision AD84 (Drive-style Access Plan): a person may save "All your files"
-- as their default for an agent, and a missing row now means the rule's
-- default (none of their files; all of them for My Kortix). A saved "all" is
-- stored as paths NULL. Expand only: the column accepts NULL and the check
-- accepts NULL or an array; no row changes.
-- mixed-version-safe: old code writes only arrays, and reads a NULL paths as [] (none of the files: narrower, never wider); the relaxed check accepts every existing row.

ALTER TABLE "kortix"."agent_file_defaults" DROP CONSTRAINT "agent_file_defaults_paths_array";--> statement-breakpoint
-- Deliberate (mixed-version-safe above): old code reads a NULL paths as none of the files.
-- squawk-ignore ban-drop-not-null
ALTER TABLE "kortix"."agent_file_defaults" ALTER COLUMN "paths" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "kortix"."agent_file_defaults" ADD CONSTRAINT "agent_file_defaults_paths_array" CHECK ("kortix"."agent_file_defaults"."paths" is null or jsonb_typeof("kortix"."agent_file_defaults"."paths") = 'array') NOT VALID;
