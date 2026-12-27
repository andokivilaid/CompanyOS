-- Migration: browser_accounts
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
--
-- The Browser connector (apps/api/src/connectors/kortix-agent/browser): two new,
-- empty tables, and the compute workload `browser`.
--
-- 1. `browser_accounts` and `browser_account_runs` are new and empty. The one FK
--    points from the new `browser_accounts` at `connector_connections` (ON
--    DELETE SET NULL): a brief lock on that table for the check of an empty
--    table, no rewrite, no backfill. RLS is on with no policy and the default
--    grants are revoked: only the API (owner role) reads them.
-- 2. Widen the sandbox_compute_sessions workload_type CHECK to admit `browser`:
--    a Browser account's Platinum browser is metered like a sandbox (reserved
--    spec x wall clock, one compute window per browser, `sandbox_id` =
--    `browser_account_runs.run_id`). A pure WIDENING, NOT VALID here, VALIDATE in
--    the next migration, so the ADD takes only a brief ACCESS EXCLUSIVE lock.
--    Mirrors 20261008200005000 / 20261008200006000.
--
-- mixed-version-safe: the CHECK change only ADDS an accepted value. Old code writes only 'session', 'app' and 'monitor', which both the old and the new constraint accept. Old code never reads the two new tables.
set lock_timeout = '2s';
set statement_timeout = '30s';

CREATE TABLE "kortix"."browser_account_runs" (
	"run_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"browser_account_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"session_id" text,
	"user_id" uuid,
	"purpose" varchar(8) NOT NULL,
	"platinum_browser_id" text NOT NULL,
	"platinum_sandbox_id" text,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	"close_reason" varchar(32),
	"proxy_bytes" bigint,
	CONSTRAINT "browser_account_runs_purpose_check" CHECK ("kortix"."browser_account_runs"."purpose" IN ('connect', 'agent'))
);
--> statement-breakpoint
CREATE TABLE "kortix"."browser_accounts" (
	"browser_account_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"connection_id" uuid,
	"account_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"site_origin" text NOT NULL,
	"start_url" text NOT NULL,
	"country" varchar(2) DEFAULT 'US' NOT NULL,
	"state" varchar(16) DEFAULT 'connecting' NOT NULL,
	"state_reason" text,
	"platinum_profile_id" text,
	"platinum_browser_id" text,
	"pending_browser_key" text,
	"lease_kind" varchar(8),
	"lease_holder" text,
	"lease_expires_at" timestamp with time zone,
	"last_saved_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "browser_accounts_state_check" CHECK ("kortix"."browser_accounts"."state" IN ('connecting', 'connected', 'signed_out')),
	CONSTRAINT "browser_accounts_lease_kind_check" CHECK ("kortix"."browser_accounts"."lease_kind" IS NULL OR "kortix"."browser_accounts"."lease_kind" IN ('connect', 'agent'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."sandbox_compute_sessions" DROP CONSTRAINT "sandbox_compute_sessions_workload_type_check";--> statement-breakpoint
ALTER TABLE "kortix"."browser_accounts" ADD CONSTRAINT "browser_accounts_connection_fk" FOREIGN KEY ("connection_id") REFERENCES "kortix"."connector_connections"("connection_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "browser_account_runs_account_idx" ON "kortix"."browser_account_runs" USING btree ("browser_account_id","opened_at");--> statement-breakpoint
CREATE INDEX "browser_account_runs_browser_idx" ON "kortix"."browser_account_runs" USING btree ("platinum_browser_id");--> statement-breakpoint
CREATE INDEX "browser_account_runs_sandbox_idx" ON "kortix"."browser_account_runs" USING btree ("platinum_sandbox_id");--> statement-breakpoint
CREATE UNIQUE INDEX "browser_accounts_connection_unique" ON "kortix"."browser_accounts" USING btree ("connection_id");--> statement-breakpoint
CREATE INDEX "browser_accounts_project_idx" ON "kortix"."browser_accounts" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "browser_accounts_lease_expiry_idx" ON "kortix"."browser_accounts" USING btree ("lease_expires_at") WHERE "kortix"."browser_accounts"."lease_expires_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "kortix"."sandbox_compute_sessions" ADD CONSTRAINT "sandbox_compute_sessions_workload_type_check" CHECK ("kortix"."sandbox_compute_sessions"."workload_type" IN ('session', 'app', 'monitor', 'backend', 'browser')) NOT VALID;--> statement-breakpoint
ALTER TABLE "kortix"."browser_accounts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "kortix"."browser_accounts" FROM anon, authenticated;--> statement-breakpoint
ALTER TABLE "kortix"."browser_account_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "kortix"."browser_account_runs" FROM anon, authenticated;
