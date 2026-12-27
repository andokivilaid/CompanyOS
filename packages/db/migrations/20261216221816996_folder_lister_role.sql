-- Migration: folder_lister_role
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Drive-style access, decision AD82: "Can list" is a level below read
-- (none < list < read < write < manage). At list a principal sees an item's
-- name and nothing of its content. It is stored like the other folder levels:
-- one `kortix.role_assignments` row with a permission-less system role, here
-- `folder-lister`, on a Files folder (`object_type = 'folder'`) or a config
-- path (`object_type = 'config'`). The API writes it only as general access
-- (a `project` row: everyone in the workspace, or a `role` row).
--
-- mixed-version-safe: an API version before this one maps only
-- folder-reader|writer|manager to a level and skips any other role key on a
-- folder or config row, so a `folder-lister` row opens nothing for it.
--
-- backfill-safe: kortix.roles holds the system rows plus a handful of custom
-- roles per account; it is read through long-TTL memos and written only by
-- migrations and the roles admin page. One seed row, NOT EXISTS.

INSERT INTO kortix.roles (account_id, key, name, description, scope_type, is_system)
SELECT * FROM (VALUES
  (NULL::uuid, 'folder-lister', 'Folder: list', 'Object grant on a Files folder or a config path: see the names of it and everything below it, open nothing.', 'project', true)
) AS v(account_id, key, name, description, scope_type, is_system)
WHERE NOT EXISTS (
  SELECT 1 FROM kortix.roles r
   WHERE r.account_id IS NULL AND r.key = v.key AND r.scope_type = v.scope_type
);
