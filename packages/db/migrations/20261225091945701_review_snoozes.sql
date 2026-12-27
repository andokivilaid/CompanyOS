-- Migration: review_snoozes
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- One new, empty table: the only change to an existing table is the foreign
-- key that points at kortix.review_items.

CREATE TABLE "kortix"."review_snoozes" (
	"review_item_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "review_snoozes_review_item_id_user_id_pk" PRIMARY KEY("review_item_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "kortix"."review_snoozes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."review_snoozes" ADD CONSTRAINT "review_snoozes_review_item_id_review_items_review_item_id_fk" FOREIGN KEY ("review_item_id") REFERENCES "kortix"."review_items"("review_item_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_review_snoozes_user" ON "kortix"."review_snoozes" USING btree ("user_id");
