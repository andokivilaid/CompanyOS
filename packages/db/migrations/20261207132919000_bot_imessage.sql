-- Migration: bot_imessage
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

CREATE TABLE "kortix"."bot_handle_throttle" (
	"platform" text NOT NULL,
	"line_id" text NOT NULL,
	"handle" text NOT NULL,
	"kind" text NOT NULL,
	"window_started_at" timestamp with time zone NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"blocked_until" timestamp with time zone,
	CONSTRAINT "bot_handle_throttle_platform_line_id_handle_kind_pk" PRIMARY KEY("platform","line_id","handle","kind"),
	CONSTRAINT "bot_handle_throttle_kind_check" CHECK ("kortix"."bot_handle_throttle"."kind" in ('pair_fail', 'unknown_reply'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."bot_handle_throttle" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."bot_handles" (
	"platform" text NOT NULL,
	"line_id" text NOT NULL,
	"handle" text NOT NULL,
	"bot_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_message_at" timestamp with time zone,
	"pending_prompt_key" text,
	"pending_session_id" text,
	"pending_since" timestamp with time zone,
	"switch_offered_at" timestamp with time zone,
	CONSTRAINT "bot_handles_platform_line_id_handle_pk" PRIMARY KEY("platform","line_id","handle"),
	CONSTRAINT "bot_handles_platform_check" CHECK ("kortix"."bot_handles"."platform" in ('imessage'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."bot_handles" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."bot_pairing_codes" (
	"code_hash" text PRIMARY KEY NOT NULL,
	"bot_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "kortix"."bot_pairing_codes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."bot_handles" ADD CONSTRAINT "bot_handles_bot_id_bots_bot_id_fk" FOREIGN KEY ("bot_id") REFERENCES "kortix"."bots"("bot_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."bot_pairing_codes" ADD CONSTRAINT "bot_pairing_codes_bot_id_bots_bot_id_fk" FOREIGN KEY ("bot_id") REFERENCES "kortix"."bots"("bot_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_bot_handle_throttle_window" ON "kortix"."bot_handle_throttle" USING btree ("window_started_at");--> statement-breakpoint
CREATE INDEX "idx_bot_handles_bot_user" ON "kortix"."bot_handles" USING btree ("bot_id","user_id");--> statement-breakpoint
CREATE INDEX "idx_bot_handles_pending_session" ON "kortix"."bot_handles" USING btree ("pending_session_id") WHERE "kortix"."bot_handles"."pending_session_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_bot_pairing_codes_bot_user" ON "kortix"."bot_pairing_codes" USING btree ("bot_id","user_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_bot_pairing_codes_expiry" ON "kortix"."bot_pairing_codes" USING btree ("expires_at");--> statement-breakpoint
REVOKE ALL ON TABLE "kortix"."bot_handles" FROM anon, authenticated;--> statement-breakpoint
REVOKE ALL ON TABLE "kortix"."bot_pairing_codes" FROM anon, authenticated;--> statement-breakpoint
REVOKE ALL ON TABLE "kortix"."bot_handle_throttle" FROM anon, authenticated;
