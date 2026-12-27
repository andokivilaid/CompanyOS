-- Migration: agent_default_role
--
-- Drive-style Access Plan AD86: every agent holds a workspace role, like a
-- person. An agent's service account with no role today runs under the
-- built-in default ceiling (apps/api/src/iam/agent-principal.ts,
-- AGENT_DEFAULT_CEILING: every grantable action and the HUMAN_ONLY ones, 86
-- actions). No built-in role holds exactly those actions (manager holds 57,
-- admin 29), so this adds one system role that does: `agent-default`, "Agent
-- default", project scope.
--
-- This migration binds the role to nobody. The API binds it: the
-- `agent-role-backfill` worker job (apps/api/src/iam/agent-default-role.ts,
-- bindAgentDefaultRoles) gives it to every agent that holds no role, one
-- hour after the worker starts and then daily. Not here, because an API
-- replica of the release before reads any role row on an agent as a bound
-- role (activated): it would have dropped the launcher cap and the
-- account-scope reach of those agents for the rollout minutes.
--
-- The engine reads this role as the default ceiling it names, not as a bound
-- role (iam/actor.ts loadServiceAccountActivation, iam/authorize.ts
-- resolvePrincipalUncached): an agent that holds it decides every action as
-- an agent with no role did. The role's actions are those 86, so the role
-- editor shows what the agent may reach. Built-in roles cannot be edited.
--
-- mixed-version-safe: additive. One new system role and its action rows,
-- held by nobody until the new API binds it. An old API replica lists it in
-- the Roles tab (every system row is listed).
--
-- backfill-safe: kortix.roles gets one system row and kortix.role_permissions
-- 86 rows for it. Catalog tables written only by migrations and the roles
-- admin page; no user data or hot table is scanned. NOT EXISTS / ON CONFLICT.
set lock_timeout = '2s';
set statement_timeout = '30s';

INSERT INTO kortix.roles (account_id, key, name, description, scope_type, is_system)
SELECT NULL::uuid, 'agent-default', 'Agent default',
       'What an agent reached before it had a role: every action an agent can hold. Pick another role to narrow it.',
       'project', true
WHERE NOT EXISTS (
  SELECT 1 FROM kortix.roles r
   WHERE r.account_id IS NULL AND r.key = 'agent-default' AND r.scope_type = 'project'
);

INSERT INTO kortix.role_permissions (role_id, action)
SELECT r.role_id, a.action
  FROM kortix.roles r
 CROSS JOIN unnest(ARRAY[
   'project.read', 'project.write', 'project.session.list', 'project.session.read',
   'project.session.start', 'project.session.stop', 'project.session.bindings.write',
   'project.members.read', 'project.members.manage', 'project.trigger.read',
   'project.trigger.create', 'project.trigger.update', 'project.trigger.delete',
   'project.trigger.fire', 'project.gateway.logs.read', 'project.gateway.spend.read',
   'project.usage.read', 'project.gateway.budget.set', 'project.agent.read',
   'project.agent.write', 'project.skill.read', 'project.skill.write',
   'project.command.read', 'project.command.write', 'project.file.read',
   'project.file.write', 'project.settings.write', 'project.sandbox.write',
   'project.model.read', 'project.model.write', 'project.gitops.read',
   'project.gitops.push', 'project.gitops.merge', 'project.config.automerge',
   'project.gitops.ref.any', 'project.gitops.ref.delete', 'project.secret.read',
   'project.secret.write', 'project.connector.read', 'project.connector.connections.manage',
   'project.connector.write', 'project.app.read', 'project.app.write',
   'project.app.deploy', 'project.app.admin', 'project.review.read',
   'project.review.submit', 'project.review.act', 'project.artifact.read',
   'project.artifact.write', 'project.artifact.manage', 'project.artifact.public',
   'account.read', 'account.write', 'billing.read', 'audit.read', 'member.read',
   'member.invite', 'member.update', 'member.remove', 'member.super_admin.grant',
   'group.read', 'group.create', 'group.update', 'group.delete', 'group.members.manage',
   'policy.read', 'policy.create', 'policy.delete', 'role.read', 'role.create',
   'role.update', 'role.delete', 'token.read', 'token.revoke', 'token.personal.revoke',
   'project.create', 'capture.read_all', 'capture.manage', 'token.create',
   'token.personal.create', 'project.credentials.issue', 'project.gateway.keys.manage',
   'billing.write', 'account.delete', 'project.delete'
 ]::text[]) AS a(action)
 WHERE r.account_id IS NULL AND r.key = 'agent-default' AND r.scope_type = 'project'
ON CONFLICT (role_id, action) DO NOTHING;
