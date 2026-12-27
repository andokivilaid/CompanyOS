-- Migration: repo_sync
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- New, empty tables only: no existing table is changed apart from the two
-- foreign keys that point at kortix.projects and kortix.workspaces.

CREATE TABLE "kortix"."repo_sync_conflicts" (
	"conflict_id" uuid PRIMARY KEY DEFAULT kortix.uuid_v7() NOT NULL,
	"link_id" uuid NOT NULL,
	"path" text NOT NULL,
	"side" text NOT NULL,
	"winner" text NOT NULL,
	"reason" text NOT NULL,
	"commit_sha" text,
	"version_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repo_sync_conflicts_winner_check" CHECK ("kortix"."repo_sync_conflicts"."winner" IN ('github', 'kortix')),
	CONSTRAINT "repo_sync_conflicts_reason_check" CHECK ("kortix"."repo_sync_conflicts"."reason" IN ('newer', 'edit_kept', 'invalid'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."repo_sync_conflicts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."repo_sync_files" (
	"link_id" uuid NOT NULL,
	"path" text NOT NULL,
	"side" text NOT NULL,
	"oid" text,
	"mode" text,
	"stamp" text,
	"hold_reason" text,
	"hold_key" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repo_sync_files_link_id_path_pk" PRIMARY KEY("link_id","path"),
	CONSTRAINT "repo_sync_files_side_check" CHECK ("kortix"."repo_sync_files"."side" IN ('config', 'folder'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."repo_sync_files" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."repo_sync_links" (
	"link_id" uuid PRIMARY KEY DEFAULT kortix.uuid_v7() NOT NULL,
	"project_id" uuid NOT NULL,
	"target" text DEFAULT 'workspace' NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"enabled_by" uuid,
	"enabled_at" timestamp with time zone,
	"remote_key" text,
	"commit_sha" text,
	"config_version_id" text,
	"seen_commit_sha" text,
	"seen_version_id" text,
	"seen_folder_token" text,
	"pending" boolean DEFAULT true NOT NULL,
	"folder_digest" text,
	"folder_since" timestamp with time zone,
	"folder_changed_at" timestamp with time zone,
	"status" text DEFAULT 'new' NOT NULL,
	"last_error_code" text,
	"last_error_message" text,
	"last_error_paths" jsonb,
	"deletes" jsonb,
	"deletes_confirmed" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"lease_id" uuid,
	"lease_until" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	"last_synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repo_sync_links_target_check" CHECK ("kortix"."repo_sync_links"."target" IN ('workspace')),
	CONSTRAINT "repo_sync_links_status_check" CHECK ("kortix"."repo_sync_links"."status" IN ('new', 'ok', 'retrying', 'blocked'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."repo_sync_links" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."repo_sync_conflicts" ADD CONSTRAINT "repo_sync_conflicts_link_id_repo_sync_links_link_id_fk" FOREIGN KEY ("link_id") REFERENCES "kortix"."repo_sync_links"("link_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."repo_sync_files" ADD CONSTRAINT "repo_sync_files_link_id_repo_sync_links_link_id_fk" FOREIGN KEY ("link_id") REFERENCES "kortix"."repo_sync_links"("link_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."repo_sync_links" ADD CONSTRAINT "repo_sync_links_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_repo_sync_conflicts_link" ON "kortix"."repo_sync_conflicts" USING btree ("link_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_repo_sync_files_holds" ON "kortix"."repo_sync_files" USING btree ("link_id","hold_reason") WHERE "kortix"."repo_sync_files"."hold_reason" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_repo_sync_links_project_target" ON "kortix"."repo_sync_links" USING btree ("project_id","target");--> statement-breakpoint
CREATE INDEX "idx_repo_sync_links_due" ON "kortix"."repo_sync_links" USING btree ("last_checked_at") WHERE "kortix"."repo_sync_links"."enabled";--> statement-breakpoint
-- The workspace twin of the project key (learnings 2026-11-20): deferred, NOT VALID.
ALTER TABLE "kortix"."repo_sync_links" ADD CONSTRAINT "repo_sync_links_project_id_workspaces_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."workspaces"("workspace_id") ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;
