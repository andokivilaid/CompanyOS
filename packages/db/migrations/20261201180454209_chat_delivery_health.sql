-- Migration: chat_delivery_health
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Channel delivery health: one row per channel install (a Slack team, an
-- email inbox, a bot) with the outcome of its last message and the open
-- failure streak. Additive: the table is new and empty, so its FK scans
-- nothing; the FK takes a brief SHARE ROW EXCLUSIVE lock on projects (bounded
-- by lock_timeout). RLS is on with no policy: only the API reads it, as for
-- the other chat tables.
--
-- The notification kind check widens by `channel_failed` and
-- `channel_recovered`.
-- mixed-version-safe: the new check admits every kind the old check admitted; old code never writes the new kinds.

CREATE TABLE "kortix"."chat_delivery_health" (
	"project_id" uuid NOT NULL,
	"platform" varchar(32) NOT NULL,
	"workspace_id" varchar(128) NOT NULL,
	"failing_since" timestamp with time zone,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"last_failure_at" timestamp with time zone,
	"last_failure_code" varchar(128),
	"last_failure_message" text,
	"last_success_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chat_delivery_health_project_id_platform_workspace_id_pk" PRIMARY KEY("project_id","platform","workspace_id")
);
--> statement-breakpoint
ALTER TABLE "kortix"."notifications" DROP CONSTRAINT "notifications_kind";--> statement-breakpoint
ALTER TABLE "kortix"."chat_delivery_health" ADD CONSTRAINT "chat_delivery_health_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."notifications" ADD CONSTRAINT "notifications_kind" CHECK ("kortix"."notifications"."kind" IN ('turn_done', 'turn_error', 'question', 'permission', 'shared', 'automation_failed', 'automation_recovered', 'capture_device_down', 'capture_device_recovered', 'mention', 'message', 'artifact_comment', 'channel_failed', 'channel_recovered')) NOT VALID;
-- Existing rows already satisfy the looser check; it binds every new row, so no VALIDATE scan runs.
--> statement-breakpoint
ALTER TABLE "kortix"."chat_delivery_health" ENABLE ROW LEVEL SECURITY;