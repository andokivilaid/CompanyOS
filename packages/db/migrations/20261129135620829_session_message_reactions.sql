-- Migration: session_message_reactions
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- A person's emoji reaction on a channel thread message (flag `channels`).
-- Additive only: the table is new and empty, so its checks, indexes and FKs
-- scan nothing, and code from before this migration never reads it. The FKs
-- to projects and project_sessions take a brief SHARE ROW EXCLUSIVE lock on
-- each (bounded by lock_timeout). RLS is on with no policy: only the API
-- (owner role) reads it, as for the other channel tables.

CREATE TABLE "kortix"."session_message_reactions" (
	"reaction_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	"message_key" text NOT NULL,
	"user_id" uuid NOT NULL,
	"emoji" text NOT NULL,
	"question_id" uuid,
	"option_label" text,
	"context_delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "session_message_reactions_message_key_check" CHECK (char_length("kortix"."session_message_reactions"."message_key") between 1 and 128),
	CONSTRAINT "session_message_reactions_emoji_check" CHECK (char_length("kortix"."session_message_reactions"."emoji") between 1 and 32)
);
--> statement-breakpoint
ALTER TABLE "kortix"."session_message_reactions" ADD CONSTRAINT "session_message_reactions_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."session_message_reactions" ADD CONSTRAINT "session_message_reactions_session_id_project_sessions_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "kortix"."project_sessions"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "session_message_reactions_uniq" ON "kortix"."session_message_reactions" USING btree ("session_id","message_key","user_id","emoji");--> statement-breakpoint
CREATE INDEX "idx_session_message_reactions_project" ON "kortix"."session_message_reactions" USING btree ("project_id","created_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "kortix"."session_message_reactions" ENABLE ROW LEVEL SECURITY;
