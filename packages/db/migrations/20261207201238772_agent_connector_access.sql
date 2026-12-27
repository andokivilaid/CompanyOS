-- Migration: agent_connector_access
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- What an agent may do on a connector: one row per account it may use, with
-- the rule set that governs calls made as that account
-- (.agents/skills/learnings/work/kortix-surface/README.md, "Phase 9").
-- Additive only: the table is new and empty, so its indexes and FKs scan
-- nothing, and code from before this migration never reads it. The FKs to
-- projects, workspaces, connectors and connector_connections take a brief SHARE ROW
-- EXCLUSIVE lock on each (bounded by lock_timeout). RLS is on with no policy:
-- only the API (owner role) reads it.

CREATE TABLE "kortix"."agent_connector_access" (
	"access_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"agent_name" text NOT NULL,
	"connector_id" uuid NOT NULL,
	"connection_id" uuid,
	"policy_set" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"granted_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "kortix"."agent_connector_access" ADD CONSTRAINT "agent_connector_access_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- The R2a workspace twin (SQL-managed, as every table keyed by project_id has one).
ALTER TABLE "kortix"."agent_connector_access" ADD CONSTRAINT "agent_connector_access_project_id_workspaces_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."workspaces"("workspace_id") ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
ALTER TABLE "kortix"."agent_connector_access" ADD CONSTRAINT "agent_connector_access_connector_id_connectors_connector_id_fk" FOREIGN KEY ("connector_id") REFERENCES "kortix"."connectors"("connector_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."agent_connector_access" ADD CONSTRAINT "agent_connector_access_connection_fk" FOREIGN KEY ("connection_id") REFERENCES "kortix"."connector_connections"("connection_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_connector_access_account_uq" ON "kortix"."agent_connector_access" USING btree ("project_id","agent_name","connection_id") WHERE "kortix"."agent_connector_access"."connection_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_connector_access_no_account_uq" ON "kortix"."agent_connector_access" USING btree ("project_id","agent_name","connector_id") WHERE "kortix"."agent_connector_access"."connection_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_connector_access_default_uq" ON "kortix"."agent_connector_access" USING btree ("project_id","agent_name","connector_id") WHERE "kortix"."agent_connector_access"."is_default";--> statement-breakpoint
CREATE INDEX "agent_connector_access_connector_idx" ON "kortix"."agent_connector_access" USING btree ("connector_id");--> statement-breakpoint
CREATE INDEX "agent_connector_access_connection_idx" ON "kortix"."agent_connector_access" USING btree ("connection_id");--> statement-breakpoint
ALTER TABLE "kortix"."agent_connector_access" ENABLE ROW LEVEL SECURITY;
