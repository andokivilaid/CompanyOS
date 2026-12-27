-- Migration: validate_agent_file_defaults_all
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Validate separately: the check swap in 20261216181937345 held ACCESS EXCLUSIVE until commit.
-- The new check is weaker than the old one, so every existing row passes the scan.
-- VALIDATE takes SHARE UPDATE EXCLUSIVE: reads and writes continue while it scans.
ALTER TABLE "kortix"."agent_file_defaults" VALIDATE CONSTRAINT "agent_file_defaults_paths_array";
