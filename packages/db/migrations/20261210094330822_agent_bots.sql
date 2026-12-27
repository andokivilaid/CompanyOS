-- Migration: agent_bots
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

-- Bots v1 (flag `kortix_bot`): a Bot is a primary agent of kortix.yaml.
-- agent_profiles keeps what the platform holds per agent (Personal Bot owner,
-- Drive folder switch, capabilities); agent_chats is one person's chat with one
-- Bot; agent_chat_runs lists the sessions a chat owns. Additive only: three new,
-- empty tables, so their checks, indexes and FKs scan nothing, and code from
-- before this migration never reads them. The FKs to projects take a brief
-- SHARE ROW EXCLUSIVE lock (bounded by lock_timeout). RLS is on with no
-- policy: only the API (owner role) reads them, as for the v0 bot tables.

CREATE TABLE "kortix"."agent_chat_runs" (
	"run_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chat_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	"parent_session_id" text,
	"trigger" text NOT NULL,
	"requested_by_user_id" uuid,
	"title" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "agent_chat_runs_trigger_check" CHECK ("kortix"."agent_chat_runs"."trigger" in ('chat', 'child')),
	CONSTRAINT "agent_chat_runs_status_check" CHECK ("kortix"."agent_chat_runs"."status" in ('running', 'done', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."agent_chats" (
	"chat_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"agent_name" text NOT NULL,
	"user_id" uuid NOT NULL,
	"current_session_id" text,
	"generation" integer DEFAULT 0 NOT NULL,
	"last_read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "kortix"."agent_chats" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."agent_profiles" (
	"project_id" uuid NOT NULL,
	"agent_name" text NOT NULL,
	"owner_user_id" uuid,
	"drive_enabled" boolean DEFAULT true NOT NULL,
	"capabilities" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_profiles_project_id_agent_name_pk" PRIMARY KEY("project_id","agent_name")
);
--> statement-breakpoint
ALTER TABLE "kortix"."agent_profiles" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_runs" ADD CONSTRAINT "agent_chat_runs_chat_id_agent_chats_chat_id_fk" FOREIGN KEY ("chat_id") REFERENCES "kortix"."agent_chats"("chat_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chats" ADD CONSTRAINT "agent_chats_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."agent_profiles" ADD CONSTRAINT "agent_profiles_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_agent_chat_runs_session" ON "kortix"."agent_chat_runs" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "idx_agent_chat_runs_chat" ON "kortix"."agent_chat_runs" USING btree ("chat_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_agent_chat_runs_running" ON "kortix"."agent_chat_runs" USING btree ("created_at") WHERE "kortix"."agent_chat_runs"."status" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_agent_chats_person" ON "kortix"."agent_chats" USING btree ("project_id","agent_name","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_agent_chats_current_session" ON "kortix"."agent_chats" USING btree ("current_session_id") WHERE "kortix"."agent_chats"."current_session_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_agent_profiles_owner" ON "kortix"."agent_profiles" USING btree ("project_id","owner_user_id") WHERE "kortix"."agent_profiles"."owner_user_id" IS NOT NULL;