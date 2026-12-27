-- Migration: app_domains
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

-- A new, empty table: no lock on an existing table beyond the brief FK checks
-- on apps and projects. RLS is on with no policy and the default grants are
-- revoked: only the API (owner role) reads connected domains, never a browser
-- through PostgREST.
CREATE TABLE "kortix"."app_domains" (
	"domain_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"hostname" varchar(253) NOT NULL,
	"status" varchar(16) DEFAULT 'pending' NOT NULL,
	"verification_token" text NOT NULL,
	"edge_hostname_id" text,
	"last_error" text,
	"last_checked_at" timestamp with time zone,
	"verified_at" timestamp with time zone,
	"activated_at" timestamp with time zone,
	"charged_periods" integer DEFAULT 0 NOT NULL,
	"next_charge_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_domains_status_check" CHECK ("kortix"."app_domains"."status" IN ('pending', 'connecting', 'active', 'failed')),
	CONSTRAINT "app_domains_charged_periods_check" CHECK ("kortix"."app_domains"."charged_periods" >= 0)
);
--> statement-breakpoint
ALTER TABLE "kortix"."app_domains" ADD CONSTRAINT "app_domains_app_id_apps_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "kortix"."apps"("app_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."app_domains" ADD CONSTRAINT "app_domains_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- A hostname is held only once its ownership is proven (connecting, active):
-- a pending or failed claim must never lock the real owner out.
CREATE UNIQUE INDEX "app_domains_hostname_held" ON "kortix"."app_domains" USING btree ("hostname") WHERE status IN ('connecting', 'active');--> statement-breakpoint
CREATE UNIQUE INDEX "app_domains_app_hostname_unique" ON "kortix"."app_domains" USING btree ("app_id","hostname");--> statement-breakpoint
CREATE INDEX "app_domains_hostname_idx" ON "kortix"."app_domains" USING btree ("hostname");--> statement-breakpoint
ALTER TABLE "kortix"."app_domains" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "kortix"."app_domains" FROM anon, authenticated;
