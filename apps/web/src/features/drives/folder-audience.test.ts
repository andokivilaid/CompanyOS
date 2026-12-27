import { describe, expect, test } from 'bun:test';
import type { FolderAccessView, FolderGeneralAccessRow, FolderGrant } from '@kortix/sdk';

import {
  configAudience,
  derivedFrom,
  filesListAudience,
  folderAudience,
  grantKey,
  inProjectFolder,
  isAgentDefinitionPath,
  isConfigAccess,
  isConfigTreePath,
  isDerivedGrant,
  isGeneralRoleTree,
  agentOfDefinitionPath,
  generalAudienceAt,
  generalRoleId,
  isGeneralAccessRole,
  levelBelow,
  listedDecidingPath,
  maxLevel,
  planConfigAccess,
  planFilesList,
  planFolderAccess,
  rowNamesRole,
  sharePrincipalKinds,
  warnsAgentEdit,
  workspaceLevel,
  workspaceRowFor,
} from './folder-audience';

const grant = (g: Partial<FolderGrant> & Pick<FolderGrant, 'grantId' | 'principalType' | 'level'>): FolderGrant => ({
  path: '/Design',
  inherited: false,
  system: false,
  principalId: g.grantId ?? 'derived',
  label: g.grantId ?? 'derived',
  ...g,
});

describe('folder access choices map onto folder grants', () => {
  const everyone = grant({ grantId: 'g-project', principalType: 'project', level: 'write' });
  const ana = grant({ grantId: 'g-ana', principalType: 'user', principalId: 'ana-id', label: 'ana@x.io', level: 'read' });
  const agent = grant({ grantId: 'g-agent', principalType: 'agent', principalId: 'sa-1', label: 'researcher', level: 'write' });

  test('admins only removes every grant of the folder’s own, and nothing inherited', () => {
    const inherited = grant({ grantId: 'g-up', principalType: 'user', path: '/', inherited: true, level: 'read' });
    const current = folderAudience([everyone, ana, agent, inherited]);
    expect(current.mode).toBe('everyone');
    const plan = planFolderAccess(current, { mode: 'restricted', everyoneLevel: 'write', named: current.named });
    expect(plan.put).toEqual([]);
    expect(plan.remove.sort()).toEqual(['g-agent', 'g-ana', 'g-project']);
  });

  test('specific people drops the project grant, keeps the named ones, and names agents by name', () => {
    const current = folderAudience([everyone, ana]);
    const plan = planFolderAccess(current, {
      mode: 'specific',
      everyoneLevel: 'write',
      named: [
        { ...current.named[0]!, level: 'write' },
        { type: 'agent', id: 'researcher', label: 'researcher', level: 'read' },
      ],
    });
    expect(plan.remove).toEqual(['g-project']);
    expect(plan.put).toEqual([
      { principalType: 'user', principalId: 'ana-id', level: 'write' },
      { principalType: 'agent', principalId: 'researcher', level: 'read' },
    ]);
    // An existing agent grant is keyed by the agent's name, so keeping it writes nothing.
    const withAgent = folderAudience([agent]);
    expect(planFolderAccess(withAgent, { mode: 'specific', everyoneLevel: 'write', named: withAgent.named })).toEqual({ put: [], remove: [] });
  });

  test('a person’s own folder never offers its owner grant for removal', () => {
    const owner = grant({ grantId: 'g-own', principalType: 'user', path: '/Users/ana', system: true, level: 'manage' });
    const current = folderAudience([owner]);
    expect(current.owner?.grantId).toBe('g-own');
    expect(current.mode).toBe('restricted');
    expect(planFolderAccess(current, { mode: 'restricted', everyoneLevel: 'write', named: [] })).toEqual({ put: [], remove: [] });
  });
});

describe('a grant Kortix derives (grantId null) is shown, never edited, removed or counted as a share', () => {
  // The caller's own level on /Project (it follows repository access), as the API answers it with path_access on.
  const mine = grant({ grantId: null, principalType: 'user', principalId: 'ana-id', label: 'ana@x.io', path: '/Project', system: true, level: 'write' });
  const agent = grant({ grantId: 'g-agent', principalType: 'agent', principalId: 'sa-1', label: 'researcher', path: '/Project', level: 'write' });

  test('it lands in derived, not named: the folder is never admins-only, and no plan removes or rewrites it', () => {
    const current = folderAudience([mine]);
    expect(current.derived).toEqual([mine]);
    expect(current.named).toEqual([]);
    expect(current.mode).toBe('derived');
    expect(current.derivedReason).toBe('repository');
    expect(planFolderAccess(current, { mode: 'restricted', everyoneLevel: 'write', named: [] })).toEqual({ put: [], remove: [] });
    // Beside a stored share, removing every named share removes only the stored one.
    const both = folderAudience([mine, agent]);
    expect(both.named.map((n) => n.grantId)).toEqual(['g-agent']);
    expect(planFolderAccess(both, { mode: 'restricted', everyoneLevel: 'write', named: [] })).toEqual({ put: [], remove: ['g-agent'] });
  });

  test('an API that omitted the key (before 2026-12-11) reads the same', () => {
    const { grantId: _omitted, ...legacy } = mine;
    expect(folderAudience([legacy as FolderGrant]).derived).toHaveLength(1);
  });

  test('inherited, it stays with the grants from above; its reason follows its path', () => {
    const below = { ...mine, inherited: true };
    expect(folderAudience([below]).inherited).toEqual([below]);
    expect(derivedFrom(mine)).toBe('repository');
    expect(derivedFrom({ path: '/Bots/b1' })).toBe('kortix');
  });

  test('every row has a distinct key, with or without an id', () => {
    const bot = grant({ grantId: null, principalType: 'user', principalId: 'ana-id', path: '/Bots/b1', system: true, level: 'read' });
    const keys = [mine, bot, agent, { ...agent, grantId: 'g-agent-2' }].map(grantKey);
    expect(new Set(keys).size).toBe(4);
    expect(keys).not.toContain(null);
  });
});

describe('who opens a folder that a derived grant covers: never "admins only"', () => {
  const mine = grant({ grantId: null, principalType: 'user', principalId: 'ana-id', label: 'ana@x.io', path: '/Project', system: true, level: 'write' });

  test('/Project, and a folder below it (the grant inherited): mode derived, reason repository', () => {
    for (const grants of [[mine], [{ ...mine, inherited: true }]]) {
      const audience = folderAudience(grants);
      expect([audience.mode, audience.derivedReason]).toEqual(['derived', 'repository']);
    }
  });

  test("a Bot's folder Kortix gives access to: mode derived, reason kortix", () => {
    const bot = grant({ grantId: null, principalType: 'user', principalId: 'ana-id', path: '/Bots/b1', system: true, level: 'read' });
    expect([folderAudience([bot]).mode, folderAudience([bot]).derivedReason]).toEqual(['derived', 'kortix']);
  });

  test('a share wins: an agent named on /Project makes it specific, with the repository reason kept', () => {
    const agent = grant({ grantId: 'g-agent', principalType: 'agent', principalId: 'sa-1', label: 'researcher', path: '/Project', level: 'write' });
    expect([folderAudience([mine, agent]).mode, folderAudience([mine, agent]).derivedReason]).toEqual(['specific', 'repository']);
  });

  test('a folder with no grant at all stays admins only, with no reason', () => {
    expect([folderAudience([]).mode, folderAudience([]).derivedReason]).toEqual(['restricted', null]);
  });

  test('a derived grant on /Memory follows repository access, like the /Project/Memory it replaces', () => {
    expect(['/Memory', '/Project/Memory', '/Users/ana', '/Memory notes'].map((path) => derivedFrom({ path }))).toEqual(['repository', 'repository', 'kortix', 'kortix']);
  });

  test('inProjectFolder: /Project and below, never a sibling that starts the same; isDerivedGrant: no id', () => {
    expect(['/Project', '/Project/docs', '/Projects', '/'].map(inProjectFolder)).toEqual([true, true, false, false]);
    expect([mine, { ...mine, grantId: 'g-1' }].map(isDerivedGrant)).toEqual([true, false]);
  });
});

// ─── `path_access` on (Drive-style Access Plan A6.2) ────────────────────────

const general = (g: Partial<FolderGeneralAccessRow> & Pick<FolderGeneralAccessRow, 'grantId' | 'principalType' | 'level'>): FolderGeneralAccessRow => ({
  path: '/Config/skills',
  inherited: false,
  principalId: null,
  label: g.principalType === 'workspace' ? 'Everyone in the workspace' : 'Role',
  source: 'seed',
  ...g,
});

describe('whom a path is shared with', () => {
  test('path_access off: agents only, wherever the path is', () => {
    for (const path of ['/Sales', '/Project', '/Config/agents/foo.yaml']) {
      expect(sharePrincipalKinds({ pathAccess: false, sharedDrives: true, config: false, path })).toEqual(['agent']);
    }
  });

  test('path_access on: a config path takes people, teams and agents, shared_drives or not', () => {
    expect(sharePrincipalKinds({ pathAccess: true, sharedDrives: false, config: true, path: '/Config/skills' })).toEqual(['member', 'group', 'agent']);
  });

  test('path_access on: a Files folder takes people and teams, plus agents while shared_drives is on', () => {
    expect(sharePrincipalKinds({ pathAccess: true, sharedDrives: true, config: false, path: '/Sales' })).toEqual(['member', 'group', 'agent']);
    expect(sharePrincipalKinds({ pathAccess: true, sharedDrives: false, config: false, path: '/Sales' })).toEqual(['member', 'group']);
  });

  test('path_access on: /Project is a Files folder like any other (AD98): people and teams, plus agents while shared_drives is on', () => {
    expect(sharePrincipalKinds({ pathAccess: true, sharedDrives: true, config: false, path: '/Project/Apps/storefront' })).toEqual(['member', 'group', 'agent']);
    expect(sharePrincipalKinds({ pathAccess: true, sharedDrives: false, config: false, path: '/Project' })).toEqual(['member', 'group']);
  });
});

describe('the config tree in Files', () => {
  test('/Config and everything in it is config (AD81); /Agents, /Skills and a sibling of /Config are Files', () => {
    for (const path of ['/Config', '/Config/kortix.yaml', '/Config/agents', '/Config/agents/foo.yaml', '/Config/agents/foo/prompt.md', '/Config/skills/research/SKILL.md', '/Config/workflows/daily.yaml']) {
      expect(isConfigTreePath(path)).toBe(true);
    }
    for (const path of ['/Agents', '/Agents/foo.yaml', '/Agents/helper-bot/notes.md', '/Skills', '/Skills/research/SKILL.md', '/ConfigArchive', '/config', '/Sales']) {
      expect(isConfigTreePath(path)).toBe(false);
    }
  });

  test("a role's general access row: an area folder or an entry directly in /Config; never deeper", () => {
    for (const path of ['/Config', '/Config/agents', '/Config/skills', '/Config/workflows', '/Config/kortix.yaml']) {
      expect(isGeneralRoleTree(path)).toBe(true);
    }
    for (const path of ['/Config/agents/foo.yaml', '/Config/skills/triage', '/Config/workflows/daily.yaml', '/Config/', '/Agents', '/Skills', '/Sales']) {
      expect(isGeneralRoleTree(path)).toBe(false);
    }
  });

  test('only the server answer for a config path carries general access', () => {
    expect(isConfigAccess({ path: '/Config/skills', generalAccess: undefined, general: undefined })).toBe(false);
    expect(isConfigAccess({ path: '/Config/skills', generalAccess: { action: 'project.skill.write', level: 'write', others: 'none' } })).toBe(true);
    expect(isConfigAccess({ path: '/Config', general: [] })).toBe(true);
    // AD82: a Files folder serves its "Can list" rows as general access too; it stays a Files folder.
    expect(isConfigAccess({ path: '/Sales', general: [] })).toBe(false);
  });

  test('a Files folder\'s "Can list" (AD82): its own row is removed by No access; a row above cannot be taken away here', () => {
    const row = (path: string, inherited: boolean) => ({
      grantId: `g-${path}`, path, inherited, principalType: 'workspace' as const, principalId: null, label: 'Everyone in the workspace', level: 'list' as const, source: 'seed' as const,
    });
    expect(filesListAudience({ path: '/Sales', general: undefined }).takes).toBe(false);
    const own = filesListAudience({ path: '/Sales', general: [row('/Sales', false)] });
    expect(own.takes).toBe(true);
    expect(planFilesList(own, false)).toEqual({ put: [], remove: ['g-/Sales'] });
    expect(planFilesList(own, true)).toEqual({ put: [], remove: [] });
    const none = filesListAudience({ path: '/Sales', general: [] });
    expect(planFilesList(none, true)).toEqual({ put: [{ principalType: 'workspace', level: 'list' }], remove: [] });
    expect(planFilesList(none, false)).toEqual({ put: [], remove: [] });
    const above = filesListAudience({ path: '/Sales/Q4', general: [row('/Sales', true)] });
    expect(above.inherited?.path).toBe('/Sales');
    expect(planFilesList(above, false)).toEqual({ put: [], remove: [] });
    // A config path's rows are the config form's, never this row.
    expect(filesListAudience({ path: '/Config', general: [row('/Config', false)] }).takes).toBe(false);
  });

  test('a listed item asks for the path that decides it, as the API names it (AD82)', () => {
    expect(listedDecidingPath('/Sales/plan.md')).toBe('/Sales/plan.md');
    expect(listedDecidingPath('/Config/kortix.yaml')).toBe('/Config/kortix.yaml');
    expect(listedDecidingPath('/Config/agents/scout.yaml')).toBe('/Config/agents/scout.yaml');
    expect(listedDecidingPath('/Config/agents/scout.md')).toBe('/Config/agents/scout.yaml');
    expect(listedDecidingPath('/Config/agents/scout/notes.md')).toBe('/Config/agents/scout.yaml');
    expect(listedDecidingPath('/Config/agents')).toBe('/Config/agents');
  });

  test('"Can list" sits between No access and Can view (AD82)', () => {
    expect(levelBelow('none', 'list')).toBe(true);
    expect(levelBelow('list', 'read')).toBe(true);
    expect(maxLevel<'list' | 'read' | 'none'>('list', 'read')).toBe('read');
    expect(maxLevel<'list' | 'none'>('none', 'list')).toBe('list');
    // A general row at "Can list" on an agent definition gives no edit: no AD20 warning.
    expect(warnsAgentEdit('/Config/agents', { put: [{ principalType: 'workspace', level: 'list' }] })).toBe(false);
  });

  test('the AD20 warning: a person, team, role or everyone at edit or share on an agent definition or a folder above one; never an agent, never view', () => {
    const put = (principalType: 'user' | 'group' | 'agent' | 'workspace' | 'role', level: 'read' | 'write' | 'manage') => ({ put: [{ principalType, level }] });
    expect(isAgentDefinitionPath('/Config/agents/foo.yaml')).toBe(true);
    expect(isAgentDefinitionPath('/Config/agents')).toBe(true);
    expect(isAgentDefinitionPath('/Agents/foo.yaml')).toBe(false);
    expect(isAgentDefinitionPath('/Config/agents/foo/prompt.md')).toBe(false);
    for (const t of ['user', 'group', 'workspace', 'role'] as const) {
      expect(warnsAgentEdit('/Config/agents/foo.yaml', put(t, 'write'))).toBe(true);
      expect(warnsAgentEdit('/Config/agents', put(t, 'manage'))).toBe(true);
      // `/Config` holds `/Config/agents`: access flows down (AD81).
      expect(warnsAgentEdit('/Config', put(t, 'write'))).toBe(true);
      expect(warnsAgentEdit('/Config/agents/foo.yaml', put(t, 'read'))).toBe(false);
    }
    expect(warnsAgentEdit('/Config/agents/foo.yaml', put('agent', 'write'))).toBe(false);
    expect(warnsAgentEdit('/Config/skills', put('user', 'write'))).toBe(false);
    expect(warnsAgentEdit('/Config/workflows', put('user', 'write'))).toBe(false);
    expect(warnsAgentEdit('/Agents/helper-bot', put('user', 'write'))).toBe(false);
  });

  test('a role general access may name: the Manager role or a custom role of the account', () => {
    const role = (key: string, is_system: boolean, resource_type: string, account_id: string | null) => ({ key, is_system, resource_type, account_id });
    expect(isGeneralAccessRole(role('manager', true, 'project', null), 'acct-1')).toBe(true);
    expect(isGeneralAccessRole(role('member', true, 'project', null), 'acct-1')).toBe(false);
    expect(isGeneralAccessRole(role('admin', true, 'account', null), 'acct-1')).toBe(false);
    expect(isGeneralAccessRole(role('skill_editors', false, 'project', 'acct-1'), 'acct-1')).toBe(true);
    expect(isGeneralAccessRole(role('skill_editors', false, 'project', 'acct-2'), 'acct-1')).toBe(false);
  });
});

describe('a config path’s access, and what Save writes', () => {
  const view = (path: string, rows: FolderGeneralAccessRow[], grants: FolderGrant[] = []): Pick<FolderAccessView, 'grants' | 'general'> => ({
    grants,
    general: rows.map((r) => ({ ...r, inherited: r.path !== path })),
  });
  const everyoneTop = general({ grantId: 'w-agents', path: '/Config/agents', principalType: 'workspace', level: 'read' });
  const managerTop = general({ grantId: 'r-manager', path: '/Config/agents', principalType: 'role', principalId: 'role-manager', label: 'Manager', level: 'manage' });

  test('own grants are edited; Kortix’s (system) and inherited ones only show', () => {
    const own = grant({ grantId: 'g-foo', path: '/Config/agents/foo.yaml', principalType: 'agent', principalId: 'sa-foo', label: 'foo', level: 'read' });
    const kept = grant({ grantId: 'g-sys', path: '/Config/agents/foo.yaml', principalType: 'agent', principalId: 'sa-x', label: 'x', level: 'read', system: true });
    const above = grant({ grantId: 'g-above', path: '/Config/agents', inherited: true, principalType: 'agent', principalId: 'sa-w', label: 'worker', level: 'read' });
    const a = configAudience(view('/Config/agents/foo.yaml', [everyoneTop, managerTop], [own, kept, above]));
    expect(a.named).toEqual([{ type: 'agent', id: 'foo', label: 'foo', level: 'read', grantId: 'g-foo' }]);
    expect(a.fixed.map((g) => g.grantId)).toEqual(['g-sys']);
    expect(a.inherited.map((g) => g.grantId)).toEqual(['g-above']);
    // Below /Config/agents: everyone's level comes from above, and no role row is this path's own.
    expect(a.workspace).toBe('none');
    expect(a.workspaceInherited).toEqual({ level: 'read', path: '/Config/agents' });
    expect(workspaceLevel(a)).toBe('read');
    expect(a.roles).toEqual([]);
    expect(a.rolesInherited.map((r) => r.grantId)).toEqual(['r-manager']);
    expect(a.generalStored).toBe(true);
  });

  test('general access not stored: no rows, and nothing to edit', () => {
    const a = configAudience({ grants: [] });
    expect(a.generalStored).toBe(false);
    expect(a.workspace).toBe('none');
  });

  test('sharing with a person, then removing an agent: one share, one removal', () => {
    const own = grant({ grantId: 'g-foo', path: '/Config/agents/foo.yaml', principalType: 'agent', principalId: 'sa-foo', label: 'foo', level: 'read' });
    const a = configAudience(view('/Config/agents/foo.yaml', [everyoneTop], [own]));
    const plan = planConfigAccess(a, { ...a, named: [{ type: 'user', id: 'user-2', label: 'mate@example.test', level: 'read' }] });
    expect(plan).toEqual({ put: [{ principalType: 'user', principalId: 'user-2', level: 'read' }], remove: ['g-foo'] });
  });

  test('a role on an area folder: added, changed and removed', () => {
    const editors = general({ grantId: 'r-editors', principalType: 'role', principalId: 'role-editors', label: 'Skill editors', level: 'read' });
    const a = configAudience(view('/Config/skills', [editors]));
    expect(a.roles).toEqual([{ roleId: 'role-editors', label: 'Skill editors', level: 'read', grantId: 'r-editors' }]);
    expect(planConfigAccess(a, { ...a, roles: [{ ...a.roles[0]!, level: 'write' }] })).toEqual({
      put: [{ principalType: 'role', principalId: 'role-editors', level: 'write' }],
      remove: [],
    });
    expect(planConfigAccess(a, { ...a, roles: [] })).toEqual({ put: [], remove: ['r-editors'] });
    const added = planConfigAccess(a, { ...a, roles: [...a.roles, { roleId: 'role-manager', label: 'Manager', level: 'write' }] });
    expect(added).toEqual({ put: [{ principalType: 'role', principalId: 'role-manager', level: 'write' }], remove: [] });
  });

  test('everyone in the workspace: a level above the folder above writes a row; the level above removes this row', () => {
    const own = general({ grantId: 'w-foo', path: '/Config/agents/foo.yaml', principalType: 'workspace', level: 'write' });
    const a = configAudience(view('/Config/agents/foo.yaml', [everyoneTop, own]));
    expect(workspaceLevel(a)).toBe('write');
    // Back to Can view, which /Config/agents gives already: this path's row goes.
    expect(workspaceRowFor(a, 'read')).toBe('none');
    expect(planConfigAccess(a, { ...a, workspace: workspaceRowFor(a, 'read') })).toEqual({ put: [], remove: ['w-foo'] });
    // Up to Can share: this path's row changes level.
    expect(planConfigAccess(a, { ...a, workspace: workspaceRowFor(a, 'manage') })).toEqual({
      put: [{ principalType: 'workspace', level: 'manage' }],
      remove: [],
    });
  });

  test('everyone in the workspace on an area folder with no row: No access writes nothing, Can view writes one', () => {
    const a = configAudience(view('/Config/skills', []));
    expect(workspaceLevel(a)).toBe('none');
    expect(planConfigAccess(a, { ...a, workspace: workspaceRowFor(a, 'none') })).toEqual({ put: [], remove: [] });
    expect(planConfigAccess(a, { ...a, workspace: workspaceRowFor(a, 'read') })).toEqual({ put: [{ principalType: 'workspace', level: 'read' }], remove: [] });
  });
});

describe('a listed role in general access', () => {
  const manager = { role_id: 'builtin:manager', key: 'manager', name: 'Manager', is_system: true };
  const editors = { role_id: 'role-editors', key: 'skill_editors', name: 'Skill editors', is_system: false };

  test('a system role is shared by its key, a custom role by its id', () => {
    expect(generalRoleId(manager)).toBe('manager');
    expect(generalRoleId(editors)).toBe('role-editors');
  });

  test('a stored row names a system role by its name, a custom role by its id', () => {
    expect(rowNamesRole({ roleId: '0d3c2b1a-0000-4000-8000-000000000001', label: 'Manager' }, manager)).toBe(true);
    expect(rowNamesRole({ roleId: 'manager', label: 'Manager' }, manager)).toBe(true);
    expect(rowNamesRole({ roleId: 'role-editors', label: 'Skill editors' }, editors)).toBe(true);
    expect(rowNamesRole({ roleId: 'role-other', label: 'Skill editors' }, editors)).toBe(false);
  });
});

describe('whom general access reaches (AD45)', () => {
  test('/Config/agents: the agents each person may use; an agent file: the people who may use that agent; elsewhere everyone', () => {
    expect(generalAudienceAt('/Config/agents')).toEqual({ kind: 'agents' });
    expect(generalAudienceAt('/Config/agents/foo.yaml')).toEqual({ kind: 'agentUsers', agent: 'foo' });
    expect(generalAudienceAt('/Config/agents/foo.yml')).toEqual({ kind: 'agentUsers', agent: 'foo' });
    expect(generalAudienceAt('/Config')).toEqual({ kind: 'workspace' });
    expect(generalAudienceAt('/Config/skills')).toEqual({ kind: 'workspace' });
    expect(generalAudienceAt('/Config/models.yaml')).toEqual({ kind: 'workspace' });
    // `/Agents` is each agent's own Files folder: no config, so no AD45 audience.
    expect(generalAudienceAt('/Agents')).toEqual({ kind: 'workspace' });
  });

  test('only a file directly in /Config/agents is an agent definition', () => {
    expect(agentOfDefinitionPath('/Config/agents/foo/prompt.md')).toBeNull();
    expect(agentOfDefinitionPath('/Config/agents/foo.md')).toBeNull();
    expect(agentOfDefinitionPath('/Config/agents')).toBeNull();
    expect(agentOfDefinitionPath('/Agents/foo.yaml')).toBeNull();
  });
});
