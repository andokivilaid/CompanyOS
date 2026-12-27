/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * stored general access on day one (Drive-style Access Plan A2.12, AD38,
 * AD40, AD43).
 *
 * Two workspaces hold the same split config and the same principals, made
 * before the operator's switch turned `path_access` on in both (day one: the
 * roles exist when the switch stores general access). In one, general access
 * is forgotten (`seeded-live`: the seed marker without `general`, no general
 * rows): a person's rule is today's live role rule. In the other the switch
 * stored it (`seeded`): a person's rule is the general access rows. Every
 * principal asks the same surfaces of both: the Files tree at the top and in
 * each area folder of `/Config`, the access view of each area folder and of
 * a path below it, a file read in each area, the project raw read and the config
 * versions (what `kortix config pull` reads), a save of a file in each area
 * (saved, a suggestion, or refused), and a share of a path in each area. Each answer is the same, but the differences Design B
 * and AD82 name for day one, each asserted:
 * - (a) a custom role that holds a write action without `project.file.read`
 *   (WRITER): the live rule writes through the routes, but the tree shows
 *   nothing; stored, the role's row gives write and the tree shows it;
 * - (b) workspace owners and admins on `/Config` itself, `/Config/skills` and
 *   the rest of `/Config`: the live rule gives write plus share; stored,
 *   manage (AD43). The Files root lists `/Config` at manage in both: the
 *   owner term of the root (AD81) holds for the live rule too;
 * - (c) everyone in the workspace lists `/Config` ("Can list", AD82): a
 *   person who opens less than all of it sees the other names at `list`, and
 *   a read or a save there answers 403 with the request to send.
 *
 * Principals: the account owner (OWNER), an account admin (ADMIN), a project
 * manager (MANAGER), a project member (PLAIN), a custom role that reads files
 * (READER), a custom role with the agent and skill writes and no file read
 * (WRITER), READER's role held through a team (GROUPED), a service account
 * whose role reads files and writes skills (SA: it keeps the live rule), and
 * My Kortix started by OWNER (BORROWED: a session that acts as its person,
 * at its person's level, AD85). Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { CONFIG, SKILL_MD, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { insertIntoView } = await import('./helpers/compat-views');
const { sql } = await import('drizzle-orm');
const { accountGroupMembers, accountGroups, accountMembers, iamPolicies, iamRoleActions, iamRoles, projectMembers } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { createAccountToken } = await import('../repositories/account-tokens');
const { createServiceAccount } = await import('../repositories/service-accounts');
const { ensureProjectDrive } = await import('../drives/service');

const world = pathAccessSeedWorld('kortix-general-seed-');
const { fx, workspaceAt, operatorPut, forgetGeneralAccess, generalRows } = world;

beforeAll(() => world.setup('integration-path-access-general-seed'));
afterAll(() => world.teardown());

const PRINCIPALS = ['OWNER', 'ADMIN', 'MANAGER', 'PLAIN', 'READER', 'WRITER', 'GROUPED', 'SA', 'BORROWED'] as const;
type Who = (typeof PRINCIPALS)[number];

const READS_FILES = ['project.read', 'project.file.read'];
/** WRITER's role: the writes by agent or skill name, no `project.file.read` (the member-tier WRITER of `member-tier-workspace.ts`). */
const WRITES_NO_READ = ['project.read', 'project.agent.write', 'project.skill.write'];

/** A person of `w`'s account: a system project role, a custom role of `actions` (held directly or through a new team), or none; their bearer. */
async function person(
  w: Workspace,
  role: { projectRole: 'manager' | 'member' } | { actions: string[]; viaTeam?: boolean } | 'none',
  accountRole: 'member' | 'admin' = 'member',
): Promise<Workspace> {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`general-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole, isSuperAdmin: false });
  if (role !== 'none' && 'projectRole' in role) await insertIntoView(db, projectMembers, { accountId: w.accountId, projectId: w.projectId, userId, projectRole: role.projectRole });
  else if (role !== 'none') {
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `general-${roleId.slice(0, 8)}`, name: 'Synthetic role', scopeType: 'project' });
    await db.insert(iamRoleActions).values(role.actions.map((action) => ({ roleId, action })));
    let principal: { type: 'user' | 'group'; id: string } = { type: 'user', id: userId };
    if (role.viaTeam) {
      const [team] = await db.insert(accountGroups).values({ accountId: w.accountId, name: 'Synthetic team' }).returning({ groupId: accountGroups.groupId });
      await db.insert(accountGroupMembers).values({ groupId: team!.groupId, userId });
      principal = { type: 'group', id: team!.groupId };
    }
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, ${principal.type}, ${principal.id}, ${roleId}, 'project', ${w.projectId})`);
  }
  clearAuthorizeCaches();
  return { ...w, token: (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-general-person' })).secretKey };
}

/** A `kortix_sa_` bearer whose project role reads files and writes skills. */
async function serviceAccount(w: Workspace): Promise<Workspace> {
  const sa = await createServiceAccount({ accountId: w.accountId, name: `general-${crypto.randomUUID().slice(0, 8)}`, createdBy: w.owner });
  const roleId = crypto.randomUUID();
  await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `general-sa-${roleId.slice(0, 8)}`, name: 'Synthetic service role', scopeType: 'project' });
  await db.insert(iamRoleActions).values([...READS_FILES, 'project.skill.write'].map((action) => ({ roleId, action })));
  await insertIntoView(db, iamPolicies, { accountId: w.accountId, principalType: 'token', principalId: sa.serviceAccountId, roleId, scopeType: 'project', scopeId: w.projectId });
  clearAuthorizeCaches();
  return { ...w, token: sa.secret };
}

/** The principals of `w`, each a bearer. */
async function principalsOf(w: Workspace): Promise<Record<Who, Workspace>> {
  return {
    OWNER: w,
    ADMIN: await person(w, 'none', 'admin'),
    MANAGER: await person(w, { projectRole: 'manager' }),
    PLAIN: await person(w, { projectRole: 'member' }),
    READER: await person(w, { actions: READS_FILES }),
    WRITER: await person(w, { actions: WRITES_NO_READ }),
    GROUPED: await person(w, { actions: READS_FILES, viaTeam: true }),
    SA: await serviceAccount(w),
    BORROWED: (await fx.myKortixSession(w, w.owner)).bearer,
  };
}

/** The tree paths the matrix asks, one per area of `/Config` and a path below each. */
const ACCESS_PATHS = ['/Config/agents', '/Config/agents/writer.yaml', '/Config/skills', '/Config/skills/triage', '/Config', '/Config/kortix.yaml'];
const READ_FILES = ['/Config/agents/writer.yaml', '/Config/skills/triage/SKILL.md', '/Config/kortix.yaml'];
const TREES = ['/', '/Config/agents', '/Config/skills', '/Config'];

/** The save each principal sends in each area: a content line (write saves it), on a file of its own where it can be. */
const saves = (w: Workspace, who: Who): Record<string, { path: string; content: string }> => ({
  agents: { path: `agents/writer-edit.yaml`, content: fx.fileAtHead(w, 'agents/writer-edit.yaml')!.replace(/description: .*/, `description: Edited by ${who}.`) },
  skills: { path: 'skills/triage/SKILL.md', content: `${SKILL_MD}\nA note by ${who}.\n` },
  config: { path: `workflows/${who.toLowerCase()}.md`, content: `# ${who}\n\nA synthetic workflow.\n` },
});

/** One answer of the matrix: the surface, and what the parity compares. */
type Cell = [string, unknown];

/** Every answer of `who` on `w`, in a fixed order. */
async function answersOf(w: Workspace, as: Workspace, who: Who): Promise<Cell[]> {
  const drive = (await ensureProjectDrive(w.accountId, w.projectId)).driveId;
  const q = encodeURIComponent;
  const out: Cell[] = [];
  for (const tree of TREES) {
    const r = await call(as, 'GET', `/v1/drives/${drive}/files?path=${q(tree)}`);
    const entries = (r.body.entries as Array<{ path: string; access?: string }> | undefined) ?? [];
    out.push([`tree ${tree}`, [r.status, entries.filter((e) => e.path !== '/Users' && !e.path.startsWith('/Users/')).map((e) => `${e.path}:${e.access ?? ''}`).sort()]]);
  }
  for (const path of ACCESS_PATHS) {
    const r = await call(as, 'GET', `/v1/drives/${drive}/access?path=${q(path)}`);
    out.push([`access ${path}`, [r.status, r.body.access ?? null, r.body.grantable ?? null]]);
  }
  for (const path of READ_FILES) out.push([`read ${path}`, (await call(as, 'GET', `/v1/drives/${drive}/files/content?path=${q(path)}`)).status]);
  out.push(['raw agents/writer.yaml', (await call(as, 'GET', `/v1/projects/${w.projectId}/files/raw?path=agents/writer.yaml`)).status]);
  out.push(['config versions', (await call(as, 'GET', `/v1/projects/${w.projectId}/config/versions?limit=1`)).status]);
  for (const [top, file] of Object.entries(saves(w, who))) {
    const r = await call(as, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: fx.headOf(w), message: `synthetic: ${top} by ${who}`, files: [file], removes: [] });
    out.push([`save ${top}`, [r.status, r.body.status ?? null, r.body.code ?? null]]);
  }
  for (const path of ['/Config/agents/writer.yaml', '/Config/skills/triage', '/Config/kortix.yaml']) {
    const r = await call(as, 'PUT', `/v1/drives/${drive}/access`, { path, principalType: 'agent', principalId: 'drafter', level: 'read' });
    out.push([`share ${path}`, [r.status, r.body.code ?? null]]);
  }
  return out;
}

describe('day one: stored general access answers as the live role rule, but the differences Design B and AD82 name', () => {
  const answers = new Map<Who, Cell[]>();
  let live: Awaited<ReturnType<typeof dayOne>>;
  let stored: Awaited<ReturnType<typeof dayOne>>;

  /** A workspace with every principal, then the operator's switch; `live`: general access forgotten after it. */
  async function dayOne(live: boolean) {
    const w = await workspaceAt('off');
    const people = await principalsOf(w);
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    if (live) await forgetGeneralAccess(w);
    clearAuthorizeCaches();
    return { w, people };
  }

  beforeAll(async () => {
    live = await dayOne(true);
    stored = await dayOne(false);
  });

  test('the switch stored general access: everyone lists /Config and reads /Config/agents; each role that gets more than that has its row (the system Manager role, READER, WRITER and GROUPED roles)', async () => {
    const rows = await generalRows(stored.w);
    // Everyone in the workspace: "Can list" on /Config (AD82) and read on /Config/agents only (a plain member opens nothing in /Config/skills or /Config).
    expect(rows.filter((r) => r.who === 'workspace')).toEqual([
      { who: 'workspace', path: '/Config', level: 'list', source: 'seed' },
      { who: 'workspace', path: '/Config/agents', level: 'read', source: 'seed' },
    ]);
    // The system Manager role: write on all of /Config (one row on the root, AD81), manage on /Config/agents (it writes agents).
    expect(rows.filter((r) => r.who === 'role:manager').map((r) => [r.path, r.level])).toEqual([
      ['/Config', 'write'],
      ['/Config/agents', 'manage'],
    ]);
    // Each custom role gets a row where it gets more than everyone, nested below one /Config (AD81): READER's and
    // GROUPED's read all of /Config (one /Config row), WRITER's manages /Config/agents and writes /Config/skills,
    // SA's reads /Config and writes /Config/skills.
    expect(rows.filter((r) => r.who.startsWith('role:general-')).map((r) => `${r.path} ${r.level}`).sort()).toEqual([
      '/Config read',
      '/Config read',
      '/Config read',
      '/Config/agents manage',
      '/Config/skills write',
      '/Config/skills write',
    ]);
    expect(rows.every((r) => r.source === 'seed')).toBe(true);
  });

  for (const who of PRINCIPALS) {
    test(`${who}: every surface answers the same, but the listed day-one differences`, async () => {
      const before = await answersOf(live.w, live.people[who], who);
      const after = await answersOf(stored.w, stored.people[who], who);
      answers.set(who, after);
      expect(after.map(([surface]) => surface)).toEqual(before.map(([surface]) => surface));
      const differences = after.flatMap(([surface, on], i) => (JSON.stringify(on) === JSON.stringify(before[i]![1]) ? [] : [{ surface, live: before[i]![1], stored: on }]));
      expect(differences).toEqual(DAY_ONE_DIFFERENCES[who] ?? []);
    });
  }

  test('the matrix is not vacuous: a plain member reads /Config/agents only and suggests there; the owner saves everywhere; a session never shares', () => {
    const at = (who: Who, surface: string) => answers.get(who)?.find(([s]) => s === surface)?.[1];
    expect(at('PLAIN', 'access /Config/agents')).toEqual([200, 'read', true]);
    // AD82: a plain member sees kortix.yaml by name ("Can list"), so the read says how to ask.
    expect(at('PLAIN', 'read /Config/kortix.yaml')).toBe(403);
    expect(at('PLAIN', 'save agents')).toEqual([202, 'held', null]);
    expect(at('READER', 'read /Config/kortix.yaml')).toBe(200);
    expect(at('OWNER', 'save config')).toEqual([200, 'applied', null]);
    expect(at('MANAGER', 'share /Config/agents/writer.yaml')).toEqual([200, null]);
    expect(at('BORROWED', 'share /Config/agents/writer.yaml')).toEqual([403, 'session_cannot_share']);
  });
});

type Difference = { surface: string; live: unknown; stored: unknown };

/**
 * Difference (b), AD43: a workspace owner or admin manages `/Config` itself,
 * `/Config/skills` and the rest of `/Config` (the live rule: write, plus
 * share). The tree lists it, and the access view says it. `workflows`:
 * `/Config/workflows` exists (OWNER's save made it before the principal
 * asked). The Files root lists `/Config` at manage for the person in both
 * (the root's owner term, AD81); only the session (`surfaces: 'tree'`),
 * whose live rule takes no owner term, lists it at write live. `/Project`,
 * which the switch made, is the same in both.
 */
const ownerOrAdminManages = (workflows: boolean, surfaces: 'tree' | 'tree and access' = 'tree and access'): Difference[] => {
  const config = (level: string, agents: string) =>
    // `/Config/connectors`: the switch moved the root's connector into `connectors/<slug>/connector.yaml` (AD91).
    ['/Config/agents', '/Config/connectors', '/Config/kortix.yaml', '/Config/skills', ...(workflows ? ['/Config/workflows'] : [])].map((p) => `${p}:${p === '/Config/agents' ? agents : level}`);
  const tree: Difference[] = [
    ...(surfaces === 'tree' ? [{ surface: 'tree /', live: [200, ['/Config:write', '/Project:manage']], stored: [200, ['/Config:manage', '/Project:manage']] }] : []),
    { surface: 'tree /Config/skills', live: [200, ['/Config/skills/triage:write']], stored: [200, ['/Config/skills/triage:manage']] },
    { surface: 'tree /Config', live: [200, config('write', 'manage')], stored: [200, config('manage', 'manage')] },
  ];
  if (surfaces === 'tree') return tree;
  return [
    ...tree,
    ...['/Config/skills', '/Config/skills/triage', '/Config', '/Config/kortix.yaml'].map((path) => ({ surface: `access ${path}`, live: [200, 'write', true], stored: [200, 'manage', true] })),
  ];
};

/**
 * Difference (c), AD82: everyone in the workspace lists `/Config` ("Can
 * list"). A person who opens less than all of it sees the other names at
 * `list`: the Files root lists `/Config` at list (live: none, a folder on
 * the way to `/Config/agents`), a read there answers 403 (live: 404), and a
 * save of a file that exists there answers 403 `list_only` with the request
 * to send. `skills`: the person opens nothing in `/Config/skills` (the
 * listing and the save of `skills/triage/SKILL.md`). A save of a new file
 * (`save config`) answers as before: no name is listed there.
 */
const listedConfig = {
  root: { surface: 'tree /', live: [200, ['/Config:none']], stored: [200, ['/Config:list']] },
  skillsTree: { surface: 'tree /Config/skills', live: [404, []], stored: [200, ['/Config/skills/triage:list']] },
  readSkill: { surface: 'read /Config/skills/triage/SKILL.md', live: 404, stored: 403 },
  readRoot: { surface: 'read /Config/kortix.yaml', live: 404, stored: 403 },
  save: (area: 'skills') => ({ surface: `save ${area}`, live: [403, 403, 'project_role_insufficient'], stored: [403, null, 'list_only'] }),
};

/**
 * The answers stored general access changes on day one (Design B), by
 * principal; every other answer equals the live rule's.
 * - PLAIN: difference (c) only. It reads `/Config/agents` (everyone's
 *   read), and lists the rest of `/Config`, the folder of each resource
 *   collection (`/Config/connectors`, AD91) included.
 * - OWNER, ADMIN: difference (b).
 * - BORROWED (OWNER's My Kortix): (b) in the tree it lists as its person;
 *   the access view, the saves and the shares do not change (it saves at
 *   OWNER's level both ways, AD85, and a session never shares).
 * - WRITER: difference (a). The live rule shows `/Config` nothing but
 *   everyone's read on `/Config/agents`, and the skill read and save fail the read
 *   gate (no `project.file.read`); stored, its role's row gives manage on
 *   `/Config/agents` and write on `/Config/skills`, and the tree, the read and the save
 *   follow it. Difference (c) for the rest of `/Config`.
 * - READER, GROUPED: none. Their role reads every area, so its row is one
 *   `/Config` read: the root answers read, as the live rule does.
 */
const DAY_ONE_DIFFERENCES: Partial<Record<Who, Difference[]>> = {
  OWNER: ownerOrAdminManages(false),
  ADMIN: ownerOrAdminManages(true),
  BORROWED: ownerOrAdminManages(true, 'tree'),
  PLAIN: [
    listedConfig.root,
    listedConfig.skillsTree,
    { surface: 'tree /Config', live: [200, ['/Config/agents:read']], stored: [200, ['/Config/agents:read', '/Config/connectors:list', '/Config/kortix.yaml:list', '/Config/skills:list', '/Config/workflows:list']] },
    listedConfig.readSkill,
    listedConfig.readRoot,
    listedConfig.save('skills'),
  ],
  WRITER: [
    listedConfig.root,
    { surface: 'tree /Config/skills', live: [404, []], stored: [200, ['/Config/skills/triage:write']] },
    { surface: 'tree /Config', live: [200, ['/Config/agents:read']], stored: [200, ['/Config/agents:manage', '/Config/connectors:list', '/Config/kortix.yaml:list', '/Config/skills:write', '/Config/workflows:list']] },
    { surface: 'read /Config/skills/triage/SKILL.md', live: 404, stored: 200 },
    listedConfig.readRoot,
    { surface: 'save skills', live: [403, 403, 'project_role_insufficient'], stored: [200, 'applied', null] },
  ],
};
