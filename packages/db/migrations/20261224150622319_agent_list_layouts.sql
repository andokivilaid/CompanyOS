-- Migration: agent_list_layouts
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- One new, empty table: no existing table is changed apart from the two
-- foreign keys that point at kortix.projects and kortix.workspaces.

CREATE TABLE "kortix"."agent_list_layouts" (
	"project_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"layout" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_list_layouts_project_id_user_id_pk" PRIMARY KEY("project_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "kortix"."agent_list_layouts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."agent_list_layouts" ADD CONSTRAINT "agent_list_layouts_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- The workspace twin of the project key (learnings 2026-11-20): deferred, NOT VALID.
ALTER TABLE "kortix"."agent_list_layouts" ADD CONSTRAINT "agent_list_layouts_project_id_workspaces_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."workspaces"("workspace_id") ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;
