-- Migration: config_general_access
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Drive-style Access Plan A2.12 (PR6f, decisions AD38, AD40): a person's
-- default access to the config tree is a stored "general access" setting on
-- each top folder (`/Agents`, `/Skills`, `/Config`), not a live role rule.
-- It lives in the one grant store, `kortix.role_assignments`, as config
-- grants (`object_type = 'config'`) at the folder roles:
--
-- 1. a `project` row (everyone in the workspace). The principal kind exists
--    already (20260926172248000); the API now also writes it on a config path.
-- 2. a NEW principal kind `role`: `principal_id` = `kortix.roles.role_id`, the
--    system project role `manager` or a custom role of the account. The row
--    reaches whoever holds that role. A role is an audience here, like a team;
--    it grants nothing by itself.
--
-- `resolvePrincipal` (apps/api iam/authorize.ts) loads assignments by user,
-- group and service-account id only, so a `role` row is never read as a role
-- the principal holds and can never grant a permission. The shape check below
-- makes "an object grant on its project scope" the storage rule for every
-- writer, as the `project` shape check does for that kind.
--
-- Both CHECKs are added NOT VALID (a catalog update, no scan);
-- 20261212132101000_config_general_access_validate.sql validates them.
--
-- mixed-version-safe: the principal-type CHECK is replaced by a strict
-- superset: every value the old one accepted ('user', 'group',
-- 'service_account', 'pending', 'project') is still accepted, so no running
-- API version can write a row the new constraint rejects. The new shape CHECK
-- constrains only `role` rows, which no pre-change API version writes. An old
-- API version that reads a `role` row skips it: every reader of object grants
-- lists user, group, project and (on request) service-account rows only, and
-- the config grant reader drops any other kind. The drop and the add run in
-- one transaction, so no window exists without a principal-type check.
--
-- backfill-safe: no DML.

ALTER TABLE kortix.role_assignments
  DROP CONSTRAINT role_assignments_principal_type_check;

ALTER TABLE kortix.role_assignments
  ADD CONSTRAINT role_assignments_principal_type_check
  CHECK ("principal_type" IN ('user','group','service_account','pending','project','role'))
  NOT VALID;

-- A `role` principal is an object grant on a project scope, and nothing else.
ALTER TABLE kortix.role_assignments
  ADD CONSTRAINT role_assignments_role_principal_shape_check
  CHECK (
    "principal_type" <> 'role'
    OR ("object_type" IS NOT NULL AND "object_id" IS NOT NULL AND "scope_type" = 'project' AND "scope_id" IS NOT NULL)
  )
  NOT VALID;
