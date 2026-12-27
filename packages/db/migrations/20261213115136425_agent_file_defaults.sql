-- Migration: agent_file_defaults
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
-- mixed-version-safe: <why old code tolerates this change, or why it cannot still be running>
--   [ ] Any ALTER TYPE ... ADD VALUE needs:
-- enum-value-checked: <how you verified every env, including any faked baseline, has this value>

CREATE TABLE "kortix"."agent_file_defaults" (
	"project_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_name" text NOT NULL,
	"paths" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_file_defaults_project_id_user_id_agent_name_pk" PRIMARY KEY("project_id","user_id","agent_name"),
	CONSTRAINT "agent_file_defaults_paths_array" CHECK (jsonb_typeof("kortix"."agent_file_defaults"."paths") = 'array')
);
--> statement-breakpoint
ALTER TABLE "kortix"."agent_file_defaults" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."agent_file_defaults" ADD CONSTRAINT "agent_file_defaults_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- The workspace twin of project_id (learnings 2026-11-20): deferred NO ACTION, NOT VALID, then validated.
ALTER TABLE kortix.agent_file_defaults ADD CONSTRAINT agent_file_defaults_project_id_workspaces_fk
  FOREIGN KEY (project_id) REFERENCES kortix.workspaces(workspace_id)
  ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;
-- Safe: agent_file_defaults is created empty in this transaction.
-- squawk-ignore constraint-missing-not-valid
ALTER TABLE kortix.agent_file_defaults VALIDATE CONSTRAINT agent_file_defaults_project_id_workspaces_fk;
