-- Migration: edge_certificate_budget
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

-- Two new, empty tables for the self-host on-demand TLS gate: no lock on a
-- table with traffic, and plain CREATE INDEX on them is safe. RLS is on with
-- no policy and the default grants are revoked: only the API (owner role)
-- reads them.
CREATE TABLE "kortix"."edge_certificate_names" (
	"hostname" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"account_id" uuid NOT NULL,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "edge_certificate_names_kind_check" CHECK ("kortix"."edge_certificate_names"."kind" in ('app', 'preview'))
);
--> statement-breakpoint
CREATE TABLE "kortix"."preview_port_opens" (
	"sandbox_label" text NOT NULL,
	"port" integer NOT NULL,
	"account_id" uuid NOT NULL,
	"opener" text NOT NULL,
	"first_opened_at" timestamp with time zone NOT NULL,
	"last_opened_at" timestamp with time zone NOT NULL,
	CONSTRAINT "preview_port_opens_sandbox_label_port_pk" PRIMARY KEY("sandbox_label","port")
);
--> statement-breakpoint
CREATE INDEX "edge_certificate_names_kind_approved_at_idx" ON "kortix"."edge_certificate_names" USING btree ("kind","approved_at");--> statement-breakpoint
CREATE INDEX "edge_certificate_names_account_idx" ON "kortix"."edge_certificate_names" USING btree ("account_id","kind","approved_at");--> statement-breakpoint
CREATE INDEX "preview_port_opens_account_idx" ON "kortix"."preview_port_opens" USING btree ("account_id","first_opened_at");--> statement-breakpoint
CREATE INDEX "preview_port_opens_last_opened_at_idx" ON "kortix"."preview_port_opens" USING btree ("last_opened_at");
--> statement-breakpoint
ALTER TABLE "kortix"."edge_certificate_names" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."preview_port_opens" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "kortix"."edge_certificate_names" FROM anon, authenticated;--> statement-breakpoint
REVOKE ALL ON TABLE "kortix"."preview_port_opens" FROM anon, authenticated;
