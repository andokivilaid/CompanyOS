-- Migration: config_tree_one_folder
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Decision AD81 (Drive-style Access Plan, 2026-12-15): with `path_access` on,
-- Files shows the workspace's config at ONE folder, `/Config`, path for path:
-- `/Config/kortix.yaml`, `/Config/agents/<name>.yaml`, `/Config/skills/<slug>`.
-- The three top folders `/Agents`, `/Skills` and `/Config` (the rest) are gone;
-- `/Agents` is the Drive's own folder of each agent again.
--
-- The config grants (`object_type = 'config'`) store a tree path in
-- `object_id`. This pass moves them to the new paths:
--
-- 1. A row on `/Config` itself meant "the rest of the config" (every path but
--    the agent files and the skills). Under AD81 `/Config` covers everything,
--    so the row would widen to every agent file and skill. It is replaced by
--    one row per tree of the rest the code knows without a listing
--    (iam/path-access.ts `configRestTrees`): the root manifest and the fixed
--    folders. A top-level file or folder outside them loses the row's level
--    (fail closed): a re-seed (path_access off and on) or a share restores it.
-- 2. `/Agents` and every path below it move to `/Config/agents`.
-- 3. `/Skills` and every path below it move to `/Config/skills`.
--
-- A row whose new path already holds the same identity (principal, role,
-- scope) keeps the existing row; the old one is deleted.
--
-- Not moved (fail closed): a held change's stored record
-- (`change_requests.metadata.held_change`) and an open access request's
-- `resource_id` keep their old tree paths; they then name no config path, so a
-- held change shows no detail and an access request is refused when decided.
--
-- backfill-safe: kortix.role_assignments rows with object_type = 'config'
-- only. Counted read-only on 2026-12-15: 0 in prod, 0 in staging, 7 on dev. No
-- DDL here, so no table lock: each statement locks only the matched rows, for
-- milliseconds, and writers to other rows never queue behind it.

-- 1. `/Config` (the rest) → the root manifest and the fixed folders.
INSERT INTO kortix.role_assignments
  (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, expires_at, granted_by, source, created_at, updated_at)
SELECT ra.account_id, ra.principal_type, ra.principal_id, ra.role_id, ra.scope_type, ra.scope_id, 'config', rest.tree,
       ra.expires_at, ra.granted_by, ra.source, ra.created_at, now()
FROM kortix.role_assignments ra
LEFT JOIN kortix.projects p ON p.project_id = ra.scope_id
CROSS JOIN LATERAL (
  SELECT '/Config/' || coalesce(p.manifest_path, 'kortix.yaml') AS tree
  UNION ALL
  SELECT '/Config/' || folder
  FROM unnest(ARRAY['workflows', 'tools', 'evals', 'prompts', 'commands', 'connectors', 'triggers', 'harnesses/opencode', '.kortix/opencode']) AS folder
) AS rest
WHERE ra.object_type = 'config' AND ra.object_id = '/Config'
ON CONFLICT DO NOTHING;

DELETE FROM kortix.role_assignments
WHERE object_type = 'config' AND object_id = '/Config';

-- 2 and 3. `/Agents…` → `/Config/agents…`, `/Skills…` → `/Config/skills…`.
-- A moved row whose identity exists at the new path already goes instead.
DELETE FROM kortix.role_assignments ra
WHERE ra.object_type = 'config'
  AND (ra.object_id = '/Agents' OR ra.object_id LIKE '/Agents/%' OR ra.object_id = '/Skills' OR ra.object_id LIKE '/Skills/%')
  AND EXISTS (
    SELECT 1 FROM kortix.role_assignments other
    WHERE other.object_type = 'config'
      AND other.account_id = ra.account_id
      AND other.principal_type = ra.principal_type
      AND other.principal_id = ra.principal_id
      AND other.role_id = ra.role_id
      AND other.scope_type = ra.scope_type
      AND other.scope_id IS NOT DISTINCT FROM ra.scope_id
      AND other.object_id = CASE
        WHEN ra.object_id = '/Agents' OR ra.object_id LIKE '/Agents/%' THEN '/Config/agents' || substr(ra.object_id, length('/Agents') + 1)
        ELSE '/Config/skills' || substr(ra.object_id, length('/Skills') + 1)
      END
  );

UPDATE kortix.role_assignments
SET object_id = '/Config/agents' || substr(object_id, length('/Agents') + 1), updated_at = now()
WHERE object_type = 'config' AND (object_id = '/Agents' OR object_id LIKE '/Agents/%');

UPDATE kortix.role_assignments
SET object_id = '/Config/skills' || substr(object_id, length('/Skills') + 1), updated_at = now()
WHERE object_type = 'config' AND (object_id = '/Skills' OR object_id LIKE '/Skills/%');
