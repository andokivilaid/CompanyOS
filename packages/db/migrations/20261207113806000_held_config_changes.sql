-- Migration: held_config_changes
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- The files of a held change (Config Volume Plan P4.4): an agent's config
-- change that waits for a person as change request `cr_id`, one row per path
-- (bytes and mode; a null content is a remove) and the config version its
-- write read (`base`, which the merge checks the path against). Expand-only:
-- the table is new and empty, so its foreign key scans nothing; it takes a
-- brief SHARE ROW EXCLUSIVE lock on change_requests, bounded by lock_timeout.
-- RLS is on with no policy: only the API reads it. No backfill: a held change
-- writes its rows. Rollback: a forward migration that drops the table (the
-- requests stay; an open held request then merges nothing and a person
-- closes it).

CREATE TABLE "kortix"."config_held_files" (
	"cr_id" uuid NOT NULL,
	"path" text NOT NULL,
	"content" "bytea",
	"mode" integer,
	"base" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "config_held_files_cr_id_path_pk" PRIMARY KEY("cr_id","path"),
	CONSTRAINT "config_held_files_mode_check" CHECK ("kortix"."config_held_files"."mode" is null or "kortix"."config_held_files"."mode" in (420, 493)),
	CONSTRAINT "config_held_files_remove_check" CHECK ("kortix"."config_held_files"."content" is not null or "kortix"."config_held_files"."mode" is null)
);
--> statement-breakpoint
ALTER TABLE "kortix"."config_held_files" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."config_held_files" ADD CONSTRAINT "config_held_files_cr_id_change_requests_cr_id_fk" FOREIGN KEY ("cr_id") REFERENCES "kortix"."change_requests"("cr_id") ON DELETE cascade ON UPDATE no action;