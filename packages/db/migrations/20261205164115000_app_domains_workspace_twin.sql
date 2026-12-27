-- Workspace R2a: app_domains.project_id keeps its project cascade and gains the
-- deferred twin into workspaces, checked at commit, like every other project key.
SET lock_timeout = '2s';
SET statement_timeout = '30s';
ALTER TABLE "kortix"."app_domains" ADD CONSTRAINT "app_domains_project_id_workspaces_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."workspaces"("workspace_id") ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;
