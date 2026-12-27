-- Migration: session_message_reactions_workspace_twin_fk
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- 20261129135620829_session_message_reactions added a foreign key into
-- projects(project_id) with no workspace twin. Every such key has a NO ACTION,
-- deferred twin into workspaces(workspace_id), named
-- `<table>_project_id_workspaces_fk`
-- (packages/db/scripts/workspaces-twin-foreign-keys.integration.test.ts).
-- The table is new in v0.16.8: it has not reached prod, and dev and staging
-- hold a few test reactions. The ADD takes a brief SHARE ROW EXCLUSIVE lock on
-- workspaces (bounded by lock_timeout); the VALIDATE scans the small table.
ALTER TABLE kortix.session_message_reactions ADD CONSTRAINT session_message_reactions_project_id_workspaces_fk
  FOREIGN KEY (project_id) REFERENCES kortix.workspaces(workspace_id)
  ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;
-- Safe: the table is new in this release and holds only test rows.
-- squawk-ignore constraint-missing-not-valid
ALTER TABLE kortix.session_message_reactions VALIDATE CONSTRAINT session_message_reactions_project_id_workspaces_fk;
