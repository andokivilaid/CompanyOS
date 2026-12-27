-- backfill-safe: Adds two catalog entries and grants them to built-in roles only.
set lock_timeout = '2s';
set statement_timeout = '30s';

INSERT INTO kortix.permissions
  (action, scope_type, resource_type, delegable, description, area, level, implies)
VALUES
  ('project.memory.read', 'project', 'project', true, 'Read workspace memory.', 'files', 'view', '{}'::text[]),
  ('project.memory.write', 'project', 'project', true, 'Write workspace memory.', 'files', 'edit', ARRAY['project.memory.read']::text[])
ON CONFLICT (action) DO NOTHING;

INSERT INTO kortix.role_permissions (role_id, action)
SELECT rp.role_id, CASE rp.action
  WHEN 'project.file.read' THEN 'project.memory.read'
  WHEN 'project.file.write' THEN 'project.memory.write'
END
FROM kortix.role_permissions rp
JOIN kortix.roles r ON r.role_id = rp.role_id
WHERE r.is_system AND rp.action IN ('project.file.read', 'project.file.write')
ON CONFLICT (role_id, action) DO NOTHING;
