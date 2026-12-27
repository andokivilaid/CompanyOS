-- Migration: one_tree_switches
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- One new, empty table: no existing table is changed apart from the two
-- foreign keys that point at kortix.projects and kortix.workspaces.

CREATE TABLE "kortix"."one_tree_switches" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"phase" text DEFAULT 'switching' NOT NULL,
	"base_version_id" text NOT NULL,
	"files" json NOT NULL,
	"lease_id" uuid NOT NULL,
	"lease_until" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "one_tree_switches_phase_check" CHECK ("kortix"."one_tree_switches"."phase" IN ('switching', 'settling'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."one_tree_switches" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."one_tree_switches" ADD CONSTRAINT "one_tree_switches_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- The workspace twin of the project key (learnings 2026-11-20): deferred, NOT VALID.
ALTER TABLE "kortix"."one_tree_switches" ADD CONSTRAINT "one_tree_switches_project_id_workspaces_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."workspaces"("workspace_id") ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;
