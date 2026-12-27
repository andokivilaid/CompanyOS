-- Add the workspace-cutover twin for channel delivery health.
-- mixed-version-safe: additive deferred constraint; existing projects FK retains cascade.
-- NOT VALID skips existing-row scans. New writes check the reference at commit,
-- after the existing project-to-workspace reconciliation triggers have run.
-- Locks: brief SHARE ROW EXCLUSIVE on child and workspaces; timeout and retry,
-- never raise the timeout. No backfill, row rewrite, or production manual DDL.
-- Rollback: a forward migration dropping only this new constraint.
set lock_timeout = '2s';
set statement_timeout = '30s';

ALTER TABLE kortix.chat_delivery_health
  ADD CONSTRAINT chat_delivery_health_project_id_workspaces_fk
  FOREIGN KEY (project_id) REFERENCES kortix.workspaces (workspace_id)
  ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;
