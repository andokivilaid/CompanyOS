-- Migration: access_grant_requests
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

CREATE TABLE "kortix"."access_grant_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"requester_type" text NOT NULL,
	"requester_user_id" uuid,
	"agent_name" text,
	"service_account_id" uuid,
	"session_id" text,
	"surface_session_id" text,
	"resource_type" text NOT NULL,
	"resource_id" text NOT NULL,
	"level" text NOT NULL,
	"reason" text,
	"asked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone,
	"decision" text,
	"decided_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "access_grant_requests_requester_check" CHECK ("kortix"."access_grant_requests"."requester_type" IN ('agent', 'user')),
	CONSTRAINT "access_grant_requests_level_check" CHECK ("kortix"."access_grant_requests"."level" IN ('use', 'read', 'write', 'manage')),
	CONSTRAINT "access_grant_requests_decision_check" CHECK ("kortix"."access_grant_requests"."decision" IS NULL OR "kortix"."access_grant_requests"."decision" IN ('allow', 'deny'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."access_grant_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "access_grant_requests_open_uniq" ON "kortix"."access_grant_requests" USING btree ("project_id","requester_type",coalesce("agent_name", ''),coalesce("requester_user_id"::text, ''),"resource_type","resource_id","level") WHERE decided_at IS NULL;--> statement-breakpoint
CREATE INDEX "access_grant_requests_project_open_idx" ON "kortix"."access_grant_requests" USING btree ("project_id") WHERE decided_at IS NULL;