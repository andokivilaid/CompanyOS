-- Migration: validate_session_browser_runs
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
--
-- Validation takes SHARE UPDATE EXCLUSIVE. It does not block normal reads or
-- writes. Every stored row is a Browser-connector run ('connect' or 'agent',
-- both ids set) or a session run, all of which both constraints accept, so the
-- scan cannot fail. Mirrors 20261205112533838_validate_browser_workload_type.
set lock_timeout = '2s';
set statement_timeout = '30s';

ALTER TABLE "kortix"."browser_account_runs" VALIDATE CONSTRAINT "browser_account_runs_purpose_check";--> statement-breakpoint
ALTER TABLE "kortix"."browser_account_runs" VALIDATE CONSTRAINT "browser_account_runs_shape_check";
