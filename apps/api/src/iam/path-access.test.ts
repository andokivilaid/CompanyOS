import { KORTIX_TOOL_NAMES } from '@kortix/manifest-schema';
import { describe, expect, test } from 'bun:test';
import type { FolderGrant, FolderLevel, FolderSubject } from '../drives/folders';
import type { Verdict } from './authorize';
import type { Credential } from './actor';
import type { AgentGrant } from '@kortix/db';
import {
  listedTreePath,
  pathAccessListOf,
  AGENT_CONTENT_KEYS,
  AGENT_WRITE_KEYS,
  treeReadLevel,
  readsAdded,
  agentFileDeclarationIssue,
  agentHoldsAgent,
  agentPermissionLinesChanged,
  joinRequirements,
  mayAcceptSuggestion,
  readRequirements,
  requirementShortfall,
  type SuggestionAccepter,
  type SuggestionRequirements,
  configRouteGateActions,
  decideWrite,
  routeReadLevel,
  gateReadLevel,
  gateReadsUnder,
  roleRuleReadsEveryTop,
  configRoleRuleOthersLevel,
  sectionFileLevel,
  SUGGESTION_ACCEPT_LEVEL,
  treeLevel,
  treeWriteAction,
  writeLevel,
  type WriteLevelFacts,
  agentRule,
  agentSeedGrants,
  configRestTrees,
  generalSeedRows,
  isGeneralRoleTree,
  nestedAreaRows,
  agentSeedLevels,
  type ConfigAccessFacts,
  configAccessLevel,
  configShareLevel,
  configWriteTargets as writeTargetsOf,
  configPathOf,
  configTreeTopLevel,
  type ConfigPathFacts,
  configPrincipalKind,
  configWriteAction,
  configWriteTargets,
  CONFIG_TREE_ROOT,
  GIT_NEEDS_MANAGE_CODE,
  grantLevel,
  grantWithinScope,
  levelTreeOf,
  levelTreePath,
  loadConfigTreeWrites,
  loadConfigWriteFacts,
  mayUseWorkspaceGit,
  NO_CONFIG_WRITES,
  pathLevel,
  pathLevelAtLeast,
  projectFolderLevelOf,
  roleRule,
  sessionProjectFolderLevelsOf,
  treePath,
} from './path-access';

const AGENT = 'project.agent.write';
const SKILL = 'project.skill.write';
const FILE = 'project.file.write';

const config = (writes: string[], hidden: ConfigPathFacts['hidden'] = null, root?: string) => ({ config: { writes: new Set(writes), hidden, ...(root ? { root } : {}) } });

describe('config write: each path needs its folder’s action', () => {
  test('agents/ needs project.agent.write, and nothing else gives it', () => {
    expect(pathLevel(config([AGENT]), 'config', 'agents/ana.md')).toBe('write');
    expect(pathLevel(config([SKILL, FILE]), 'config', 'agents/ana.md')).toBe('read');
  });

  test('skills/ needs project.skill.write, and nothing else gives it', () => {
    expect(pathLevel(config([SKILL]), 'config', 'skills/research/SKILL.md')).toBe('write');
    expect(pathLevel(config([AGENT, FILE]), 'config', 'skills/research/SKILL.md')).toBe('read');
  });

  test('every other config path needs project.file.write', () => {
    for (const path of ['tools/fetch.ts', 'workflows/daily.md', 'harnesses/opencode/opencode.json', '.kortix/opencode/agent/a.md', 'AGENTS.md', 'notes/prompt.md']) {
      expect(configWriteAction(path)).toBe(FILE);
      expect(pathLevel(config([FILE]), 'config', path)).toBe('write');
      expect(pathLevel(config([AGENT, SKILL]), 'config', path)).toBe('read');
    }
  });

  test('a file named as a folder takes that folder’s action', () => {
    expect(configWriteAction('agents')).toBe(AGENT);
    expect(configWriteAction('skills')).toBe(SKILL);
    expect(configWriteAction('agentsmith/a.md')).toBe(FILE);
  });

  test('a remove in skills/ also needs write on agents; any other path needs only itself', () => {
    expect(configWriteTargets('skills/research/SKILL.md', 'remove')).toEqual(['skills/research/SKILL.md', 'agents']);
    expect(configWriteTargets('skills/research/SKILL.md', 'write')).toEqual(['skills/research/SKILL.md']);
    expect(configWriteTargets('agents/ana.md', 'remove')).toEqual(['agents/ana.md']);
    expect(configWriteTargets('tools/fetch.ts', 'remove')).toEqual(['tools/fetch.ts']);
  });

  test('config has no manage', () => {
    expect(pathLevel(config([AGENT, SKILL, FILE]), 'config', 'agents/ana.md')).toBe('write');
  });
});

describe('config write with the root in a folder: the config folders are beside the root', () => {
  const ROOT = 'config/kortix.yaml';

  test('a path in the agents, skills or another config folder beside the root takes that folder\'s action', () => {
    expect(configWriteAction('config/agents/ana.md', ROOT)).toBe(AGENT);
    expect(configWriteAction('config/agents/ana.yaml', ROOT)).toBe(AGENT);
    expect(configWriteAction('config/agents', ROOT)).toBe(AGENT);
    expect(configWriteAction('config/skills/research/SKILL.md', ROOT)).toBe(SKILL);
    expect(configWriteAction('config/workflows/daily.md', ROOT)).toBe(FILE);
    expect(configWriteAction('config/notes/agents/a.md', ROOT)).toBe(FILE);
    expect(configWriteAction('/config/agents/ana.md', ROOT)).toBe(AGENT);
  });

  test('a path outside the root\'s folder keeps the answer of the fixed folder at the repository root', () => {
    expect(configWriteAction('agents/ana.md', ROOT)).toBe(AGENT);
    expect(configWriteAction('skills/research/SKILL.md', ROOT)).toBe(SKILL);
    expect(configWriteAction('configs/agents/ana.md', ROOT)).toBe(FILE);
  });

  test('a root at the top, or no root, answers as before', () => {
    for (const root of [undefined, null, 'kortix.yaml', 'kortix.toml', './kortix.yaml']) {
      expect(configWriteAction('agents/ana.md', root)).toBe(AGENT);
      expect(configWriteAction('config/agents/ana.md', root)).toBe(FILE);
      expect(configWriteTargets('skills/research/SKILL.md', 'remove', root)).toEqual(['skills/research/SKILL.md', 'agents']);
    }
  });

  test('a remove in the skills folder beside the root also needs write on the agents folder beside it', () => {
    expect(configWriteTargets('config/skills/research/SKILL.md', 'remove', ROOT)).toEqual(['config/skills/research/SKILL.md', 'config/agents']);
    expect(configWriteTargets('config/skills/research/SKILL.md', 'write', ROOT)).toEqual(['config/skills/research/SKILL.md']);
    expect(configWriteTargets('config/agents/ana.md', 'remove', ROOT)).toEqual(['config/agents/ana.md']);
    expect(configWriteAction('config/agents', ROOT)).toBe(AGENT);
  });

  test('a root inside a fixed config folder never loosens the answer from the repository root', () => {
    expect(configWriteAction('agents/bob.md', 'agents/kortix.yaml')).toBe(AGENT);
    expect(configWriteAction('agents/sub/bob.md', 'agents/sub/kortix.yaml')).toBe(AGENT);
    expect(configWriteAction('skills/x/SKILL.md', 'skills/kortix.yaml')).toBe(SKILL);
    expect(configWriteTargets('skills/x/SKILL.md', 'remove', 'skills/kortix.yaml')).toEqual(['skills/x/SKILL.md', 'agents']);
    // Both folders: the repository's top `skills/` and the `skills/` beside the root.
    expect(configWriteTargets('skills/skills/x/SKILL.md', 'remove', 'skills/kortix.yaml')).toEqual(['skills/skills/x/SKILL.md', 'agents', 'skills/agents']);
    // The repository's answer wins when it is not the file right.
    expect(configWriteAction('skills/agents/a.md', 'skills/kortix.yaml')).toBe(SKILL);
  });

  test('a root two folders down: only the folders beside it are config folders', () => {
    expect(configWriteAction('config/agents/a.md', 'config/sub/kortix.yaml')).toBe(FILE);
    expect(configWriteAction('config/sub/agents/a.md', 'config/sub/kortix.yaml')).toBe(AGENT);
    expect(configWriteTargets('config/sub/skills/x/SKILL.md', 'remove', 'config/sub/kortix.yaml')).toEqual(['config/sub/skills/x/SKILL.md', 'config/sub/agents']);
  });

  test('a root spelled with a leading ./ is the same root', () => {
    expect(configWriteAction('config/agents/a.md', './config/kortix.yaml')).toBe(AGENT);
    expect(configWriteTargets('config/skills/x/SKILL.md', 'remove', './config/kortix.yaml')).toEqual(['config/skills/x/SKILL.md', 'config/agents']);
  });

  test('pathLevel and loadConfigWriteFacts take the root: the agent right writes an agent prompt beside it, the file right does not', async () => {
    expect(pathLevel(config([AGENT], null, ROOT), 'config', 'config/agents/ana.md')).toBe('write');
    expect(pathLevel(config([SKILL, FILE], null, ROOT), 'config', 'config/agents/ana.md')).toBe('read');
    const asked: string[] = [];
    const ask = async (action: string): Promise<Verdict> => {
      asked.push(action);
      return action === AGENT ? { allowed: false, reason: 'project_role_insufficient' } : { allowed: true, reason: 'role' };
    };
    const targets = ['config/workflows/daily.md', ...configWriteTargets('config/skills/research/notes.md', 'remove', ROOT)];
    const { facts } = await loadConfigWriteFacts(targets, ask, ROOT);
    expect(asked).toEqual([FILE, SKILL, AGENT]);
    expect(targets.find((path) => !pathLevelAtLeast(pathLevel({ config: facts }, 'config', path), 'write'))).toBe('config/agents');
  });
});

describe('config read: the agent and skill scope', () => {
  const hidden = (path: string) => path.startsWith('skills/secret/') || path === 'agents/closed.md';

  test('a path the scope hides is none, whatever the writes', () => {
    expect(pathLevel(config([], hidden), 'config', 'skills/secret/SKILL.md')).toBe('none');
    expect(pathLevel(config([AGENT, SKILL, FILE], hidden), 'config', 'agents/closed.md')).toBe('none');
  });

  test('every other path is read', () => {
    expect(pathLevel({ config: { writes: NO_CONFIG_WRITES, hidden } }, 'config', 'skills/open/SKILL.md')).toBe('read');
    expect(pathLevel({ config: { writes: NO_CONFIG_WRITES, hidden: null } }, 'config', 'agents/closed.md')).toBe('read');
  });

  test('a store with no facts answers none', () => {
    expect(pathLevel({}, 'config', 'agents/ana.md')).toBe('none');
    expect(pathLevel(config([AGENT]), 'files', '/Users/ana')).toBe('none');
  });
});

describe('loadConfigWriteFacts asks IAM as the direct routes do', () => {
  const iam = (refused: string[]) => {
    const asked: string[] = [];
    const ask = async (action: string): Promise<Verdict> => {
      asked.push(action);
      return refused.includes(action) ? { allowed: false, reason: 'project_role_insufficient' } : { allowed: true, reason: 'role' };
    };
    return { asked, ask };
  };

  test('each action once, in the order of the paths', async () => {
    const { asked, ask } = iam([]);
    const targets = ['skills/a/SKILL.md', 'agents/x.md', 'skills/b/SKILL.md', 'tools/t.ts', 'agents'];
    const { facts, verdicts } = await loadConfigWriteFacts(targets, ask);
    expect(asked).toEqual([SKILL, AGENT, FILE]);
    expect([...facts.writes]).toEqual([SKILL, AGENT, FILE]);
    expect(facts.hidden).toBeNull();
    expect(verdicts.size).toBe(3);
    for (const path of targets) expect(pathLevel({ config: facts }, 'config', path)).toBe('write');
  });

  test('stops at the first refusal: the first path below write is the refused one', async () => {
    const { asked, ask } = iam([AGENT]);
    const targets = ['skills/a/SKILL.md', 'agents/x.md', 'tools/t.ts'];
    const { facts, verdicts } = await loadConfigWriteFacts(targets, ask);
    expect(asked).toEqual([SKILL, AGENT]);
    const below = targets.find((path) => !pathLevelAtLeast(pathLevel({ config: facts }, 'config', path), 'write'));
    expect(below).toBe('agents/x.md');
    expect(verdicts.get(AGENT)).toEqual({ allowed: false, reason: 'project_role_insufficient' });
    // Not asked: counts as not held.
    expect(pathLevel({ config: facts }, 'config', 'tools/t.ts')).toBe('read');
  });

  test('no paths, no question', async () => {
    const { asked, ask } = iam([]);
    expect((await loadConfigWriteFacts([], ask)).verdicts.size).toBe(0);
    expect(asked).toEqual([]);
  });
});

describe('files: the folder rules', () => {
  const grants: FolderGrant[] = [
    { path: '/Users/ana', level: 'write', principalType: 'user', principalId: 'ana', source: 'system' },
    { path: '/Research', level: 'read', principalType: 'agent', principalId: 'sa-1' },
    { path: '/Research/Q3', level: 'write', principalType: 'agent', principalId: 'sa-1' },
    { path: '/Project', level: 'read', principalType: 'user', principalId: 'ana', source: 'system' },
    { path: '/Project/Apps', level: 'write', principalType: 'agent', principalId: 'sa-1' },
  ];
  const files = (subject: FolderSubject) => ({ files: { grants, subject } });

  test('a grant covers its folder and everything below it, at its best level', () => {
    const agent = files({ agentId: 'sa-1', projectFolderMade: false });
    expect(pathLevel(agent, 'files', '/Research/notes.md')).toBe('read');
    expect(pathLevel(agent, 'files', '/Research/Q3/plan.md')).toBe('write');
    expect(pathLevel(agent, 'files', '/Company')).toBe('none');
  });

  test('a person’s own folder takes only its own grants; an admin manages the rest', () => {
    const admin = files({ userId: 'root', admin: true, projectFolderMade: false });
    expect(pathLevel(admin, 'files', '/Company/a.md')).toBe('manage');
    expect(pathLevel(admin, 'files', '/Users/ana/a.md')).toBe('none');
    expect(pathLevel(files({ userId: 'ana', projectFolderMade: false }), 'files', '/Users/ana/a.md')).toBe('write');
  });

  test('once the import made /Project, only the grant Kortix computes reaches it', () => {
    const made = { userId: 'ana', agentId: 'sa-1', admin: true, projectFolderMade: true };
    expect(pathLevel(files(made), 'files', '/Project/Apps/x')).toBe('read');
    expect(pathLevel(files({ ...made, userId: 'bob' }), 'files', '/Project/Apps/x')).toBe('none');
    expect(pathLevel(files({ ...made, projectFolderMade: false }), 'files', '/Project/Apps/x')).toBe('manage');
  });

  test('a person’s /Project level: write with file write and push, read with file read, else none', () => {
    expect(projectFolderLevelOf({ read: true, write: true, push: true })).toBe('write');
    expect(projectFolderLevelOf({ read: true, write: true, push: false })).toBe('read');
    expect(projectFolderLevelOf({ read: false, write: true, push: true })).toBe('write');
    expect(projectFolderLevelOf({ read: true, write: false, push: true })).toBe('read');
    expect(projectFolderLevelOf({ read: false, write: false, push: true })).toBeNull();
  });

  test('AD98, path_access on: the admin rule manages /Project; a stored share there counts at its level', () => {
    const made = { userId: 'ana', agentId: 'sa-1', admin: true, adminPeople: true, projectFolderMade: true, pathAccess: true };
    expect(pathLevel(files(made), 'files', '/Project/Apps/x')).toBe('manage');
    // The agent `sa-1` (no admin): its share on /Project/Apps.
    const agent = { agentId: 'sa-1', projectFolderMade: true, pathAccess: true };
    expect(pathLevel(files(agent), 'files', '/Project/Apps/x')).toBe('write');
    expect(pathLevel(files(agent), 'files', '/Project/notes.md')).toBe('none');
  });

  test('AD98, a session’s /Project levels: an agent reads with file read and writes memory by the person rule; a session as its person gets the person level', () => {
    const all = { read: true, write: true, push: true };
    expect(sessionProjectFolderLevelsOf('agent', all)).toEqual({ base: 'read', memory: 'write' });
    expect(sessionProjectFolderLevelsOf('agent', { ...all, push: false })).toEqual({ base: 'read', memory: 'read' });
    // No file read: nothing, even with write and push (an agent's memory write needs read too).
    expect(sessionProjectFolderLevelsOf('agent', { ...all, read: false })).toBeNull();
    expect(sessionProjectFolderLevelsOf('service_account', all)).toEqual({ base: 'read', memory: 'write' });
    expect(sessionProjectFolderLevelsOf('borrowed', all)).toEqual({ base: 'write', memory: 'write' });
    expect(sessionProjectFolderLevelsOf('borrowed', { read: true, write: false, push: false })).toEqual({ base: 'read', memory: 'read' });
    expect(sessionProjectFolderLevelsOf('borrowed', { read: false, write: false, push: false })).toBeNull();
  });
});

// ─── path_access on (Drive-style Access Plan A2.2) ─────────────────────────

describe('treePath: config paths in the config tree', () => {
  test('root at the top: agent files beside it are /Config/agents, skills /Config/skills, every other path /Config', () => {
    expect(treePath('agents/alpha.yaml', 'kortix.yaml')).toBe('/Config/agents/alpha.yaml');
    expect(treePath('agents/alpha.yml', 'kortix.yaml')).toBe('/Config/agents/alpha.yml');
    expect(treePath('skills/triage/SKILL.md', 'kortix.yaml')).toBe('/Config/skills/triage/SKILL.md');
    expect(treePath('skills', 'kortix.yaml')).toBe('/Config/skills');
    expect(treePath('workflows/daily.md', 'kortix.yaml')).toBe('/Config/workflows/daily.md');
    expect(treePath('kortix.yaml', 'kortix.yaml')).toBe('/Config/kortix.yaml');
  });

  test('the agent folder holds agent files one level deep, .yaml or .yml only; the rest of it is /Config', () => {
    expect(treePath('agents/sub/alpha.yaml', 'kortix.yaml')).toBe('/Config/agents/sub/alpha.yaml');
    expect(treePath('agents/alpha.md', 'kortix.yaml')).toBe('/Config/agents/alpha.md');
    expect(treePath('agents', 'kortix.yaml')).toBe('/Config/agents');
    expect(treePath('agentsmith/alpha.yaml', 'kortix.yaml')).toBe('/Config/agentsmith/alpha.yaml');
  });

  test('root in a folder (#14151): the agent and skill folders beside it are /Config/agents and /Config/skills; the repository root\'s are /Config', () => {
    const nested = 'config/kortix.yaml';
    expect(treePath('config/agents/alpha.yaml', nested)).toBe('/Config/agents/alpha.yaml');
    expect(treePath('agents/alpha.yaml', nested)).toBe('/Config/agents/alpha.yaml');
    expect(treePath('config/kortix.yaml', nested)).toBe('/Config/config/kortix.yaml');
    expect(treePath('config/skills/triage/SKILL.md', nested)).toBe('/Config/skills/triage/SKILL.md');
    expect(treePath('config/skills', nested)).toBe('/Config/skills');
    expect(treePath('skills/triage/SKILL.md', nested)).toBe('/Config/skills/triage/SKILL.md');
    expect(treePath('config/skillset/a.md', nested)).toBe('/Config/config/skillset/a.md');
    // At the top, the skills folder beside the root is the repository's own.
    expect(treePath('skills/triage/SKILL.md', 'kortix.yaml')).toBe('/Config/skills/triage/SKILL.md');
  });
});

/** `may` holding exactly `actions`. */
const holds = (...actions: string[]) => (action: string) => actions.includes(action);

describe('roleRule: today\'s write action decides, per top folder', () => {
  test('/Config/agents: manage with project.agent.write, else read', () => {
    expect(roleRule(holds(AGENT), 'agents/alpha.yaml', '/Config/agents/alpha.yaml')).toBe('manage');
    expect(roleRule(holds(SKILL, FILE), 'agents/alpha.yaml', '/Config/agents/alpha.yaml')).toBe('read');
  });

  test('/Config/skills: write with project.skill.write, else read', () => {
    expect(roleRule(holds(SKILL), 'skills/triage/SKILL.md', '/Config/skills/triage/SKILL.md')).toBe('write');
    expect(roleRule(holds(AGENT, FILE), 'skills/triage/SKILL.md', '/Config/skills/triage/SKILL.md')).toBe('read');
  });

  test('/Config: the action of the config path (project.file.write); a path in /Config/agents takes project.agent.write (AD81)', () => {
    expect(roleRule(holds(FILE), 'workflows/daily.md', '/Config/workflows/daily.md')).toBe('write');
    expect(roleRule(holds(AGENT, SKILL), 'workflows/daily.md', '/Config/workflows/daily.md')).toBe('read');
    expect(roleRule(holds(AGENT), 'agents/alpha.md', '/Config/agents/alpha.md')).toBe('manage');
    expect(roleRule(holds(FILE), 'agents/alpha.md', '/Config/agents/alpha.md')).toBe('read');
  });

  test('root in a folder: an agent file beside it takes project.agent.write, as agents/<n>.yaml does; flag off, check 2 still asks project.file.write', () => {
    expect(configWriteAction('config/agents/alpha.yaml')).toBe(FILE);
    expect(roleRule(holds(AGENT), 'config/agents/alpha.yaml', '/Config/agents/alpha.yaml')).toBe('manage');
    expect(roleRule(holds(FILE), 'config/agents/alpha.yaml', '/Config/agents/alpha.yaml')).toBe('read');
  });

  test('root in a folder: an agent file there takes project.agent.write, as beside a root at the top; manage with it, read without it', () => {
    const root = 'config/kortix.yaml';
    expect(configWriteAction('config/agents/alpha.yaml', root)).toBe(AGENT);
    expect(roleRule(holds(AGENT), 'config/agents/alpha.yaml', '/Config/agents/alpha.yaml', true, root)).toBe('manage');
    expect(roleRule(holds(FILE), 'config/agents/alpha.yaml', '/Config/agents/alpha.yaml', true, root)).toBe('read');
    expect(agentRule(holds(AGENT), 'config/agents/alpha.yaml', '/Config/agents/alpha.yaml', true, root)).toBe('manage');
    expect(roleRule(holds(AGENT), 'config/agents/alpha.md', '/Config/config/agents/alpha.md', true, root)).toBe('write');
    expect(roleRule(holds(FILE), 'config/agents/alpha.md', '/Config/config/agents/alpha.md', true, root)).toBe('read');
    expect(roleRule(holds(SKILL), 'config/skills/triage/SKILL.md', '/Config/config/skills/triage/SKILL.md', true, root)).toBe('write');
  });
});

describe('agentRule: its list ∩ ceiling holds the path\'s write action, or it reads', () => {
  const paths: Array<[string, string, string]> = [
    ['agents/alpha.yaml', '/Config/agents/alpha.yaml', AGENT],
    ['skills/triage/SKILL.md', '/Config/skills/triage/SKILL.md', SKILL],
    ['workflows/daily.md', '/Config/workflows/daily.md', FILE],
  ];
  for (const [path, tree, action] of paths) {
    test(`${path}: write (manage in /Config/agents) with ${action}, read without it`, () => {
      const up = action === AGENT ? 'manage' : 'write';
      expect(agentRule(holds(action), path, tree)).toBe(up);
      expect(agentRule(holds(AGENT, SKILL, FILE), path, tree)).toBe(up);
      expect(agentRule(holds(...[AGENT, SKILL, FILE].filter((a) => a !== action)), path, tree)).toBe('read');
      expect(agentRule(holds(), path, tree)).toBe('read');
    });
  }
});

describe('configPrincipalKind: the principal behind a credential', () => {
  const session = (extra: Partial<Extract<Credential, { kind: 'agent_session' }>>): Credential => ({
    kind: 'agent_session',
    tokenId: 't',
    projectId: 'p',
    sessionId: 's',
    agentGrant: null,
    serviceAccountId: 'sa',
    activated: false,
    ...extra,
  });

  test('people, service accounts, agents and borrowed sessions', () => {
    expect(configPrincipalKind({ kind: 'jwt' }, null)).toBe('person');
    expect(configPrincipalKind({ kind: 'pat', tokenId: 't', projectId: null }, { sessionId: null, agentGrant: null })).toBe('person');
    expect(configPrincipalKind({ kind: 'pat', tokenId: 't', projectId: null }, null)).toBe('person');
    expect(configPrincipalKind({ kind: 'pat', tokenId: 't', projectId: 'p' }, { sessionId: 's', agentGrant: null })).toBe('borrowed');
    expect(configPrincipalKind({ kind: 'pat', tokenId: 't', projectId: 'p' }, { sessionId: null, agentGrant: { agent: 'mykortix', permissions: 'all', connectors: 'all', env: 'all' } })).toBe('borrowed');
    expect(configPrincipalKind({ kind: 'service_account', serviceAccountId: 'sa' }, null)).toBe('service_account');
    expect(configPrincipalKind(session({ agentPrincipal: true }), null)).toBe('agent');
    // An agent key: no session, governed.
    expect(configPrincipalKind(session({ sessionId: null, serviceAccountKey: true, agentPrincipal: true }), null)).toBe('agent');
    // A bot key: no session, no governed grant.
    expect(configPrincipalKind(session({ sessionId: null, serviceAccountKey: true }), null)).toBe('service_account');
    // A session that is no governed agent and is not activated acts as its launcher.
    expect(configPrincipalKind(session({}), null)).toBe('borrowed');
    // An activated session (its service account has a role) acts as its agent; an activated bot key stays a service account.
    expect(configPrincipalKind(session({ activated: true }), null)).toBe('agent');
    expect(configPrincipalKind(session({ activated: true, sessionId: null, serviceAccountKey: true }), null)).toBe('service_account');
    expect(configPrincipalKind({ kind: 'sandbox' }, null)).toBe('person');
  });
});

describe('grantLevel: a grant covers its path and below it', () => {
  const grants: FolderGrant[] = [
    { path: '/Config/workflows', level: 'read', principalType: 'user', principalId: 'ana' },
    { path: '/Config/workflows/team', level: 'write', principalType: 'user', principalId: 'ana' },
    { path: '/Config/agents/alpha.yaml', level: 'manage', principalType: 'user', principalId: 'ana' },
  ];

  test('a folder grant reaches every depth below it; a deeper grant raises its own subtree only', () => {
    expect(grantLevel(grants, '/Config/workflows/daily.md')).toBe('read');
    expect(grantLevel(grants, '/Config/workflows/team/a/b.md')).toBe('write');
    expect(grantLevel(grants, '/Config/workflows/teammate.md')).toBe('read');
  });

  test('a file grant covers that file alone', () => {
    expect(grantLevel(grants, '/Config/agents/alpha.yaml')).toBe('manage');
    expect(grantLevel(grants, '/Config/agents/beta.yaml')).toBe('none');
    expect(grantLevel(grants, '/Config/agents/alpha.yaml.bak')).toBe('none');
    expect(grantLevel(grants, '/Config/agents')).toBe('none');
  });

  test('a grant on /Config reaches every path of the config, the agent and skills folders included (AD81)', () => {
    const root: FolderGrant[] = [{ path: '/Config', level: 'read', principalType: 'user', principalId: 'ana' }];
    for (const tree of ['/Config', '/Config/kortix.yaml', '/Config/agents', '/Config/agents/beta.yaml', '/Config/skills/triage/SKILL.md', '/Config/workflows/a.md']) {
      expect([tree, grantLevel(root, tree)]).toEqual([tree, 'read']);
    }
    expect(grantLevel(root, '/Configs/a.md')).toBe('none');
    expect(grantLevel(root, '/Agents/alpha')).toBe('none');
  });

  test('no grant: none', () => {
    expect(grantLevel([], '/Config/skills/triage/SKILL.md')).toBe('none');
  });
});

describe('configAccessLevel: the best of the rule and the grants', () => {
  const access = (kind: ConfigAccessFacts['kind'], grants: FolderGrant[] = [], root = 'kortix.yaml'): ConfigAccessFacts => ({ kind, root, grants });
  const facts = (writes: string[], hidden: ConfigPathFacts['hidden'] = null) => ({ writes: new Set(writes), hidden });

  test('a grant raises a path the rule reads; the rule keeps a level above a grant', () => {
    const grants: FolderGrant[] = [{ path: '/Config/skills/triage', level: 'write', principalType: 'user', principalId: 'ana' }];
    expect(configAccessLevel('skills/triage/SKILL.md', facts([]), access('person', grants))).toBe('write');
    expect(configAccessLevel('skills/other/SKILL.md', facts([]), access('person', grants))).toBe('read');
    const low: FolderGrant[] = [{ path: '/Config/agents', level: 'read', principalType: 'user', principalId: 'ana' }];
    expect(configAccessLevel('agents/alpha.yaml', facts([AGENT]), access('person', low))).toBe('manage');
  });

  test('the read scope takes the rule away; a grant still opens the path', () => {
    const hidden = (path: string) => path === 'agents/closed.yaml';
    expect(configAccessLevel('agents/closed.yaml', facts([AGENT], hidden), access('person'))).toBe('none');
    const grants: FolderGrant[] = [{ path: '/Config/agents/closed.yaml', level: 'read', principalType: 'user', principalId: 'ana' }];
    expect(configAccessLevel('agents/closed.yaml', facts([AGENT], hidden), access('person', grants))).toBe('read');
  });

  test('a borrowed session resolves as the person it acts for, at every path, for every set of write actions', () => {
    const paths = ['agents/alpha.yaml', 'agents/alpha.md', 'skills/triage/SKILL.md', 'workflows/daily.md', 'kortix.yaml', 'agents', 'skills'];
    const grants: FolderGrant[] = [{ path: '/Config/workflows', level: 'write', principalType: 'user', principalId: 'ana' }];
    for (const writes of subsets([AGENT, SKILL, FILE])) {
      for (const path of paths) {
        expect([path, writes, configAccessLevel(path, facts(writes), access('borrowed', grants))]).toEqual([path, writes, configAccessLevel(path, facts(writes), access('person', grants))]);
      }
    }
  });
});

describe('the read terms of the rule (A4.1): /Config/agents reads with no action, /Config/skills and /Config need project.file.read', () => {
  const access = (kind: ConfigAccessFacts['kind'], fileRead?: boolean, grants: FolderGrant[] = []): ConfigAccessFacts => ({ kind, root: 'kortix.yaml', grants, ...(fileRead === undefined ? {} : { fileRead }) });
  const facts = (writes: string[], hidden: ConfigPathFacts['hidden'] = null) => ({ writes: new Set(writes), hidden });

  test('without project.file.read and below write: an agent file reads, a skill file and every other config file are none', () => {
    for (const rule of [roleRule, agentRule]) {
      expect(rule(holds(), 'agents/alpha.yaml', '/Config/agents/alpha.yaml', false)).toBe('read');
      expect(rule(holds(), 'skills/triage/SKILL.md', '/Config/skills/triage/SKILL.md', false)).toBe('none');
      expect(rule(holds(), 'workflows/daily.md', '/Config/workflows/daily.md', false)).toBe('none');
      expect(rule(holds(), 'kortix.yaml', '/Config/kortix.yaml', false)).toBe('none');
      expect(rule(holds(), 'agents/alpha.md', '/Config/agents/alpha.md', false)).toBe('read');
    }
  });

  test('a write action decides before the read term: write (manage on an agent file) with or without project.file.read', () => {
    for (const rule of [roleRule, agentRule]) {
      expect(rule(holds(AGENT), 'agents/alpha.yaml', '/Config/agents/alpha.yaml', false)).toBe('manage');
      expect(rule(holds(SKILL), 'skills/triage/SKILL.md', '/Config/skills/triage/SKILL.md', false)).toBe('write');
      expect(rule(holds(FILE), 'workflows/daily.md', '/Config/workflows/daily.md', false)).toBe('write');
    }
  });

  test('with project.file.read, or a decision point that asked its own read right (fileRead absent): read, as today', () => {
    for (const path of ['agents/alpha.yaml', 'skills/triage/SKILL.md', 'workflows/daily.md', 'kortix.yaml']) {
      expect(configAccessLevel(path, facts([]), access('person', true))).toBe('read');
      expect(configAccessLevel(path, facts([]), access('person'))).toBe('read');
      expect(configAccessLevel(path, facts([]), access('agent'))).toBe('read');
    }
    expect(configAccessLevel('workflows/daily.md', facts([]), access('person', false))).toBe('none');
    expect(configAccessLevel('workflows/daily.md', facts([]), access('agent', false))).toBe('none');
  });

  test('the usable term (`hidden`) closes the path whatever the read term; a grant opens it, and opens a path the read term closes', () => {
    const hidden = (path: string) => path.startsWith('skills/triage/');
    expect(configAccessLevel('skills/triage/SKILL.md', facts([SKILL], hidden), access('person', true))).toBe('none');
    const grants: FolderGrant[] = [
      { path: '/Config/skills/triage', level: 'read', principalType: 'user', principalId: 'ana' },
      { path: '/Config/workflows', level: 'read', principalType: 'user', principalId: 'ana' },
    ];
    expect(configAccessLevel('skills/triage/SKILL.md', facts([], hidden), access('person', true, grants))).toBe('read');
    expect(configAccessLevel('workflows/daily.md', facts([]), access('person', false, grants))).toBe('read');
    expect(configAccessLevel('tools/x.ts', facts([]), access('person', false, grants))).toBe('none');
  });
});

/** Every subset of `items`. */
function subsets<T>(items: T[]): T[][] {
  return items.reduce<T[][]>((all, item) => [...all, ...all.map((s) => [...s, item])], [[]]);
}

describe('flag off: today\'s function, untouched; flag on with no grant: the same write answers', () => {
  const paths = [
    'agents/alpha.yaml',
    'agents/alpha.md',
    'agents/sub/alpha.yaml',
    'agents',
    'skills/triage/SKILL.md',
    'skills',
    'workflows/daily.md',
    'tools/fetch.ts',
    'kortix.yaml',
    'config/agents/alpha.yaml',
    'config/agents/alpha.md',
    'config/skills/triage/SKILL.md',
    'config/workflows/daily.md',
    'harnesses/opencode/opencode.json',
  ];

  test('facts without `access` answer by today\'s rule: config has no manage, every path below write reads', () => {
    expect(pathLevel(config([AGENT, SKILL, FILE]), 'config', 'agents/alpha.yaml')).toBe('write');
    expect(pathLevel(config([FILE]), 'config', 'config/agents/alpha.yaml')).toBe('write');
    expect(pathLevel(config([AGENT], null, 'config/kortix.yaml'), 'config', 'config/agents/alpha.yaml')).toBe('write');
    expect(pathLevel(config([FILE], null, 'config/kortix.yaml'), 'config', 'config/agents/alpha.yaml')).toBe('read');
    expect(pathLevel(config([]), 'config', 'agents/alpha.yaml')).toBe('read');
  });

  test('for every principal kind, root and set of write actions, write or not is today\'s answer, beside a root at the top and in a folder (#14151)', () => {
    for (const root of ['kortix.yaml', 'config/kortix.yaml']) {
      for (const kind of ['person', 'service_account', 'agent', 'borrowed'] as const) {
        for (const writes of subsets([AGENT, SKILL, FILE])) {
          for (const path of paths) {
            const today = pathLevelAtLeast(pathLevel(config(writes, null, root), 'config', path), 'write');
            const on = pathLevelAtLeast(pathLevel({ config: { writes: new Set(writes), hidden: null, access: { kind, root, grants: [] } } }, 'config', path), 'write');
            expect([root, kind, writes, path, on]).toEqual([root, kind, writes, path, today]);
          }
        }
      }
    }
  });
});

describe('levelTreePath: a path of the agents folder takes its agent file\'s level', () => {
  test('the agent file, its prompt and its folder take /Config/agents/<n>.yaml; `agents` takes /Config/agents; every other path its own tree path', () => {
    expect(levelTreePath('agents/alpha.yaml', 'kortix.yaml')).toBe('/Config/agents/alpha.yaml');
    expect(levelTreePath('agents/alpha.yml', 'kortix.yaml')).toBe('/Config/agents/alpha.yml');
    expect(levelTreePath('agents/alpha.md', 'kortix.yaml')).toBe('/Config/agents/alpha.yaml');
    expect(levelTreePath('agents/alpha/prompt.md', 'kortix.yaml')).toBe('/Config/agents/alpha.yaml');
    expect(levelTreePath('agents/sub/alpha.yaml', 'kortix.yaml')).toBe('/Config/agents/sub.yaml');
    expect(levelTreePath('agents', 'kortix.yaml')).toBe('/Config/agents');
    expect(levelTreePath('agents/.hidden', 'kortix.yaml')).toBe('/Config/agents');
    expect(levelTreePath('agentsmith/alpha.md', 'kortix.yaml')).toBe('/Config/agentsmith/alpha.md');
    expect(levelTreePath('skills/triage/SKILL.md', 'kortix.yaml')).toBe('/Config/skills/triage/SKILL.md');
    expect(levelTreePath('prompts/x.md', 'kortix.yaml')).toBe('/Config/prompts/x.md');
    // The Files tree still shows the prompt where treePath puts it.
    expect(treePath('agents/alpha.md', 'kortix.yaml')).toBe('/Config/agents/alpha.md');
    expect(levelTreeOf('/Config/agents/alpha.md', 'kortix.yaml')).toBe('/Config/agents/alpha.yaml');
    expect(levelTreeOf('/Config/agents', 'kortix.yaml')).toBe('/Config/agents');
    expect(levelTreeOf('/Config/prompts/x.md', 'kortix.yaml')).toBe('/Config/prompts/x.md');
    expect(levelTreeOf('/Config/agents', 'kortix.yaml')).toBe('/Config/agents');
  });

  test('an agent\'s prompt takes its agent file\'s level: another agent\'s grant never opens it; its own, /Config/agents and /Config do (AD81); the closed-agent scope hides it from the rule', () => {
    const facts = { writes: new Set<string>(), hidden: null };
    const grant = (path: string): FolderGrant[] => [{ path, level: 'write', principalType: 'user', principalId: 'ana' }];
    const person = (grants: FolderGrant[], fileRead = false): ConfigAccessFacts => ({ kind: 'person', root: 'kortix.yaml', grants, fileRead });
    const hidden = { writes: new Set<string>(), hidden: () => true };
    for (const path of ['agents/alpha.md', 'agents/alpha/prompt.md']) {
      expect([path, configAccessLevel(path, facts, person(grant('/Config/agents/beta.yaml')))]).toEqual([path, 'read']);
      expect([path, configAccessLevel(path, facts, person(grant('/Config/agents/alpha.md')))]).toEqual([path, 'read']);
      expect([path, configAccessLevel(path, facts, person(grant('/Config/agents/alpha.yaml')))]).toEqual([path, 'write']);
      expect([path, configAccessLevel(path, facts, person(grant('/Config/agents')))]).toEqual([path, 'write']);
      expect([path, configAccessLevel(path, facts, person(grant('/Config')))]).toEqual([path, 'write']);
      expect([path, configAccessLevel(path, hidden, person(grant('/Config/agents/beta.yaml')))]).toEqual([path, 'none']);
      expect([path, configAccessLevel(path, hidden, person(grant('/Config/agents/alpha.yaml')))]).toEqual([path, 'write']);
    }
  });
});

describe('configPathOf: the inverse of treePath, for the Files tree', () => {
  test('every config path comes back from its tree path: /Config/<path>, path for path (AD81)', () => {
    const paths: Array<[string, string]> = [
      ['agents/alpha.yaml', 'kortix.yaml'],
      ['agents/alpha.yml', 'kortix.yaml'],
      ['agents/alpha.md', 'kortix.yaml'],
      ['agents/sub/alpha.yaml', 'kortix.yaml'],
      ['skills/triage/SKILL.md', 'kortix.yaml'],
      ['skills/triage', 'kortix.yaml'],
      ['workflows/daily.md', 'kortix.yaml'],
      ['kortix.yaml', 'kortix.yaml'],
      ['README.md', 'kortix.yaml'],
    ];
    for (const [path, root] of paths) expect([path, root, configPathOf(treePath(path, root), root)]).toEqual([path, root, path]);
  });

  test('a tree path no config path maps to: null', () => {
    for (const path of ['agents/alpha.yaml', 'agents/alpha.md', 'skills/triage/SKILL.md', 'workflows/daily.md', 'README.md']) expect(treePath(path, 'kortix.yaml')).toBe(`/Config/${path}`);
    for (const tree of ['/Config/agents', '/Config/skills', '/Config', '/Config/../x', '/Project/a.md', '/agents/alpha.yaml', '/Agents/alpha.yaml', '/Agents/alpha', '/Skills/triage']) {
      expect([tree, configPathOf(tree, 'kortix.yaml')]).toEqual([tree, null]);
    }
  });
});

describe('the seed invariant: a seeded agent\'s level equals its live level, at every path, for every action set; another agent\'s file only with `project.agent.write` (AD56)', () => {
  const READ = 'project.file.read';
  // The agent is `alpha`. A skill remove also needs write on `agents` (configWriteTargets): the skill-remove target.
  const layouts: Array<{ root: string; agentFile: string; paths: string[] }> = [
    {
      root: 'kortix.yaml',
      agentFile: 'agents/alpha.yaml',
      paths: [
        'agents',
        'agents/alpha.yaml',
        'agents/alpha.md',
        'agents/alpha/prompt.md',
        'agents/beta.yaml',
        'agents/beta.md',
        ...writeTargetsOf('skills/triage/SKILL.md', 'remove'),
        'skills/triage',
        'skills',
        'prompts/x.md',
        'workflows/daily.md',
        'kortix.yaml',
        'README.md',
        'notes/team/a.md',
      ],
    },
  ];
  const combos = subsets([AGENT, SKILL, FILE, READ, 'automerge']);

  for (const { root, agentFile, paths } of layouts) {
    test(`root ${root}: ${paths.length} paths × ${combos.length} action sets (agent.write, skill.write, file.write, file.read, automerge)`, () => {
      expect(levelTreePath(agentFile, root)).toBe('/Config/agents/alpha.yaml');
      for (const held of combos) {
        const may = (action: string) => held.includes(action);
        const automerge = held.includes('automerge');
        // The seed lists the repository's top entries (AD81): the rest takes its level entry by entry.
        const restTrees = configRestTrees(root, [...new Set(paths.map((path) => path.split('/')[0]!))]);
        const seededGrants = agentSeedGrants(agentSeedLevels(may, automerge), levelTreePath(agentFile, root), restTrees).map(
          (g): FolderGrant => ({ ...g, principalType: 'agent', principalId: 'sa-alpha' }),
        );
        const seeded: ConfigAccessFacts = { kind: 'agent', root, grants: seededGrants, seeded: true };
        // The live agent rule, the automerge term included (agentSeedLevels): a write action counts with automerge only.
        const live: ConfigAccessFacts = { kind: 'agent', root, grants: [], fileRead: may(READ) };
        const liveWrites = new Set([AGENT, SKILL, FILE].filter((a) => may(a) && automerge));
        for (const path of paths) {
          const atSeed = configAccessLevel(path, { writes: new Set(held), hidden: null }, seeded);
          const atLive = configAccessLevel(path, { writes: liveWrites, hidden: null }, live);
          // AD56: an agent that may not edit agents starts with its own file only.
          const tree = levelTreePath(path, root);
          const anothers = (tree === '/Config/agents' || tree.startsWith('/Config/agents/')) && tree !== '/Config/agents/alpha.yaml';
          expect([root, path, held, atSeed]).toEqual([root, path, held, anothers && !may(AGENT) ? 'none' : atLive]);
        }
      }
    });
  }
});

describe('AD81: the seed holds one level per area below one /Config folder', () => {
  const rest = configRestTrees('kortix.yaml', ['README.md', 'agents', 'kortix.yaml', 'notes', 'skills', 'workflows']);

  test('the rest is the root manifest, the fixed folders and every other top entry; never the agent or skills folder', () => {
    expect(rest).toEqual([
      '/Config/kortix.yaml',
      '/Config/workflows',
      '/Config/tools',
      '/Config/evals',
      '/Config/prompts',
      '/Config/commands',
      '/Config/connectors',
      '/Config/triggers',
      '/Config/harnesses/opencode',
      '/Config/.kortix/opencode',
      '/Config/app-configs',
      '/Config/environments',
      '/Config/extensions',
      '/Config/README.md',
      '/Config/notes',
    ]);
  });

  test('/Config takes the lowest area level; an area above it gets its own row; a level never reaches another area', () => {
    // A typical agent: no project.agent.write, reads skills and the rest.
    const typical = nestedAreaRows({ agents: 'none', skills: 'read', config: 'read' }, rest);
    expect(typical).toEqual([{ path: '/Config/skills', level: 'read' }, ...rest.map((path) => ({ path, level: 'read' as const }))]);
    expect(grantLevel(typical, '/Config/agents/beta.yaml')).toBe('none');
    // Every area at read or above: /Config at read, and each higher area on its own.
    const editor = nestedAreaRows({ agents: 'manage', skills: 'write', config: 'read' }, rest);
    expect(editor).toEqual([
      { path: '/Config', level: 'read' },
      { path: '/Config/agents', level: 'manage' },
      { path: '/Config/skills', level: 'write' },
    ]);
    expect(grantLevel(editor, '/Config/workflows/a.md')).toBe('read');
    expect(nestedAreaRows({ agents: 'none', skills: 'none', config: 'none' }, rest)).toEqual([]);
  });

  test('an agent always reads its own file (AD56), whatever its folder rows; a read-only seed caps every level at read (AD27)', () => {
    const own = '/Config/agents/alpha.yaml';
    expect(agentSeedGrants({ agents: 'none', skills: 'read', config: 'read' }, own, rest)).toContainEqual({ path: own, level: 'read' });
    expect(agentSeedGrants({ agents: 'read', skills: 'read', config: 'read' }, own, rest)).toEqual([{ path: '/Config', level: 'read' }, { path: own, level: 'read' }]);
    expect(agentSeedGrants({ agents: 'manage', skills: 'write', config: 'write' }, own, rest, true)).toEqual([{ path: '/Config', level: 'read' }, { path: own, level: 'read' }]);
  });

  test('general access: the workspace row nests the same way; a role row only where the role gets more', () => {
    const member = new Set(['project.file.read']);
    const manager = { roleId: 'role-manager', actions: new Set([AGENT, SKILL, FILE, 'project.file.read']) };
    const rows = generalSeedRows(member, [manager], rest);
    expect(rows).toEqual([
      { audience: 'workspace', roleId: null, path: '/Config', level: 'read' },
      { audience: 'role', roleId: 'role-manager', path: '/Config', level: 'write' },
      { audience: 'role', roleId: 'role-manager', path: '/Config/agents', level: 'manage' },
    ]);
    for (const row of rows) expect([row.path, isGeneralRoleTree(row.path)]).toEqual([row.path, true]);
  });

  test('general access over a workspace that reads only /Config/agents: a role that reads every file is one /Config read row, not one per rest tree', () => {
    const reader = { roleId: 'role-reader', actions: new Set(['project.file.read']) };
    const writer = { roleId: 'role-writer', actions: new Set([AGENT, SKILL]) };
    const skills = { roleId: 'role-skills', actions: new Set([SKILL, 'project.file.read']) };
    expect(generalSeedRows(new Set(), [reader, writer, skills], rest)).toEqual([
      { audience: 'workspace', roleId: null, path: '/Config/agents', level: 'read' },
      { audience: 'role', roleId: 'role-reader', path: '/Config', level: 'read' },
      { audience: 'role', roleId: 'role-writer', path: '/Config/agents', level: 'manage' },
      { audience: 'role', roleId: 'role-writer', path: '/Config/skills', level: 'write' },
      { audience: 'role', roleId: 'role-skills', path: '/Config', level: 'read' },
      { audience: 'role', roleId: 'role-skills', path: '/Config/skills', level: 'write' },
    ]);
  });

  test('a role row stands on an area folder or an entry of /Config; the workspace row anywhere', () => {
    for (const tree of ['/Config', '/Config/agents', '/Config/skills', '/Config/kortix.yaml', '/Config/workflows', '/Config/README.md']) expect([tree, isGeneralRoleTree(tree)]).toEqual([tree, true]);
    for (const tree of ['/Config/workflows/a.md', '/Config/agents/alpha.yaml', '/Config/skills/pdf', '/Agents', '/Skills', '/Configs']) expect([tree, isGeneralRoleTree(tree)]).toEqual([tree, false]);
  });
});

describe('a workspace key\'s scope caps what a config grant gives', () => {
  const grants: FolderGrant[] = [{ path: '/Config/workflows', level: 'write', principalType: 'user', principalId: 'ana' }];
  const facts = { writes: new Set<string>(), hidden: null };

  test('no key scope: the grant gives write; a scope without the write action: read at most; with it: write; without project.file.read, or refused the read by IAM: none', () => {
    const person = (keyScopes?: ConfigAccessFacts['keyScopes'], fileRead?: boolean): ConfigAccessFacts => ({
      kind: 'person',
      root: 'kortix.yaml',
      grants,
      ...(keyScopes ? { keyScopes } : {}),
      ...(fileRead === undefined ? {} : { fileRead }),
    });
    expect(configAccessLevel('workflows/x.md', facts, person())).toBe('write');
    expect(configAccessLevel('workflows/x.md', facts, person({ permissions: ['project.file.read', 'project.gitops.push'] }))).toBe('read');
    expect(configAccessLevel('workflows/x.md', facts, person({ preset: 'read' }))).toBe('read');
    expect(configAccessLevel('workflows/x.md', facts, person({ permissions: ['project.file.read', 'project.file.write'] }))).toBe('write');
    // A key that may not read files reads nothing through a grant, as the raw read routes (F2).
    expect(configAccessLevel('workflows/x.md', facts, person({ permissions: ['project.file.write'] }, false))).toBe('none');
    expect(configAccessLevel('workflows/x.md', facts, person({ permissions: ['project.session.read'] }, false))).toBe('none');
    expect(configAccessLevel('workflows/x.md', facts, person({ permissions: ['project.file.read', 'project.file.write'] }, false))).toBe('none');
    // No key scope: IAM's read answer does not move a grant (S4: the grant stands for the read).
    expect(configAccessLevel('workflows/x.md', facts, person(undefined, false))).toBe('write');
    expect(grantWithinScope('write', '/Config/workflows', FILE, { permissions: ['project.file.read'] })).toBe('read');
    expect(grantWithinScope('write', '/Config/workflows', FILE, { permissions: ['workspace.read'] })).toBe('none');
    expect(grantWithinScope('read', '/Config/skills/triage', SKILL, { permissions: ['workspace.read'] })).toBe('none');
    expect(grantWithinScope('read', '/Config/workflows', FILE, { permissions: ['project.file.read'] }, false)).toBe('none');
    // /Config/agents reads with no file read (every member reads the agents): only the write action caps a grant there.
    expect(grantWithinScope('manage', '/Config/agents/alpha.yaml', AGENT, { permissions: ['workspace.read'] })).toBe('read');
    expect(grantWithinScope('manage', '/Config/agents/alpha.yaml', AGENT, null)).toBe('manage');
    expect(grantWithinScope('manage', '/Config', FILE, null, false)).toBe('manage');
  });
});

describe('AD77: an agent whose own rules leave project.file.read out reads no config path outside /Config/agents, whatever is shared with it', () => {
  const shared: FolderGrant[] = [
    { path: '/Config/workflows/daily.md', level: 'read', principalType: 'agent', principalId: 'sa' },
    { path: '/Config/workflows/weekly.md', level: 'write', principalType: 'agent', principalId: 'sa' },
    { path: '/Config/skills/triage', level: 'manage', principalType: 'agent', principalId: 'sa' },
    { path: '/Config/agents/alpha.yaml', level: 'read', principalType: 'agent', principalId: 'sa' },
  ];
  const agent = (fileRead: boolean): ConfigAccessFacts => ({ kind: 'agent', root: 'kortix.yaml', grants: shared, fileRead, seeded: true });
  const facts = { writes: new Set<string>(), hidden: null };

  test('configAccessLevel: none in /Config and /Config/skills, the grant in /Config/agents; with project.file.read every grant counts', () => {
    expect(configAccessLevel('workflows/daily.md', facts, agent(false))).toBe('none');
    expect(configAccessLevel('workflows/weekly.md', facts, agent(false))).toBe('none');
    expect(configAccessLevel('skills/triage/SKILL.md', facts, agent(false))).toBe('none');
    expect(configAccessLevel('agents/alpha.yaml', facts, agent(false))).toBe('read');
    expect(configAccessLevel('workflows/daily.md', facts, agent(true))).toBe('read');
    expect(configAccessLevel('workflows/weekly.md', facts, agent(true))).toBe('write');
    expect(configAccessLevel('skills/triage/SKILL.md', facts, agent(true))).toBe('manage');
  });

  test('a person keeps what is shared with them without project.file.read (the cap is the agent\'s own rules, not a role)', () => {
    const person: ConfigAccessFacts = { kind: 'person', root: 'kortix.yaml', grants: shared.map((g) => ({ ...g, principalType: 'user' as const, principalId: 'ana' })), fileRead: false };
    expect(configAccessLevel('workflows/daily.md', facts, person)).toBe('read');
    expect(configAccessLevel('skills/triage/SKILL.md', facts, person)).toBe('manage');
  });

  test('configTreeTopLevel: a grant on /Config or /Config/skills gives the agent none there; /Config reaches /Config/agents (AD81)', () => {
    const tops: FolderGrant[] = [
      { path: '/Config', level: 'write', principalType: 'agent', principalId: 'sa' },
      { path: '/Config/skills', level: 'read', principalType: 'agent', principalId: 'sa' },
      { path: '/Config/agents', level: 'read', principalType: 'agent', principalId: 'sa' },
    ];
    const at = (fileRead: boolean) => Object.fromEntries(['/Config/agents', '/Config/skills', '/Config'].map((top) => [top, configTreeTopLevel(top, new Set(), { kind: 'agent', root: 'kortix.yaml', grants: tops, fileRead, seeded: true })]));
    expect(at(false)).toEqual({ '/Config/agents': 'write', '/Config/skills': 'none', '/Config': 'none' });
    expect(at(true)).toEqual({ '/Config/agents': 'write', '/Config/skills': 'write', '/Config': 'write' });
  });

  test('configShareLevel: the access dialog answers the same, from IAM\'s project.file.read for the agent', () => {
    const at = (tree: string, may: (action: string) => boolean) => configShareLevel(tree, 'kortix.yaml', may, { kind: 'agent', grants: shared, seeded: true });
    expect(at('/Config/workflows/daily.md', holds())).toBe('none');
    expect(at('/Config/skills/triage', holds())).toBe('none');
    expect(at('/Config/agents/alpha.yaml', holds())).toBe('read');
    expect(at('/Config/workflows/daily.md', holds('project.file.read'))).toBe('read');
    expect(at('/Config/skills/triage', holds('project.file.read'))).toBe('manage');
  });
});

describe('configShareLevel: the read scope and the key scope', () => {
  const may = holds(AGENT, 'project.file.read');
  const person = (grants: FolderGrant[] = [], keyScopes?: ConfigAccessFacts['keyScopes']) => ({ kind: 'person' as const, grants, ...(keyScopes ? { keyScopes } : {}) });
  const self: FolderGrant[] = [{ path: '/Config/agents', level: 'manage', principalType: 'user', principalId: 'ana' }];

  test('a closed agent\'s file: none by the rule, a grant opens it; /Config/agents while an agent is closed: write by the rule, never manage', () => {
    expect(configShareLevel('/Config/agents/hidden.yaml', 'kortix.yaml', may, person())).toBe('manage');
    expect(configShareLevel('/Config/agents/hidden.yaml', 'kortix.yaml', may, person(), { closed: true, holdsClosed: false })).toBe('none');
    expect(configShareLevel('/Config/agents/hidden.yaml', 'kortix.yaml', may, person(self), { closed: true, holdsClosed: false })).toBe('manage');
    expect(configShareLevel('/Config/agents', 'kortix.yaml', may, person(), { closed: false, holdsClosed: true })).toBe('write');
    expect(configShareLevel('/Config/agents', 'kortix.yaml', may, person())).toBe('manage');
  });

  test('a key scope without the path\'s write action: the grant gives read at most', () => {
    expect(configShareLevel('/Config/agents/alpha.yaml', 'kortix.yaml', holds(), person(self, { permissions: ['workspace.read'] }))).toBe('read');
    expect(configShareLevel('/Config/agents/alpha.yaml', 'kortix.yaml', holds(), person(self, { permissions: [AGENT] }))).toBe('manage');
  });
});

describe('configTreeTopLevel: a top folder of the Files tree takes the rule at its config folder and its grants', () => {
  const access = (fileRead: boolean, grants: FolderGrant[] = [], kind: ConfigAccessFacts['kind'] = 'person'): ConfigAccessFacts => ({ kind, root: 'kortix.yaml', grants, fileRead });
  const tops = (writes: string[], facts: ConfigAccessFacts) => Object.fromEntries(['/Config/agents', '/Config/skills', '/Config'].map((top) => [top, configTreeTopLevel(top, new Set(writes), facts)]));

  test('the read terms of roleRule: /Config/agents reads with no action, /Config/skills and /Config with project.file.read; a write action writes', () => {
    expect(tops([AGENT, SKILL, FILE], access(true))).toEqual({ '/Config/agents': 'manage', '/Config/skills': 'write', '/Config': 'write' });
    expect(tops([], access(false))).toEqual({ '/Config/agents': 'read', '/Config/skills': 'none', '/Config': 'none' });
    expect(tops([], access(true))).toEqual({ '/Config/agents': 'read', '/Config/skills': 'read', '/Config': 'read' });
    expect(tops([SKILL], access(false))).toEqual({ '/Config/agents': 'read', '/Config/skills': 'write', '/Config': 'none' });
    // An agent's live rule is the same rule.
    expect(tops([FILE], access(false, [], 'agent'))).toEqual({ '/Config/agents': 'read', '/Config/skills': 'none', '/Config': 'write' });
  });

  test('a grant on /Config raises every area below it; a grant below an area does not raise it; a path below an area is none here', () => {
    const grants: FolderGrant[] = [
      { path: '/Config', level: 'read', principalType: 'user', principalId: 'ana' },
      { path: '/Config/skills/triage', level: 'write', principalType: 'user', principalId: 'ana' },
    ];
    expect(tops([], access(false, grants))).toEqual({ '/Config/agents': 'read', '/Config/skills': 'read', '/Config': 'read' });
    expect(tops([], access(false, grants.slice(1)))).toEqual({ '/Config/agents': 'read', '/Config/skills': 'none', '/Config': 'none' });
    expect(configTreeTopLevel('/Config/kortix.yaml', new Set([FILE]), access(true))).toBe('none');
  });

  test('a seeded agent (Q5): its grants decide the top folders, its list does not; a key scope caps a grant', () => {
    const seeded = (grants: FolderGrant[] = []): ConfigAccessFacts => ({ kind: 'agent', root: 'kortix.yaml', grants, fileRead: true, seeded: true });
    expect(tops([AGENT, SKILL, FILE], seeded())).toEqual({ '/Config/agents': 'none', '/Config/skills': 'none', '/Config': 'none' });
    const grants: FolderGrant[] = [
      { path: '/Config/agents', level: 'read', principalType: 'agent', principalId: 'sa' },
      { path: '/Config', level: 'write', principalType: 'agent', principalId: 'sa' },
    ];
    expect(tops([AGENT, SKILL, FILE], seeded(grants))).toEqual({ '/Config/agents': 'write', '/Config/skills': 'write', '/Config': 'write' });
    expect(tops([AGENT, SKILL, FILE], seeded(grants.slice(0, 1)))).toEqual({ '/Config/agents': 'read', '/Config/skills': 'none', '/Config': 'none' });
    // A person is not an agent: the seed moves no role rule.
    expect(tops([FILE], { ...access(true), seeded: true })).toEqual({ '/Config/agents': 'read', '/Config/skills': 'read', '/Config': 'write' });
    const configWrite: FolderGrant[] = [{ path: '/Config', level: 'write', principalType: 'user', principalId: 'ana' }];
    expect(tops([], { ...access(true, configWrite), keyScopes: { permissions: ['project.file.read'] } })['/Config']).toBe('read');
    expect(tops([], access(true, configWrite))['/Config']).toBe('write');
  });

  test('/Config is the root too (AD81): an owner or an admin manages it, inside a key scope; an agent never takes the role', () => {
    const owner = (over: Partial<ConfigAccessFacts> = {}): ConfigAccessFacts => ({ ...access(true), ownerOrAdmin: true, ...over });
    expect(tops([FILE], owner())).toEqual({ '/Config/agents': 'read', '/Config/skills': 'read', '/Config': 'manage' });
    expect(tops([], owner({ keyScopes: { permissions: ['project.file.read'] } }))['/Config']).toBe('read');
    expect(tops([], owner({ kind: 'agent' }))['/Config']).toBe('read');
  });

  test('loadConfigTreeWrites asks each config write action once and keeps the ones IAM grants', async () => {
    const asked: string[] = [];
    const writes = await loadConfigTreeWrites(async (action) => {
      asked.push(action);
      return action !== SKILL;
    });
    expect(asked.sort()).toEqual([AGENT, FILE, SKILL].sort());
    expect([...writes].sort()).toEqual([AGENT, FILE].sort());
  });
});

// ─── PR4: the write decision with path_access on ─────────────────────────────

const facts = (over: Partial<WriteLevelFacts> = {}): WriteLevelFacts => ({
  kind: 'person',
  root: 'kortix.yaml',
  grants: [],
  may: () => false,
  automerge: false,
  agent: null,
  holds: () => true,
  ...over,
});

describe('PR4 treeWriteAction and treeLevel: the tree path decides the action', () => {
  test('/Config/skills asks project.skill.write; /Config the config path\'s action', () => {
    expect(treeWriteAction('/Config/skills/triage/SKILL.md', 'kortix.yaml')).toBe(SKILL);
    expect(treeWriteAction('/Config/workflows/daily.md', 'kortix.yaml')).toBe(FILE);
    expect(treeWriteAction('/Config/agents', 'kortix.yaml')).toBe(AGENT);
  });

  test('an agent\'s live rule writes only when it may automerge (T3); a grant still raises it', () => {
    const agent = facts({ kind: 'agent', may: holds(SKILL) });
    expect(treeLevel('/Config/skills/triage/SKILL.md', agent)).toBe('read');
    expect(treeLevel('/Config/skills/triage/SKILL.md', { ...agent, automerge: true })).toBe('write');
    expect(treeLevel('/Config/skills/triage/SKILL.md', { ...agent, grants: [{ path: '/Config/skills', level: 'write' }] })).toBe('write');
  });
});

describe('PR4 with PR6b: the write decision takes the level tree path, the seed and the key scope', () => {
  const grant = (path: string, level: FolderGrant['level'] = 'write') => ({ path, level });

  test('an agent\'s prompt takes its agent file\'s level: a write grant on another agent or on the rest does not write agents/<n>.md; its agent\'s grant and /Config do (AD81)', () => {
    expect(writeLevel('agents/alpha.md', facts({ may: holds(FILE), grants: [grant('/Config/workflows'), grant('/Config/agents/beta.yaml')] }))).toBe('read');
    expect(writeLevel('agents/alpha.md', facts({ grants: [grant('/Config')] }))).toBe('write');
    expect(writeLevel('agents/alpha/prompt.md', facts({ grants: [grant('/Config/agents', 'read')] }))).toBe('read');
    expect(writeLevel('agents/alpha.md', facts({ grants: [grant('/Config/agents/alpha.yaml')] }))).toBe('write');
    expect(writeLevel('workflows/daily.md', facts({ grants: [grant('/Config')] }))).toBe('write');
  });

  test('AD20 holds for another agent\'s prompt: an agent that does not hold it writes neither its file nor its prompt', () => {
    const writer = facts({ kind: 'agent', agent: 'me', automerge: true, may: holds(AGENT), holds: (name) => name !== 'wider' });
    expect(writeLevel('agents/wider.yaml', writer)).toBe('read');
    expect(writeLevel('agents/wider.md', writer)).toBe('read');
    expect(writeLevel('agents/wider/prompt.md', writer)).toBe('read');
    expect(writeLevel('agents/me.md', writer)).toBe('manage');
    expect(writeLevel('agents/held.md', writer)).toBe('manage');
  });

  test('a seeded agent: its grants decide, its list and automerge do not (A2.3); unseeded: the live rule', () => {
    const agent = (over: Partial<WriteLevelFacts>) => facts({ kind: 'agent', agent: 'me', automerge: true, may: holds(AGENT, SKILL, FILE), ...over });
    expect(writeLevel('workflows/daily.md', agent({}))).toBe('write');
    expect(writeLevel('workflows/daily.md', agent({ seeded: true }))).toBe('none');
    expect(writeLevel('workflows/daily.md', agent({ seeded: true, grants: [grant('/Config', 'read')] }))).toBe('read');
    expect(writeLevel('workflows/daily.md', agent({ seeded: true, grants: [grant('/Config')] }))).toBe('write');
    expect(writeLevel('agents/me.yaml', agent({ seeded: true, grants: [grant('/Config/agents', 'read')] }))).toBe('read');
    // A person and a service account keep their role rule on a seeded workspace.
    expect(writeLevel('workflows/daily.md', facts({ may: holds(FILE), seeded: true }))).toBe('write');
    expect(writeLevel('workflows/daily.md', facts({ kind: 'service_account', may: holds(FILE), seeded: true }))).toBe('write');
  });

  test('a key scope caps what a grant gives, at read; a rule IAM grants stays', () => {
    const scoped = { permissions: ['project.file.read'] };
    expect(writeLevel('workflows/daily.md', facts({ grants: [grant('/Config')], keyScopes: scoped }))).toBe('read');
    expect(writeLevel('workflows/daily.md', facts({ grants: [grant('/Config')], keyScopes: { permissions: ['project.file.read', FILE] } }))).toBe('write');
    // A key that may not read files: a grant gives it nothing (the save route asks project.file.read first); the rule's read stays.
    expect(writeLevel('workflows/daily.md', facts({ grants: [grant('/Config')], keyScopes: { permissions: [FILE] } }))).toBe('read');
    expect(writeLevel('workflows/daily.md', facts({ grants: [grant('/Config')] }))).toBe('write');
    expect(treeLevel('/Config/agents/alpha.yaml', facts({ grants: [grant('/Config/agents', 'manage')], keyScopes: scoped }))).toBe('read');
  });

  test('accepting a suggestion (AD17): the level of a prompt is its agent file\'s, and the key scope caps the grants', async () => {
    const req = (tree: string): SuggestionRequirements => ({ paths: [{ tree, need: 'write' }], actions: [], agents: [], skills: [] });
    const accepter = (grants: SuggestionAccepter['grants'], keyScopes?: SuggestionAccepter['keyScopes']): SuggestionAccepter => ({ grants, may: async () => false, ...(keyScopes ? { keyScopes } : {}) });
    expect(await requirementShortfall(req('/Config/agents/alpha.md'), accepter([grant('/Config/agents/beta.yaml')]), 'kortix.yaml')).toEqual({ tree: '/Config/agents/alpha.md', need: 'write', level: 'read' });
    expect(await requirementShortfall(req('/Config/agents/alpha.md'), accepter([grant('/Config/agents/alpha.yaml')]), 'kortix.yaml')).toBeNull();
    expect(await requirementShortfall(req('/Config/skills/triage/SKILL.md'), accepter([grant('/Config/workflows')]), 'kortix.yaml')).toEqual({
      tree: '/Config/skills/triage/SKILL.md',
      need: 'write',
      level: 'read',
    });
    expect(await requirementShortfall(req('/Config/workflows/a.md'), accepter([grant('/Config')], { permissions: ['project.file.read'] }), 'kortix.yaml')).toEqual({
      tree: '/Config/workflows/a.md',
      need: 'write',
      level: 'read',
    });
  });
});

describe('PR4 writeLevel: AD85 borrowed at its person\'s level and AD20 agent-on-agent', () => {
  test("AD85: a borrowed session (My Kortix) saves at its person's own level, with no cap at read", () => {
    const rule = { may: holds(AGENT, SKILL, FILE), grants: [{ path: '/Config', level: 'manage' as const }] };
    const borrowed = facts({ kind: 'borrowed', ...rule });
    const person = facts({ kind: 'person', ...rule });
    for (const path of ['agents/alpha.yaml', 'skills/triage/SKILL.md', 'workflows/daily.md']) {
      expect(writeLevel(path, borrowed)).toBe(writeLevel(path, person));
      expect(pathLevelAtLeast(writeLevel(path, borrowed), 'write')).toBe(true);
    }
    // A person who only reads: My Kortix reads too, so its change is a suggestion.
    const reader = facts({ kind: 'borrowed', may: () => false });
    expect(writeLevel('workflows/daily.md', reader)).toBe('read');
  });

  test('AD20: agent X at write on /Config/agents/<B>.yaml reads it when it does not hold B; its own file and a held B keep the level', () => {
    const agent = facts({ kind: 'agent', agent: 'alpha', may: holds(AGENT), automerge: true, holds: (name) => name === 'narrow' });
    expect(writeLevel('agents/alpha.yaml', agent)).toBe('manage');
    expect(writeLevel('agents/narrow.yaml', agent)).toBe('manage');
    expect(writeLevel('agents/wide.yaml', agent)).toBe('read');
  });

  test('people: no AD20 block', () => {
    expect(writeLevel('agents/wide.yaml', facts({ may: holds(AGENT), holds: () => false }))).toBe('manage');
  });
});

describe('PR4 sectionFileLevel (AD29): the root manifest takes section rights only', () => {
  test('a person, a borrowed session (AD85) and a service account: write (the sections decide); an agent: write only with automerge', () => {
    expect(sectionFileLevel('person', false)).toBe('write');
    expect(sectionFileLevel('service_account', false)).toBe('write');
    expect(sectionFileLevel('agent', true)).toBe('write');
    expect(sectionFileLevel('agent', false)).toBe('read');
    expect(sectionFileLevel('borrowed', true)).toBe('write');
    expect(sectionFileLevel('borrowed', false)).toBe('write');
    // A3.3: a seeded agent's level at the file decides, whatever automerge says.
    expect(sectionFileLevel('agent', true, 'read')).toBe('read');
    expect(sectionFileLevel('agent', false, 'write')).toBe('write');
    expect(sectionFileLevel('person', false, 'read')).toBe('write');
  });
});

describe('PR4 decideWrite: every path at its need, the first short one names the change', () => {
  const tree = (path: string) => `/Config/${path}`;
  test('all at their need: null; the first path below its need is named with both levels', () => {
    const levels: Record<string, 'read' | 'write' | 'manage'> = { a: 'write', b: 'read', c: 'read' };
    expect(decideWrite([{ path: 'a', need: 'write' }], (p) => levels[p]!, tree)).toBeNull();
    expect(decideWrite([{ path: 'a', need: 'write' }, { path: 'b', need: 'write' }, { path: 'c', need: 'write' }], (p) => levels[p]!, tree)).toEqual({
      path: 'b',
      tree: '/Config/b',
      need: 'write',
      level: 'read',
    });
  });

  test('AD13: manage needed, write held: short', () => {
    expect(decideWrite([{ path: 'a', need: 'manage' }], () => 'write', tree)).toMatchObject({ need: 'manage', level: 'write' });
    expect(decideWrite([{ path: 'a', need: 'manage' }], () => 'manage', tree)).toBeNull();
  });

  test('AD17: a merge needs SUGGESTION_ACCEPT_LEVEL on every path', () => {
    expect(SUGGESTION_ACCEPT_LEVEL).toBe('write');
    expect(decideWrite([{ path: 'a', need: 'write' }], () => 'read', tree, SUGGESTION_ACCEPT_LEVEL)).toMatchObject({ need: 'write', level: 'read' });
    expect(decideWrite([{ path: 'a', need: 'write' }], () => 'write', tree, SUGGESTION_ACCEPT_LEVEL)).toBeNull();
  });
});

describe('PR4 agentPermissionLinesChanged (AD13, T19): the raw block per file of origin', () => {
  const file = (block: string) => `agents:\n  alpha:\n${block}`;
  test('a permission line changes: true; the prompt or the model: false; key order and formatting: false', () => {
    const before = file('    prompt: hi\n    connectors: [gmail]\n    tools: all\n');
    expect(agentPermissionLinesChanged(before, file('    prompt: hello\n    connectors: [gmail]\n    tools: all\n'))).toBe(false);
    expect(agentPermissionLinesChanged(before, file('    tools: all\n    connectors:\n      - gmail\n    prompt: hi\n'))).toBe(false);
    expect(agentPermissionLinesChanged(before, file('    prompt: hi\n    connectors: [gmail, slack]\n    tools: all\n'))).toBe(true);
    // T19: lines AgentGrant does not carry still count.
    expect(agentPermissionLinesChanged(before, file('    prompt: hi\n    connectors: [gmail]\n    tools: [bash]\n'))).toBe(true);
    expect(agentPermissionLinesChanged(before, file('    prompt: hi\n    connectors: [gmail]\n    tools: all\n    commands: [deploy]\n'))).toBe(true);
  });

  test('an added agent changes them; a removed agent does not; a side that does not parse does (fail closed)', () => {
    expect(agentPermissionLinesChanged(null, file('    prompt: hi\n'))).toBe(true);
    expect(agentPermissionLinesChanged(file('    prompt: hi\n'), null)).toBe(false);
    expect(agentPermissionLinesChanged(file('    prompt: hi\n'), 'agents: [\n')).toBe(true);
  });

  test('an allowlist: run, permission, subagents, an unknown key, a retired key and every other non-content key change them; content keys do not', () => {
    const before = file('    prompt: hi\n    description: Before\n');
    // The security review's cases: a program agent's command, the tool policy, the subagent list, a key no schema knows.
    for (const line of ['run: ./deploy.sh', 'tool_permissions: { bash: allow }', 'permission: { bash: allow }', 'subagents: all', 'not_a_key_yet: 1', 'env: { TOKEN: x }']) {
      expect([line, agentPermissionLinesChanged(before, file(`    prompt: hi\n    description: Before\n    ${line}\n`))]).toEqual([line, true]);
    }
    for (const line of ['timeout: 2h', 'enabled: false', 'codemode: on', 'options: { baseURL: x }', 'prompt_file: skills/x/SKILL.md', 'environment: other', 'space: ops']) {
      expect([line, agentPermissionLinesChanged(before, file(`    prompt: hi\n    description: Before\n    ${line}\n`))]).toEqual([line, true]);
    }
    // Content only: the prompt, the description, the title, the model and its tuning.
    const content = file('    prompt: changed\n    description: After\n    title: Alpha\n    model: synthetic/model\n    temperature: 0.2\n    color: blue\n    primary: true\n');
    expect(agentPermissionLinesChanged(before, content)).toBe(false);
    expect([...AGENT_CONTENT_KEYS].sort()).toEqual(['avatar', 'color', 'context', 'description', 'hidden', 'mode', 'model', 'primary', 'prompt', 'steps', 'temperature', 'title', 'top_p', 'variant']);
  });
});

describe('AD95: Kortix permissions are one permission line in either form', () => {
  const file = (block: string) => `agents:\n  alpha:\n    prompt: hi\n${block}`;
  const rules = (...lines: string[]) => `    policy_sets:\n      kortix:\n        policies:\n${lines.map((l) => `          - ${l}\n`).join('')}`;
  test('the same permissions in the other form change nothing; other permissions do', () => {
    const key = file('    kortix_permissions: [workspace.session.read]\n');
    const converted = file(rules('{ match: workspace.session.read, action: always_run }', '{ match: "workspace.*", action: block }'));
    expect(agentPermissionLinesChanged(key, converted)).toBe(false);
    expect(agentPermissionLinesChanged(converted, key)).toBe(false);
    expect(agentPermissionLinesChanged(key, file(rules('{ match: "workspace.*", action: always_run }')))).toBe(true);
  });

  test('a kortix set that starts or stops running as a rule set is a change, though both grant nothing', () => {
    // An empty set with a description runs as the agent's rule set; a Block-all set of permission rules is a list of none.
    const ruleSet = file('    policy_sets:\n      kortix:\n        description: Asks first\n        policies: []\n');
    const blockAll = file(`    policy_sets:\n      kortix:\n        description: Asks first\n        policies:\n          - { match: "workspace.*", action: block }\n`);
    expect(agentPermissionLinesChanged(ruleSet, blockAll)).toBe(true);
    expect(agentPermissionLinesChanged(blockAll, ruleSet)).toBe(true);
  });

  test('a retired or people-only entry the runtime keeps in the list is a change from Off', () => {
    const off = file('    kortix_permissions: none\n');
    expect(agentPermissionLinesChanged(off, file('    kortix_permissions: [project.room.read]\n'))).toBe(true);
    expect(agentPermissionLinesChanged(off, file('    kortix_permissions: [workspace.token.create]\n'))).toBe(true);
    expect(agentPermissionLinesChanged(file('    kortix_permissions: [project.room.read]\n'), file('    kortix_permissions: [project.room.read]\n'))).toBe(false);
  });
});

describe('AD93: `permission` renamed `tool_permissions` is no permission-line change', () => {
  const file = (block: string) => `agents:\n  alpha:\n    prompt: hi\n${block}`;
  test('a save that writes the new name for the same rules changes nothing; changed rules do', () => {
    const before = file('    permission:\n      bash: ask\n');
    expect(agentPermissionLinesChanged(before, file('    tool_permissions:\n      bash: ask\n'))).toBe(false);
    expect(agentPermissionLinesChanged(before, file('    tool_permissions: { bash: ask }\n'))).toBe(false);
    expect(agentPermissionLinesChanged(before.replace('prompt: hi', 'prompt: changed'), file('    tool_permissions:\n      bash: ask\n'))).toBe(false);
    expect(agentPermissionLinesChanged(before, file('    tool_permissions:\n      bash: allow\n'))).toBe(true);
    expect(agentPermissionLinesChanged(before, file(''))).toBe(true);
  });

  test('a block with both names compares them as written: dropping the old one is a change', () => {
    const both = file('    tool_permissions: { bash: ask }\n    permission: { bash: allow }\n');
    expect(agentPermissionLinesChanged(both, file('    tool_permissions: { bash: ask }\n'))).toBe(true);
    expect(agentPermissionLinesChanged(file('    tool_permissions: { bash: ask }\n'), both)).toBe(true);
  });
});

describe('PR2a (A1.6, AD41 + AD42): `accounts` and an inline `policy_sets` value are permission lines (manage)', () => {
  const file = (block: string) => `agents:\n  alpha:\n    prompt: hi\n${block}`;
  const OWNER = '00000000-0000-4000-8000-0000000000a1';
  test('neither key is content or a write key, so each change of them needs manage on the agent file', () => {
    for (const key of ['accounts', 'policy_sets']) {
      expect([key, AGENT_CONTENT_KEYS.has(key) || AGENT_WRITE_KEYS.has(key)]).toEqual([key, false]);
    }
  });

  test('accounts: added, changed (a set, an owner, the default) or removed is a change; a prompt edit beside it is not', () => {
    const accounts = `    accounts:\n      gmail:\n        - { account: Inbox, owner: "${OWNER}", policy_set: own }\n`;
    expect(agentPermissionLinesChanged(file(''), file(accounts))).toBe(true);
    expect(agentPermissionLinesChanged(file(accounts), file(accounts.replace('own', 'read_only')))).toBe(true);
    expect(agentPermissionLinesChanged(file(accounts), file(accounts.replace(`, owner: "${OWNER}"`, '')))).toBe(true);
    expect(agentPermissionLinesChanged(file(accounts), file(accounts.replace(' }', ', default: true }')))).toBe(true);
    expect(agentPermissionLinesChanged(file(accounts), file(''))).toBe(true);
    expect(agentPermissionLinesChanged(file(accounts), file(accounts).replace('prompt: hi', 'prompt: hello'))).toBe(false);
  });

  test('an inline set: adding it, one rule of it, or moving between it and a named set is a change; formatting is not', () => {
    const inline = (action: string) => `    policy_sets:\n      kortix:\n        policies:\n          - { match: "@agents", action: ${action} }\n`;
    expect(agentPermissionLinesChanged(file(''), file(inline('block')))).toBe(true);
    expect(agentPermissionLinesChanged(file(inline('block')), file(inline('always_run')))).toBe(true);
    expect(agentPermissionLinesChanged(file(inline('block')), file('    policy_sets:\n      kortix: read_only\n'))).toBe(true);
    expect(agentPermissionLinesChanged(file('    policy_sets:\n      kortix: read_only\n'), file(inline('block')))).toBe(true);
    const flow = '    policy_sets: { kortix: { policies: [{ action: block, match: "@agents" }] } }\n';
    expect(agentPermissionLinesChanged(file(inline('block')), file(flow))).toBe(false);
  });
});

describe('PR4c (A7.5, M4 + AD39): write may change an agent\'s skills list; adding a skill needs read on it', () => {
  const file = (block: string) => `agents:\n  alpha:\n    prompt: hi\n${block}`;
  const ROOT = 'skills:\n  triage: skills/triage\n  vault: skills/vault\n';
  /** A merged manifest: the registry and agent alpha with `skills` as written (absent: no line). */
  const merged = (skills?: string, registry = ROOT) => `${registry}agents:\n  alpha:\n    prompt: hi\n${skills === undefined ? '' : `    skills: ${skills}\n`}`;
  const added = (before: string | null, after: string | null, written?: string[]) =>
    readsAdded(before, after, 'kortix.yaml', new Set(written)).map((a) => `${a.agent}:${a.name}:${a.tree}`);

  test('the skills list alone is no permission line (M4); with any other line it still is (AD13)', () => {
    expect(AGENT_WRITE_KEYS.has('skills')).toBe(true);
    expect(agentPermissionLinesChanged(file('    skills: [triage]\n'), file('    skills: [triage, vault]\n'))).toBe(false);
    expect(agentPermissionLinesChanged(file(''), file('    skills: "*"\n'))).toBe(false);
    expect(agentPermissionLinesChanged(file('    skills: [triage]\n'), file('    skills: [triage]\n    secrets: [KEY]\n'))).toBe(true);
    expect(agentPermissionLinesChanged(file('    skills: [triage]\n'), file('    skills: [vault]\n    extensions: [audit]\n'))).toBe(true);
    // An added agent still needs manage, whatever its skills.
    expect(agentPermissionLinesChanged(null, file('    skills: [triage]\n'))).toBe(true);
  });

  test('a name added to the list adds that skill; a removed or kept name adds nothing; a Kortix skill is no workspace file', () => {
    expect(added(merged('[triage]'), merged('[triage, vault]'))).toEqual(['alpha:vault:/Config/skills/vault']);
    expect(added(merged(), merged('[triage]'))).toEqual(['alpha:triage:/Config/skills/triage']);
    expect(added(merged('none'), merged('[vault]'))).toEqual(['alpha:vault:/Config/skills/vault']);
    expect(added(merged('[triage, vault]'), merged('[triage]'))).toEqual([]);
    expect(added(merged('[triage]'), merged('[ triage ]'))).toEqual([]);
    expect(added(merged('[triage]'), merged('[triage, kortix-cli]'))).toEqual([]);
    // A name the registry does not hold takes /Config/skills/<name> (the save refuses it as invalid anyway).
    expect(added(merged('[triage]'), merged('[triage, ghost]'))).toEqual(['alpha:ghost:/Config/skills/ghost']);
  });

  test('a list that newly selects every skill adds each registered one it did not select, and `*`: read on /Config/skills itself', () => {
    expect(added(merged('[triage]'), merged('"*"'))).toEqual(['alpha:vault:/Config/skills/vault', 'alpha:*:/Config/skills']);
    expect(added(merged('[triage]'), merged('all'))).toEqual(['alpha:vault:/Config/skills/vault', 'alpha:*:/Config/skills']);
    expect(added(merged('[triage]'), merged('[triage, "*"]'))).toEqual(['alpha:vault:/Config/skills/vault', 'alpha:*:/Config/skills']);
    // `{ exclude }` selects every name but those, the ones registered later too.
    expect(added(merged('[triage]'), merged('{ exclude: [vault] }'))).toEqual(['alpha:*:/Config/skills']);
    // Both sides open: only the names it newly selects.
    expect(added(merged('{ exclude: [vault] }'), merged('{ exclude: [] }'))).toEqual(['alpha:vault:/Config/skills/vault']);
    expect(added(merged('{ exclude: [vault] }'), merged('"*"'))).toEqual(['alpha:vault:/Config/skills/vault']);
    expect(added(merged('"*"'), merged('{ exclude: [vault] }'))).toEqual([]);
    expect(added(merged('"*"'), merged('"*"'))).toEqual([]);
  });

  test('the tree path is the skill\'s slug, as the read scope names it: a nested folder by its path, one outside skills/ by its name and by the path its files take their level at', () => {
    const registry = 'skills:\n  pdf: vendor/pdf\n  deploy: skills/team/deploy\n  triage: config/skills/triage\n';
    expect(added(merged('none', registry), merged('[pdf, deploy, triage]', registry))).toEqual([
      'alpha:pdf:/Config/skills/pdf',
      'alpha:pdf:/Config/vendor/pdf',
      'alpha:deploy:/Config/skills/team/deploy',
      'alpha:triage:/Config/skills/triage',
      'alpha:triage:/Config/config/skills/triage',
    ]);
    // Beside a root in a folder, both skills folders take the level of /Config/skills: one path.
    const beside = 'skills:\n  triage: config/skills/triage\n  deploy: skills/deploy\n';
    expect(readsAdded(merged('none', beside), merged('[triage, deploy]', beside), 'config/kortix.yaml').map((a) => a.tree)).toEqual(['/Config/skills/triage', '/Config/skills/deploy']);
  });

  test('a skill in a `skills` folder of another folder asks that folder too: /Config/skills alone does not open it', () => {
    const registry = 'skills:\n  triage: support/skills/triage\n';
    expect(added(merged('none', registry), merged('[triage]', registry))).toEqual(['alpha:triage:/Config/skills/triage', 'alpha:triage:/Config/support/skills/triage']);
  });

  test('an added agent adds every skill of its list; a skill registered for an agent of every skill is added to it; a side that does not parse fails closed', () => {
    expect(added(`${ROOT}agents: {}\n`, merged('[vault]'))).toEqual(['alpha:vault:/Config/skills/vault']);
    expect(added(null, merged('[vault]'))).toEqual(['alpha:vault:/Config/skills/vault']);
    // Each side against its own registry: an agent of every skill gets the one the change registers, an agent of a list does not.
    expect(added(merged('"*"'), merged('"*"', `${ROOT}  extra: skills/extra\n`))).toEqual(['alpha:extra:/Config/skills/extra']);
    expect(added(merged('[triage]'), merged('[triage]', `${ROOT}  extra: skills/extra\n`))).toEqual([]);
    expect(added('agents: [\n', merged('[vault]'))).toEqual(['alpha:vault:/Config/skills/vault']);
    expect(added(merged('[triage]'), 'agents: [\n')).toEqual(['*:*:/Config/skills']);
    expect(added(merged('[triage]'), null)).toEqual([]);
  });

  test('a registered name pointed at another folder adds that folder to each agent that lists it; the same folder under another name adds nothing', () => {
    const vaulted = 'skills:\n  triage: skills/vault\n';
    expect(added(merged('[triage]', 'skills:\n  triage: skills/triage\n'), merged('[triage]', vaulted))).toEqual(['alpha:triage:/Config/skills/vault']);
    expect(added(merged('"*"', 'skills:\n  triage: skills/triage\n'), merged('"*"', vaulted))).toEqual(['alpha:triage:/Config/skills/vault']);
    expect(added(merged('none', 'skills:\n  triage: skills/triage\n'), merged('none', vaulted))).toEqual([]);
    // A folder outside skills/ keeps the name's slug: the path of its files says it moved.
    expect(added(merged('[triage]', 'skills:\n  triage: skills/triage\n'), merged('[triage]', 'skills:\n  triage: private/triage\n'))).toEqual(['alpha:triage:/Config/private/triage']);
    expect(added(merged('[triage]', 'skills:\n  triage: skills/triage\n'), merged('[renamed]', 'skills:\n  renamed: skills/triage\n'))).toEqual([]);
  });

  test('a prompt file, a tool, an extension and a command: the file the change gives the agent, at the path its level is read; a Kortix tool, an npm package, an inline prompt and a file the change writes ask nothing', () => {
    const REGISTRY = 'tools:\n  ledger: tools/ledger.ts\n  web_search: kortix:web_search\nextensions:\n  audit: { pi: extensions/audit.ts }\n  packed: { pi: { source: extensions/packed } }\n  public: { pi: "npm:synthetic@1.0.0" }\ncommands:\n  report: { prompt_file: commands/report.md }\n  inline: { prompt: hi }\n';
    const agent = (block: string, registry = REGISTRY) => `${registry}agents:\n  alpha:\n${block}`;
    const none = agent('    tools: none\n');
    expect(added(none, agent('    tools: none\n    prompt_file: agents/beta.md\n'))).toEqual(['alpha:agents/beta.md:/Config/agents/beta.yaml']);
    expect(added(none, agent('    tools: none\n    prompt_file: private/plan.md\n'))).toEqual(['alpha:private/plan.md:/Config/private/plan.md']);
    expect(added(none, agent('    tools: none\n    prompt_file: agents/alpha.md\n'), ['agents/alpha.md'])).toEqual([]);
    expect(added(none, agent('    tools: [ledger, bash, web_search]\n'))).toEqual(['alpha:ledger:/Config/tools/ledger.ts']);
    // An omitted list of tools is every one, as a session gets them.
    expect(added(none, agent('    prompt: hi\n'))).toEqual(['alpha:ledger:/Config/tools/ledger.ts']);
    expect(added(none, agent('    tools: none\n    extensions: "*"\n'))).toEqual(['alpha:audit:/Config/extensions/audit.ts', 'alpha:packed:/Config/extensions/packed']);
    expect(added(none, agent('    tools: none\n    commands: [report, inline]\n'))).toEqual(['alpha:report:/Config/commands/report.md']);
    // The registry points a tool the agent has at another file; the same file under another name is no change.
    const has = agent('    tools: [ledger]\n');
    expect(added(has, agent('    tools: [ledger]\n', REGISTRY.replace('tools/ledger.ts', 'private/ledger.ts')))).toEqual(['alpha:ledger:/Config/private/ledger.ts']);
    expect(added(has, agent('    tools: [books]\n', REGISTRY.replace('ledger:', 'books:')))).toEqual([]);
    // A Kortix tool the registry replaces with a file runs in every agent's session, whatever its list.
    const [kortixTool] = KORTIX_TOOL_NAMES;
    expect(added(none, agent('    tools: none\n', `tools:\n  ${kortixTool}: private/tool.ts\n`))).toEqual([`alpha:${kortixTool}:/Config/private/tool.ts`]);
    expect(added(has, has.replace('    tools: [ledger]', '    tools: [ledger]\n    description: x'))).toEqual([]);
  });

  test('treeReadLevel: the read terms of the rule at the skill (write action, project.file.read, IAM\'s skill rule), its grants, the seed and the key scope', () => {
    const base = { kind: 'person' as const, root: 'kortix.yaml', grants: [] as FolderGrant[], writes: NO_CONFIG_WRITES, fileRead: false, closed: false };
    expect(treeReadLevel('/Config/skills/vault', base)).toBe('none');
    expect(treeReadLevel('/Config/skills/vault', { ...base, fileRead: true })).toBe('read');
    expect(treeReadLevel('/Config/skills/vault', { ...base, writes: new Set([SKILL]) })).toBe('write');
    // IAM's skill rule closes the skill: the rule gives nothing, a grant still opens it.
    expect(treeReadLevel('/Config/skills/vault', { ...base, fileRead: true, closed: true })).toBe('none');
    const read: FolderGrant[] = [{ path: '/Config/skills/vault', level: 'read', principalType: 'user', principalId: 'ana' }];
    expect(treeReadLevel('/Config/skills/vault', { ...base, closed: true, grants: read })).toBe('read');
    expect(treeReadLevel('/Config/skills/triage', { ...base, grants: read })).toBe('none');
    // /Config/skills itself (every skill, those added later too): its rule, or a grant on it.
    expect(treeReadLevel('/Config/skills', { ...base, fileRead: true })).toBe('read');
    expect(treeReadLevel('/Config/skills', { ...base, grants: read })).toBe('none');
    // A seeded agent reads by its grants only (T10), within its own rules (AD77): without project.file.read a grant outside /Config/agents gives none.
    expect(treeReadLevel('/Config/skills/vault', { ...base, kind: 'agent', seeded: true, fileRead: true })).toBe('none');
    expect(treeReadLevel('/Config/skills/vault', { ...base, kind: 'agent', seeded: true, fileRead: true, grants: read })).toBe('read');
    expect(treeReadLevel('/Config/skills/vault', { ...base, kind: 'agent', seeded: true, grants: read })).toBe('none');
    // A key whose scope leaves project.file.read out reads no skill through a grant.
    expect(treeReadLevel('/Config/skills/vault', { ...base, grants: read, keyScopes: { permissions: ['project.read'] } })).toBe('none');
  });

  test('AD39 on accept: a suggestion that adds a skill asks the accepter for read on it; joins add the reads up; stored reads read back', async () => {
    const accepter = (actions: string[], grants: SuggestionAccepter['grants'] = [], closed: string[] = []): SuggestionAccepter => ({
      grants,
      may: async (action) => actions.includes(action),
      closed: async (tree) => closed.includes(tree),
    });
    const lines = { paths: [{ tree: '/Config/agents/alpha.yaml', need: 'write' as const }], actions: [], agents: ['alpha'], skills: [], reads: ['/Config/skills/vault'] };
    expect(await requirementShortfall(lines, accepter([AGENT]), 'kortix.yaml')).toEqual({ tree: '/Config/skills/vault', need: 'read', level: 'none' });
    expect(await requirementShortfall(lines, accepter([AGENT, 'project.file.read']), 'kortix.yaml')).toBeNull();
    expect(await requirementShortfall(lines, accepter([AGENT, 'project.file.read'], [], ['/Config/skills/vault']), 'kortix.yaml')).toEqual({ tree: '/Config/skills/vault', need: 'read', level: 'none' });
    expect(await requirementShortfall(lines, accepter([AGENT], [{ path: '/Config/skills', level: 'read' }]), 'kortix.yaml')).toBeNull();
    // A path below its need is named before a read.
    expect(await requirementShortfall(lines, accepter([]), 'kortix.yaml')).toMatchObject({ tree: '/Config/agents/alpha.yaml', need: 'write' });
    const joined = joinRequirements(lines, { ...lines, reads: ['/Config/skills', '/Config/skills/vault'] });
    expect(joined.reads).toEqual(['/Config/skills', '/Config/skills/vault']);
    expect(joinRequirements({ ...lines, reads: undefined }, { ...lines, reads: undefined })).not.toHaveProperty('reads');
    expect(readRequirements(JSON.parse(JSON.stringify(lines)))).toEqual(lines);
    expect(readRequirements({ ...lines, reads: [1] })).toBeNull();
  });
});

describe('PR4 agentFileDeclarationIssue (security review 7a): an agent file declares its own agent only', () => {
  test('one agent keyed as the file: no issue; another agent, two agents or none: the issue; any other path: none', () => {
    expect(agentFileDeclarationIssue('/Config/agents/beta.yaml', 'agents:\n  beta:\n    prompt: hi\n')).toBeNull();
    expect(agentFileDeclarationIssue('/Config/agents/beta.yaml', 'agents:\n  gamma:\n    prompt: hi\n')).toContain('It declares "gamma".');
    expect(agentFileDeclarationIssue('/Config/agents/beta.yaml', 'agents:\n  beta: {}\n  gamma: {}\n')).toContain('It declares "beta", "gamma".');
    expect(agentFileDeclarationIssue('/Config/agents/beta.yaml', 'triggers: []\n')).toContain('It declares no agent.');
    expect(agentFileDeclarationIssue('/Config/agents/beta.yaml', null)).toBeNull();
    expect(agentFileDeclarationIssue('/Config/workflows/beta.yaml', 'agents:\n  gamma: {}\n')).toBeNull();
  });
});

describe('AD17 (security review 3): what accepting a suggestion asks, stored and tested', () => {
  const accepter = (actions: string[], grants: SuggestionAccepter['grants'] = []): SuggestionAccepter => ({ grants, may: async (action) => actions.includes(action) });
  const req = (over: Partial<SuggestionRequirements>): SuggestionRequirements => ({ paths: [], actions: [], agents: [], skills: [], ...over });

  test('a path at its need by the rule or a grant: none short; below it: that path; a section action IAM refuses: that action', async () => {
    const paths = req({ paths: [{ tree: '/Config/agents/alpha.yaml', need: 'write' }, { tree: '/Config/workflows/a.md', need: 'write' }] });
    expect(await requirementShortfall(paths, accepter([AGENT, FILE]), 'kortix.yaml')).toBeNull();
    expect(await requirementShortfall(paths, accepter([AGENT]), 'kortix.yaml')).toEqual({ tree: '/Config/workflows/a.md', need: 'write', level: 'read' });
    expect(await requirementShortfall(paths, accepter([], [{ path: '/Config/agents/alpha.yaml', level: 'write' }, { path: '/Config/workflows', level: 'write' }]), 'kortix.yaml')).toBeNull();
    // AD13: a permission-line change needs manage; a write grant is short, project.agent.write (manage on /Config/agents) is not.
    const lines = req({ paths: [{ tree: '/Config/agents/alpha.yaml', need: 'manage' }] });
    expect(await requirementShortfall(lines, accepter([], [{ path: '/Config/agents/alpha.yaml', level: 'write' }]), 'kortix.yaml')).toEqual({ tree: '/Config/agents/alpha.yaml', need: 'manage', level: 'write' });
    expect(await requirementShortfall(lines, accepter([AGENT]), 'kortix.yaml')).toBeNull();
    // AD29: a root section asks its action only; a section-only accepter meets it.
    const section = req({ actions: ['project.connector.write'] });
    expect(await requirementShortfall(section, accepter(['project.connector.write']), 'kortix.yaml')).toBeNull();
    expect(await requirementShortfall(section, accepter([FILE]), 'kortix.yaml')).toEqual({ action: 'project.connector.write' });
  });

  test('a join: the joining write\'s paths take its need, the others keep theirs; actions, agents and skills add up', () => {
    const prior = req({ paths: [{ tree: '/Config/agents/alpha.yaml', need: 'manage' }, { tree: '/Config/a.md', need: 'write' }], actions: ['project.trigger.create'], agents: ['alpha'] });
    const next = req({ paths: [{ tree: '/Config/agents/alpha.yaml', need: 'write' }, { tree: '/Config/skills/triage', need: 'write' }], actions: ['project.connector.write'], skills: ['triage'] });
    expect(joinRequirements(prior, next)).toEqual({
      paths: [{ tree: '/Config/a.md', need: 'write' }, { tree: '/Config/agents/alpha.yaml', need: 'write' }, { tree: '/Config/skills/triage', need: 'write' }],
      actions: ['project.connector.write', 'project.trigger.create'],
      agents: ['alpha'],
      skills: ['triage'],
    });
    expect(joinRequirements(null, next)).toBe(next);
  });

  test('stored JSON reads back; any other shape: null (fail closed)', () => {
    const stored = req({ paths: [{ tree: '/Config/agents/alpha.yaml', need: 'manage' }], actions: ['project.trigger.create'] });
    expect(readRequirements(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
    expect(readRequirements({ paths: [{ tree: '/x', need: 'admin' }], actions: [], agents: [], skills: [] })).toBeNull();
    expect(readRequirements({ paths: [] })).toBeNull();
    expect(readRequirements(null)).toBeNull();
  });

  test('security review 6: only a person no session binds accepts a suggestion', () => {
    expect(mayAcceptSuggestion({ person: true, session: false })).toBe(true);
    expect(mayAcceptSuggestion({ person: true, session: true })).toBe(false);
    expect(mayAcceptSuggestion({ person: false, session: false })).toBe(false);
  });
});

describe('PR4 agentHoldsAgent (AD20 + AD28)', () => {
  const grant = (agent: string, over: Partial<AgentGrant> = {}): AgentGrant => ({ agent, permissions: ['project.read'], connectors: [], env: [], ...over });
  const writer = grant('alpha', { connectors: ['gmail'], env: ['ALPHA_KEY'] });
  const may = async (action: string) => action === 'project.read';
  const run = (target: Partial<AgentGrant> | undefined, configGrants: Array<{ path: string; level: 'read' | 'write' | 'manage' }> = [], writerLevel = () => 'read' as const) =>
    agentHoldsAgent({ writer, writerMayPerform: may, target: { name: 'beta', grant: target ? grant('beta', target) : undefined, configGrants }, writerLevel });

  test('T17: the target\'s grant adds nothing the writer lacks → holds; a wider secret or connector → does not', async () => {
    expect(await run({ connectors: ['gmail'], env: ['ALPHA_KEY'] })).toBe(true);
    expect(await run({ env: ['OTHER_KEY'] })).toBe(false);
    expect(await run({ connectors: ['slack'] })).toBe(false);
    expect(await run({ permissions: ['project.read', 'project.secret.write'] })).toBe(false);
    // A new agent (no grant at the base) adds nothing.
    expect(await run(undefined)).toBe(true);
  });

  test('AD28: the writer needs at least the target\'s level on each config path the target has a grant on', async () => {
    // An agent holds another agent only when its path level covers every config grant the target holds (AD20).
    expect(await run({}, [{ path: '/Config/skills', level: 'read' }], () => 'read')).toBe(true);
    const narrow = {};
    expect(await run(narrow, [{ path: '/Config/skills', level: 'write' }], () => 'read')).toBe(false);
    expect(
      await agentHoldsAgent({
        writer,
        writerMayPerform: may,
        target: { name: 'beta', grant: grant('beta'), configGrants: [{ path: '/Config/skills', level: 'write' }] },
        writerLevel: (tree) => (tree === '/Config/skills' ? 'write' : 'read'),
      }),
    ).toBe(true);
  });
});

describe('PR4 route gates: today\'s actions with the flag off; read on the target with it on', () => {
  test('the actions each gate asserts today, in order', () => {
    expect(configRouteGateActions('agent')).toEqual([AGENT]);
    expect(configRouteGateActions('skill')).toEqual([SKILL]);
    expect(configRouteGateActions('skill_remove')).toEqual([SKILL, AGENT]);
    expect(configRouteGateActions('file')).toEqual([FILE, 'project.gitops.push']);
  });

  test('routeReadLevel: every member reads /Config/agents; /Config/skills and /Config need project.file.read or a grant', () => {
    expect(routeReadLevel('/Config/agents/alpha.yaml', false, [])).toBe('read');
    expect(routeReadLevel('/Config/skills/triage/SKILL.md', false, [])).toBe('none');
    expect(routeReadLevel('/Config/skills/triage/SKILL.md', true, [])).toBe('read');
    expect(routeReadLevel('/Config/workflows/daily.md', false, [{ path: '/Config/workflows', level: 'write' }])).toBe('write');
  });
});

describe('M1 (A4.5): the root of the tree, and the workspace repository', () => {
  const access = (over: Partial<ConfigAccessFacts> = {}): ConfigAccessFacts => ({ kind: 'person', root: 'kortix.yaml', grants: [], ...over });
  const atRoot = (a: ConfigAccessFacts) => pathLevel({ config: { writes: new Set([AGENT, SKILL, FILE]), hidden: null, access: a } }, 'config', CONFIG_TREE_ROOT);
  const grant = (path: string, level: FolderGrant['level'], principalType: FolderGrant['principalType'] = 'user'): FolderGrant => ({ path, level, principalType, principalId: 'p1' });

  test('the root is `/Config`, the whole repository; no config path is `/Config` (config paths are repository-relative)', () => {
    expect(CONFIG_TREE_ROOT).toBe('/Config');
    expect(GIT_NEEDS_MANAGE_CODE).toBe('git_needs_manage');
  });

  test('a workspace owner or admin manages the root; every write action, or manage on each folder below /Config, does not', () => {
    expect(atRoot(access({ ownerOrAdmin: true }))).toBe('manage');
    expect(atRoot(access({ kind: 'service_account', ownerOrAdmin: true }))).toBe('manage');
    expect(atRoot(access())).toBe('none');
    expect(atRoot(access({ grants: ['/Config/agents', '/Config/skills', '/Config/kortix.yaml', '/Config/workflows'].map((top) => grant(top, 'manage')) }))).toBe('none');
  });

  test('a grant on the root itself counts; a session or an agent never takes its role there', () => {
    expect(atRoot(access({ grants: [grant('/Config', 'manage')] }))).toBe('manage');
    expect(atRoot(access({ grants: [grant('/Config', 'read')] }))).toBe('read');
    for (const kind of ['agent', 'borrowed'] as const) expect(atRoot(access({ kind, ownerOrAdmin: true }))).toBe('none');
    expect(atRoot(access({ kind: 'agent', grants: [grant('/', 'manage', 'agent')] }))).toBe('manage');
  });

  test('git: a person or a service account with manage at the root; an agent or a session never, a manage grant at the root included', () => {
    expect(mayUseWorkspaceGit(access({ ownerOrAdmin: true }))).toBe(true);
    expect(mayUseWorkspaceGit(access({ kind: 'service_account', ownerOrAdmin: true }))).toBe(true);
    expect(mayUseWorkspaceGit(access({ grants: [grant('/', 'manage')] }))).toBe(true);
    expect(mayUseWorkspaceGit(access())).toBe(false);
    expect(mayUseWorkspaceGit(access({ grants: [grant('/', 'write')] }))).toBe(false);
    for (const kind of ['agent', 'borrowed'] as const) {
      expect(mayUseWorkspaceGit(access({ kind, ownerOrAdmin: true, grants: [grant('/', 'manage', 'agent')] }))).toBe(false);
    }
  });

  test('below the root nothing changes: a config path takes its level as before', () => {
    const facts = { writes: new Set([AGENT]), hidden: null };
    expect(pathLevel({ config: { ...facts, access: access({ ownerOrAdmin: true }) } }, 'config', 'agents/alpha.yaml')).toBe(configAccessLevel('agents/alpha.yaml', facts, access()));
    expect(pathLevel({ config: { ...facts, access: access({ ownerOrAdmin: true }) } }, 'config', 'skills/triage/SKILL.md')).toBe('read');
  });
});

describe('A2.11: the read gates take the level of a person whose role lacks project.file.read', () => {
  const ROOT = 'kortix.yaml';
  test('gateReadLevel: read in /Config/agents (an agent prompt at its agent file), none in /Config/skills and /Config, raised by a grant', () => {
    expect(gateReadLevel('agents/alpha.yaml', ROOT, [])).toBe('read');
    expect(gateReadLevel('agents/alpha.md', ROOT, [])).toBe('read');
    expect(gateReadLevel('skills/triage/SKILL.md', ROOT, [])).toBe('none');
    expect(gateReadLevel('kortix.yaml', ROOT, [])).toBe('none');
    expect(gateReadLevel('workflows/daily.md', ROOT, [])).toBe('none');
    expect(gateReadLevel('skills/triage/SKILL.md', ROOT, [{ path: '/Config/skills/triage', level: 'read' }])).toBe('read');
    expect(gateReadLevel('workflows/daily.md', ROOT, [{ path: '/Config', level: 'write' }])).toBe('write');
  });

  test('gateReadsUnder: the whole config, an agents folder, or a folder a grant reaches into', () => {
    expect(gateReadsUnder('', ROOT, [])).toBe(true);
    expect(gateReadsUnder('agents', ROOT, [])).toBe(true);
    expect(gateReadsUnder('skills', ROOT, [])).toBe(false);
    expect(gateReadsUnder('workflows', ROOT, [])).toBe(false);
    expect(gateReadsUnder('skills', ROOT, [{ path: '/Config/skills/triage/SKILL.md', level: 'read' }])).toBe(true);
    // A nested root: the agents folder beside it is inside its folder.
    expect(gateReadsUnder('config', 'config/kortix.yaml', [])).toBe(true);
    expect(gateReadsUnder('skills', ROOT, [{ path: '/Config/agents/alpha.yaml', level: 'manage' }])).toBe(false);
  });

  test('roleRuleReadsEveryTop: only with project.file.read; configRoleRuleOthersLevel: what a plain member reads', () => {
    expect(roleRuleReadsEveryTop(true, ROOT)).toBe(true);
    expect(roleRuleReadsEveryTop(false, ROOT)).toBe(false);
    expect(['/Config/agents', '/Config/agents/alpha.yaml', '/Config/skills', '/Config/skills/triage', '/Config', '/Config/kortix.yaml'].map((tree) => configRoleRuleOthersLevel(tree, ROOT))).toEqual([
      'read',
      'read',
      'none',
      'none',
      'none',
      'none',
    ]);
  });
});

// Decision AD82: a "Can list" row on a config path shows names there and below; an agent's folder follows its file.
describe('listedTreePath (AD82)', () => {
  const root = 'kortix.yaml';

  test('a row on /Config lists every path below it', () => {
    expect(listedTreePath('/Config/agents/sales.yaml', { listed: ['/Config'], root })).toBe(true);
    expect(listedTreePath('/Config/skills/report/SKILL.md', { listed: ['/Config'], root })).toBe(true);
  });

  test('a row on an agent file lists its folder too', () => {
    expect(listedTreePath('/Config/agents/sales.yaml', { listed: ['/Config/agents/sales.yaml'], root })).toBe(true);
    expect(listedTreePath('/Config/agents/sales/notes.md', { listed: ['/Config/agents/sales.yaml'], root })).toBe(true);
    expect(listedTreePath('/Config/agents/ops.yaml', { listed: ['/Config/agents/sales.yaml'], root })).toBe(false);
  });

  test('no row: nothing is listed', () => {
    expect(listedTreePath('/Config/agents/sales.yaml', { root })).toBe(false);
    expect(listedTreePath('/Config/agents/sales.yaml', { listed: [], root })).toBe(false);
  });

  test('the seed marker records the step once', () => {
    expect(pathAccessListOf({ path_access_seed: { version: 'v', at: 'x', general: true, list: true } })).toBe(true);
    expect(pathAccessListOf({ path_access_seed: { version: 'v', at: 'x', general: true } })).toBe(false);
    expect(pathAccessListOf(null)).toBe(false);
  });
});

// Characterization for the shared rule chain: seeded agent, stored general
// access, hidden and closed combinations answer the same through all four
// level entry points before and after `ruleLevel` is shared.
describe('rule chain table: seeded agent, general row, hidden and closed across the four level entry points', () => {
  const tree = '/Config/skills/triage/SKILL.md';
  const path = 'skills/triage/SKILL.md';
  const actions = new Set([AGENT, SKILL, FILE, 'project.file.read']);
  const may = (action: string) => actions.has(action);
  const skillGrant = (level: FolderLevel): FolderGrant => ({ path: '/Config/skills', level, principalType: 'agent', principalId: 'sa' });
  const general: ConfigAccessFacts['general'] = { ownerOrAdmin: false, rows: [{ path: '/Config/skills', level: 'write' }] };
  const hidden = () => true;

  type Row = {
    name: string;
    kind: ConfigAccessFacts['kind'];
    grants?: FolderGrant[];
    seeded?: boolean;
    general?: ConfigAccessFacts['general'];
    hidden?: ConfigPathFacts['hidden'];
    closed?: boolean;
    expected: [ConfigAccessLevel, ConfigAccessLevel, ConfigAccessLevel, ConfigAccessLevel];
  };
  type ConfigAccessLevel = 'none' | 'read' | 'write' | 'manage';

  const rows: Row[] = [
    {
      name: 'seeded agent with no grants: none through all four entry points',
      kind: 'agent',
      seeded: true,
      expected: ['none', 'none', 'none', 'none'],
    },
    {
      name: 'seeded agent with a read grant: the grant raises every entry point to read',
      kind: 'agent',
      seeded: true,
      grants: [skillGrant('read')],
      expected: ['read', 'read', 'read', 'read'],
    },
    {
      name: 'person with a stored general row: write through all four entry points without any IAM action',
      kind: 'person',
      general,
      expected: ['write', 'write', 'write', 'write'],
    },
    {
      name: 'hidden person: configAccessLevel hides it, the other three keep the rule level',
      kind: 'person',
      hidden,
      expected: ['none', 'write', 'write', 'write'],
    },
    {
      name: 'hidden person with a read grant: the grant opens the hidden path only through configAccessLevel',
      kind: 'person',
      hidden,
      grants: [skillGrant('read')],
      expected: ['read', 'write', 'write', 'write'],
    },
    {
      name: 'closed share scope: configShareLevel drops the rule, a read grant opens it, the other three stay write',
      kind: 'person',
      closed: true,
      expected: ['write', 'none', 'write', 'write'],
    },
    {
      name: 'closed share scope with a read grant: only the grant remains on configShareLevel',
      kind: 'person',
      closed: true,
      grants: [skillGrant('read')],
      expected: ['write', 'read', 'write', 'write'],
    },
  ];

  for (const row of rows) {
    test(row.name, () => {
      const grants = row.grants ?? [];
      const facts: ConfigAccessFacts = {
        kind: row.kind,
        root: 'kortix.yaml',
        grants,
        ...(row.seeded === undefined ? {} : { seeded: row.seeded }),
        ...(row.general ? { general: row.general } : {}),
      };
      const access = configAccessLevel(path, { writes: actions, hidden: row.hidden ?? null }, facts);
      const share = configShareLevel(tree, 'kortix.yaml', may, facts, { closed: row.closed === true, holdsClosed: false });
      const top = configTreeTopLevel('/Config/skills', actions, facts);
      const level = treeLevel(tree, {
        kind: row.kind,
        root: 'kortix.yaml',
        grants,
        may,
        automerge: true,
        ...(row.seeded === undefined ? {} : { seeded: row.seeded }),
        ...(row.general ? { general: row.general } : {}),
      });
      expect([access, share, top, level]).toEqual(row.expected);
    });
  }
});
