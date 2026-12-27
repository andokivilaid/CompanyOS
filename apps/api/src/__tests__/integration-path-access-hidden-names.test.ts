/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * no record and no refusal names a file its reader may not read, and only a
 * person accepts an agent's held change (Drive-style Access Plan A8.3,
 * findings 8, 9 and 11 of the security review).
 *
 * The workspace started closed (AD55): nobody reads a file by role.
 * - READER reads change requests by role and `/Config/skills/triage` by a share. The
 *   sessions of an agent they started, which reads every skill, suggest a
 *   change of `skills/triage` and one of `skills/vault`: READER reads why the
 *   first waits, and no sentence for the second. The owner reads both.
 * - WRITER may write `/Config/skills/triage`. A revert of a version that also
 *   changed `skills/vault` answers 403 and names no path.
 * - An agent's removal of a file it may not read answers as the removal of a
 *   file that does not exist: 404, for both.
 * - A person whose role reads and writes config, and a file at level none: 403
 *   whether the config holds it or not, and whatever it holds. An agent's write
 *   of the very bytes of a file it may not read is held, as any other write.
 * - A file name that spells the end of the sentence that names it hides no
 *   second file from the check.
 * - `kortix.yaml` at level none, for a person who holds a section of it: the
 *   text they send is refused, equal or not; a form that edits the section
 *   works as before.
 * - The forms that edit an agent or a skill answer a person who may not run
 *   the agent as for a name no agent has, also for an edit that changes
 *   nothing. A person who may run it reads its file through it (AD83): the
 *   forms answer as to a person the file is shared with at read. An agent
 *   session gets no answer there: in view mode it has no repository.
 * - The connector views that name agents, and the refusal of a policy set's
 *   delete, leave out an agent whose file is not shared with the reader.
 * - A form that edits every agent which uses a thing (a policy set's rename, a
 *   connector's delete, a skill's removal) names such an agent's file to its
 *   readers only, in a refusal and in a held change's reason.
 * - A save that makes the config invalid names an issue of the files its author
 *   sent or reads; one line stands for every other.
 * - The routes that repeat a line of `kortix.yaml` (the secrets list, the
 *   environments) or of an agent's file (an App's agents) leave it out for a
 *   person that file is not shared with; a folder is shared with an agent
 *   they see only.
 * - A service account with `project.gitops.merge` does not merge an agent's
 *   held change: 403 `CR_HELD_NEEDS_PERSON`. Flag off: it merges, as before.
 *
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { LISTS, agentFile, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { personWithId, storeGrant } = await import('./helpers/path-access-fixtures');
const { KORTIX_AGENTS_RULE_ENTRY } = await import('./helpers/agent-boundary-rule');
const { upsertResourceGrant } = await import('../iam');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { createServiceAccount, ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { loadProjectRow } = await import('../projects/surface');
const { seedPathAccess } = await import('../projects/path-access-seed');
const { eq, sql } = await import('drizzle-orm');
const { apps, changeRequests, iamPolicies, iamRoleActions, iamRoles, projects, projectSessions } = await import('@kortix/db');
const { ensureProjectDrive } = await import('../drives/service');
const { sandboxMountLimit } = await import('../drives/volumes');
const { insertIntoView } = await import('./helpers/compat-views');
const { db } = await import('../shared/db');

const world = pathAccessSeedWorld('kortix-hidden-names-');
const { fx, workspaceAt } = world;

beforeAll(() => world.setup('integration-path-access-hidden-names'));
afterAll(() => world.teardown());

const skillMd = (name: string, text = `Synthetic ${name}.`) => `---\nname: ${name}\ndescription: ${text}\n---\n\n# ${name}\n`;
const FILES: Record<string, string> = {
  'kortix.yaml': ['default_agent: reader', 'imports:', '  - agents/', 'skills:', '  triage: skills/triage', '  vault: skills/vault', 'connectors:', KORTIX_AGENTS_RULE_ENTRY, ''].join('\n'),
  'agents/reader.yaml': agentFile('reader', LISTS.reader!, 'Reads things.'),
  'skills/triage/SKILL.md': skillMd('triage'),
  'skills/vault/SKILL.md': skillMd('vault'),
};
const READS = ['project.read', 'project.file.read', 'project.gitops.read', 'project.agent.read', 'project.skill.read'];

async function closedWorkspace(files: Record<string, string> = FILES) {
  const w = await workspaceAt('unseeded', files);
  await seedPathAccess((await loadProjectRow(w.projectId))!, { general: 'none' });
  clearAuthorizeCaches();
  return w;
}
const save = (as: Workspace, files: Record<string, string>, removes: string[] = []) =>
  call(as, 'POST', `/v1/projects/${as.projectId}/config/changes`, {
    base: fx.headOf(as),
    message: 'synthetic: a change',
    files: Object.entries(files).map(([path, content]) => ({ path, content })),
    removes,
  });
const requestOf = (r: { status: number; body: Record<string, unknown> }) => {
  expect([r.status, r.body.status]).toEqual([202, 'held']);
  return (r.body.change_request as { cr_id: string }).cr_id;
};
/** An agent session of `reader` on `w` that `launcher` started; `grants`: the agent's shares. */
async function session(w: Workspace, grants: Record<string, 'read' | 'write'>, launcher = w.owner) {
  const id = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'reader' });
  for (const [path, level] of Object.entries(grants)) await storeGrant(w, 'config', path, { type: 'service_account', id }, level);
  clearAuthorizeCaches();
  return (await fx.agentSession(w, launcher, [...READS, 'project.file.write', 'project.skill.write', 'project.config.automerge'], 'reader', { repository_access: false, repository_access_view: true })).bearer;
}

describe("a held change's record (finding 8)", () => {
  test('the person who started the session reads why a change waits only when they may read the file it names; the owner always', async () => {
    const w = await closedWorkspace();
    const reader = await personWithId(w, { actions: READS }, 'reader');
    await storeGrant(w, 'config', '/Config/skills/triage', { type: 'user', id: reader.userId }, 'read');
    const agents = [await session(w, { '/Config/skills': 'read' }, reader.userId), await session(w, {}, reader.userId)];
    const suggested = async (skill: string) =>
      requestOf(await save(agents.pop()!, { [`skills/${skill}/SKILL.md`]: skillMd(skill, 'Edited.') }));
    const requests = [await suggested('triage'), await suggested('vault')];
    /** The sentence of each request in the list and in its own read; null: left out. */
    const why = async (as: Workspace) => {
      const list = await call(as, 'GET', `/v1/projects/${w.projectId}/change-requests?status=all`);
      type Row = { cr_id: string; metadata: { held_change: { detail: string | null } } };
      return Promise.all(
        requests.map(async (crId) => {
          const show = await call(as, 'GET', `/v1/projects/${w.projectId}/change-requests/${crId}`);
          expect([list.status, show.status]).toEqual([200, 200]);
          const row = (list.body.change_requests as Row[]).find((cr) => cr.cr_id === crId)!;
          const shown = show.body.change_request as Row;
          expect(shown.metadata.held_change.detail).toBe(row.metadata.held_change.detail);
          return shown.metadata.held_change.detail;
        }),
      );
    };
    const sentence = (skill: string) => `Saving this change needs write on /Config/skills/${skill}/SKILL.md. Its author has read there.`;
    expect(await why(fx.as(w, reader.bearer))).toEqual([sentence('triage'), null]);
    expect(await why(w)).toEqual([sentence('triage'), sentence('vault')]);
  });
});

describe("a held change's record whose file name spells the end of its sentence", () => {
  test('a reader of the first half of the name reads no sentence: it names a file closed to them', async () => {
    const w = await closedWorkspace();
    const reader = await personWithId(w, { actions: READS }, 'reader');
    const odd = 'workflows/open.md. Its author has read there/closed.md';
    expect((await save(w, { 'workflows/open.md': '# open\n', [odd]: '# closed\n' })).status).toBe(200);
    await storeGrant(w, 'config', '/Config/workflows/open.md', { type: 'user', id: reader.userId }, 'read');
    const agent = await session(w, { '/Config/workflows': 'read' }, reader.userId);
    const crId = requestOf(await save(agent, { [odd]: '# edited\n' }));
    const detail = async (as: Workspace) =>
      ((await call(as, 'GET', `/v1/projects/${w.projectId}/change-requests/${crId}`)).body.change_request as { metadata: { held_change: { detail: string | null } } }).metadata.held_change.detail;
    expect(await detail(w)).toContain('closed.md');
    expect(await detail(fx.as(w, reader.bearer))).toBeNull();
  });
});

describe('a refusal (finding 9)', () => {
  test('a revert of a version that changed a file the person may not read answers 403 and names no path', async () => {
    const w = await closedWorkspace();
    const writer = await personWithId(w, { actions: [...READS, 'project.file.write', 'project.skill.write'] }, 'writer');
    await storeGrant(w, 'config', '/Config/skills/triage', { type: 'user', id: writer.userId }, 'write');
    const both = await save(w, { 'skills/triage/SKILL.md': skillMd('triage', 'Second.'), 'skills/vault/SKILL.md': skillMd('vault', 'Second.') });
    expect(both.status).toBe(200);
    const version = (both.body.version as { id: string }).id;
    const r = await call(fx.as(w, writer.bearer), 'POST', `/v1/projects/${w.projectId}/config/versions/${version}/revert`, {});
    expect([r.status, r.body.code, JSON.stringify(r.body).includes('vault')]).toEqual([403, 'config_level_insufficient', false]);
    expect(fx.headOf(w)).toBe(version);
    expect((await call(w, 'POST', `/v1/projects/${w.projectId}/config/versions/${version}/revert`, {})).status).toBe(200);
  });

  test("an agent's removal of a file it may not read answers as the removal of a file that does not exist", async () => {
    const w = await closedWorkspace();
    const agent = await session(w, { '/Config/skills/triage': 'write' });
    const [hidden, missing] = [await save(agent, {}, ['skills/vault/SKILL.md']), await save(agent, {}, ['skills/vault/other.md'])];
    expect([hidden.status, hidden.body.code]).toEqual([404, 'config_file_not_found']);
    expect([missing.status, missing.body]).toEqual([hidden.status, hidden.body]);
    // A file it reads is held or saved as before; a missing file it may read is named.
    const own = await save(agent, {}, ['skills/triage/other.md']);
    expect([own.status, own.body.code]).toEqual([400, 'config_path_not_found']);
  });
});

describe("a person's change of a config file nobody shared with them", () => {
  test('answers 403, saves and suggests nothing, and never tells whether the config holds the file or what it holds', async () => {
    const w = await closedWorkspace();
    const person = await personWithId(w, { actions: [...READS, 'project.file.write', 'project.skill.write', 'project.agent.write'] }, 'person');
    await storeGrant(w, 'config', '/Config/skills/triage', { type: 'user', id: person.userId }, 'write');
    const as = fx.as(w, person.bearer);
    /** Each pair differs only in what the config holds: the answers differ only in the path the person sent. */
    const alike = async (one: [string, () => ReturnType<typeof save>], other: [string, () => ReturnType<typeof save>]) => {
      const answers = [await one[1](), await other[1]()].map((r) => ({ status: r.status, body: r.body }));
      const masked = answers.map((r, i) => JSON.stringify(r).replaceAll([one, other][i]![0], '<path>'));
      expect([answers[0]!.status, answers[0]!.body.code]).toEqual([403, 'config_level_insufficient']);
      expect(masked[1]).toBe(masked[0]);
    };
    const remove = (path: string) => () => save(as, {}, [path]);
    await alike(['vault/SKILL.md', remove('skills/vault/SKILL.md')], ['vault/other.md', remove('skills/vault/other.md')]);
    const write = (path: string, content: string) => () => save(as, { [path]: content });
    const vault = 'skills/vault/SKILL.md';
    await alike([vault, write(vault, FILES[vault]!)], [vault, write(vault, skillMd('vault', 'A guess.'))]);
    // A file where the config holds a folder, and where it holds nothing.
    await alike(['vault', write('skills/vault', 'x')], ['ghost', write('skills/ghost', 'x')]);
    expect(await db.select().from(changeRequests).where(eq(changeRequests.projectId, w.projectId))).toEqual([]);
    // A file they write: a missing one is named, an existing one is removed.
    const own = await save(as, {}, ['skills/triage/other.md']);
    expect([own.status, own.body.code]).toEqual([400, 'config_path_not_found']);
  });
});

describe('kortix.yaml at level none, for a person who holds a section of it', () => {
  test('its text sent by them: 403, equal or not, and a section edit too; a form edits the section, as before', async () => {
    const w = await closedWorkspace();
    const root = FILES['kortix.yaml']!;
    const edited = root.replace('default_agent: reader\n', 'default_agent: reader\nproject:\n  name: Renamed\n');
    const actions = [...READS, 'project.file.write', 'project.settings.write', 'project.connector.write'];
    const person = await personWithId(w, { actions }, 'sections');
    const as = fx.as(w, person.bearer);
    const head = fx.headOf(w);
    const answers = [await save(as, { 'kortix.yaml': root }), await save(as, { 'kortix.yaml': edited }), await save(as, { 'kortix.yaml': `# a guess\n${root}` })];
    expect(answers.map((r) => [r.status, r.body.code])).toEqual(Array(3).fill([403, 'config_level_insufficient']));
    expect(new Set(answers.map((r) => JSON.stringify(r.body))).size).toBe(1);
    expect(fx.headOf(w)).toBe(head);
    // The server reads and edits the file itself here: the section right decides (AD29).
    const form = await call(as, 'PUT', `/v1/connectors/projects/${w.projectId}/connectors/kortix/policy-sets/synthetic`, { description: 'Synthetic.' });
    expect(form.status).toBe(200);
    expect(fx.headOf(w)).not.toBe(head);
    // With the file shared, their section edit saves.
    const reader = await personWithId(w, { actions }, 'sectionreader');
    await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: reader.userId }, 'read');
    const own = await save(fx.as(w, reader.bearer), { 'kortix.yaml': fx.fileAtHead(w, 'kortix.yaml')!.replace('default_agent: reader\n', 'default_agent: reader\nproject:\n  name: Renamed\n') });
    expect([own.status, own.body.status]).toEqual([200, 'applied']);
  });

  test('the file editor route: 404 as its read, whether the revision they name is the one the config holds or not', async () => {
    const w = await closedWorkspace();
    const actions = [...READS, 'project.file.write', 'project.gitops.push', 'project.settings.write', 'project.skill.write'];
    const person = await personWithId(w, { actions }, 'editor');
    const blob = (text: string) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
    const edit = async (as: Workspace, path: string, revision: string, content = FILES[path]!) => {
      const r = await call(as, 'PUT', `/v1/projects/${w.projectId}/files/content`, { path, ref: 'main', content, expected_revision: revision, message: 'synthetic: an edit' });
      return [r.status, r.body.error];
    };
    const as = fx.as(w, person.bearer);
    const head = fx.headOf(w);
    for (const path of ['kortix.yaml', 'skills/vault/SKILL.md']) {
      expect(await edit(as, path, blob(FILES[path]!))).toEqual([404, 'File not found']);
      expect(await edit(as, path, blob('a guess'))).toEqual([404, 'File not found']);
    }
    expect(fx.headOf(w)).toBe(head);
    // A file they read: a wrong revision conflicts, and the edit is theirs to suggest.
    await storeGrant(w, 'config', '/Config/skills/triage', { type: 'user', id: person.userId }, 'read');
    const triage = 'skills/triage/SKILL.md';
    expect((await edit(as, triage, blob('a guess')))[0]).toBe(409);
    expect((await edit(as, triage, blob(FILES[triage]!), skillMd('triage', 'Edited.')))[0]).toBe(202);
  });

  test('an agent session that may save sections itself: held, equal or not', async () => {
    const w = await closedWorkspace();
    const root = FILES['kortix.yaml']!;
    const statuses = [(await save(await session(w, {}), { 'kortix.yaml': root })).status, (await save(await session(w, {}), { 'kortix.yaml': `# a guess\n${root}` })).status];
    expect(statuses).toEqual([202, 202]);
  });
});

describe('the rule views of the connectors', () => {
  test('leave out an agent whose file is not shared with the reader; the owner sees each', async () => {
    const files = {
      ...FILES,
      'agents/drafter.yaml': agentFile('drafter', LISTS.drafter!, 'Drafts things.'),
    };
    const w = await workspaceAt('unseeded', files);
    await seedPathAccess((await loadProjectRow(w.projectId))!, { general: 'none' });
    clearAuthorizeCaches();
    const person = await personWithId(w, { actions: [...READS, 'project.connector.read', 'project.connector.write'] }, 'connectors');
    await storeGrant(w, 'config', '/Config/agents/reader.yaml', { type: 'user', id: person.userId }, 'read');
    const views = async (as: Workspace) => {
      const at = `/v1/connectors/projects/${w.projectId}`;
      const matrix = await call(as, 'GET', `${at}/rules-matrix`);
      const agents = await call(as, 'GET', `${at}/connectors/kortix/agents`);
      expect([matrix.status, agents.status]).toEqual([200, 200]);
      const names = (body: Record<string, unknown>) => (body.agents as Array<{ agent: string }>).map((row) => row.agent).filter((name) => name !== 'mykortix').sort();
      return [names(matrix.body), names(agents.body), JSON.stringify([matrix.body, agents.body]).includes('drafter')];
    };
    expect(await views(w)).toEqual([['drafter', 'reader'], ['drafter', 'reader'], true]);
    expect(await views(fx.as(w, person.bearer))).toEqual([['reader'], ['reader'], false]);
  });

  test("a policy set: its users are the reader's agents only, and a refused delete names no other", async () => {
    const files = {
      ...FILES,
      'kortix.yaml': `${FILES['kortix.yaml']!}  - slug: synthetic-crm\n    provider: mcp\n    url: https://crm.example.test/mcp\n    policy_sets:\n      careful:\n        policies:\n          - { match: "*", action: require_approval }\n`,
      'agents/reader.yaml': `${agentFile('reader', LISTS.reader!, 'Reads things.')}    policy_sets: { synthetic-crm: careful }\n`,
      'agents/drafter.yaml': `${agentFile('drafter', LISTS.drafter!, 'Drafts things.')}    policy_sets: { synthetic-crm: careful }\n`,
    };
    const w = await workspaceAt('unseeded', files);
    await seedPathAccess((await loadProjectRow(w.projectId))!, { general: 'none' });
    clearAuthorizeCaches();
    const person = await personWithId(w, { actions: [...READS, 'project.connector.read', 'project.connector.write'] }, 'sets');
    const sets = `/v1/connectors/projects/${w.projectId}/connectors/synthetic-crm/policy-sets`;
    const usersOf = async (as: Workspace) => ((await call(as, 'GET', sets)).body.sets as Array<{ name: string; agents: string[] }>).find((set) => set.name === 'careful')!.agents;
    const refusal = async (as: Workspace) => {
      const r = await call(as, 'DELETE', `${sets}/careful`);
      expect([r.status, r.body.code]).toEqual([409, 'policy_set_in_use']);
      return [r.body.agents, String(r.body.error)];
    };
    const as = fx.as(w, person.bearer);
    expect(await usersOf(w)).toEqual(['drafter', 'reader']);
    expect(await usersOf(as)).toEqual([]);
    expect(await refusal(as)).toEqual([[], 'policy set "careful" is used by 2 agents nobody shared with you. Give those agents another set first.']);
    await storeGrant(w, 'config', '/Config/agents/reader.yaml', { type: 'user', id: person.userId }, 'read');
    expect(await usersOf(as)).toEqual(['reader']);
    expect(await refusal(as)).toEqual([['reader'], 'policy set "careful" is used by "reader" and 1 agent nobody shared with you. Give those agents another set first.']);
    expect(await refusal(w)).toEqual([['drafter', 'reader'], 'policy set "careful" is used by "drafter", "reader". Give those agents another set first.']);
  });
});

describe('a form that edits the files of agents the request does not name', () => {
  const CRM = 'synthetic-crm';
  const connector = (slug: string) => `  - slug: ${slug}\n    provider: mcp\n    url: https://crm.example.test/mcp\n    policy_sets:\n      careful:\n        policies:\n          - { match: "*", action: require_approval }\n`;
  const WITH = {
    ...FILES,
    'kortix.yaml': `${FILES['kortix.yaml']!}${connector(CRM)}`,
    'agents/drafter.yaml': `${agentFile('drafter', LISTS.drafter!, 'Drafts things.')}    skills: [triage]\n    policy_sets: { ${CRM}: careful }\n`,
  };
  const actions = [...READS, 'project.connector.read', 'project.connector.write', 'project.agent.write', 'project.skill.write', 'project.file.write'];
  const forms = (w: Workspace): Array<[string, string, unknown]> => {
    const at = `/v1/connectors/projects/${w.projectId}/connectors/${CRM}`;
    return [
      ['PUT', `${at}/policy-sets/careful/name`, { name: 'calm' }],
      ['DELETE', at, undefined],
      ['POST', `/v1/projects/${w.projectId}/skills/remove`, { folder: 'skills/triage', confirm: true }],
    ];
  };

  test('a person: 403 that names no file while the agent is closed to them; its readers learn which file it is', async () => {
    const w = await closedWorkspace(WITH);
    const person = await personWithId(w, { actions }, 'forms');
    await storeGrant(w, 'config', '/Config/skills/triage', { type: 'user', id: person.userId }, 'write');
    const as = fx.as(w, person.bearer);
    const head = fx.headOf(w);
    for (const [method, path, body] of forms(w)) {
      const r = await call(as, method, path, body);
      expect([method, path, r.status, r.body.code, JSON.stringify(r.body).includes('drafter')]).toEqual([method, path, 403, 'config_level_insufficient', false]);
    }
    expect(fx.headOf(w)).toBe(head);
    expect(await db.select().from(changeRequests).where(eq(changeRequests.projectId, w.projectId))).toEqual([]);
    await storeGrant(w, 'config', '/Config/agents/drafter.yaml', { type: 'user', id: person.userId }, 'read');
    for (const [method, path, body] of forms(w)) {
      const r = await call(as, method, path, body);
      expect([method, path, r.status, (r.body.reason as { text: string }).text]).toEqual([method, path, 202, expect.stringContaining('/Config/agents/drafter.yaml. Its author has read there.')]);
    }
  });

  test("an agent session: the held change's reason names the file only when the agent reads it", async () => {
    for (const reads of [false, true]) {
      const w = await closedWorkspace({ ...WITH, 'agents/reader.yaml': FILES['agents/reader.yaml']!.replace('connectors: []', 'connectors: [kortix]') });
      expect((await call(w, 'POST', `/v1/connectors/projects/${w.projectId}/connectors/sync`)).status).toBe(200);
      const id = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'reader' });
      await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'service_account', id }, 'write');
      if (reads) await storeGrant(w, 'config', '/Config/agents/drafter.yaml', { type: 'service_account', id }, 'read');
      clearAuthorizeCaches();
      const agent = (await fx.agentSession(w, w.owner, [...actions.filter((action) => !action.startsWith('project.agent.')), 'project.config.automerge'], 'reader', { repository_access: false, repository_access_view: true })).bearer;
      // The connector's delete: an agent's rename of a policy set asks a person first, whatever its rules say.
      const [method, path, body] = forms(w)[1]!;
      const r = await call(agent, method, path, body);
      expect([r.status, String((r.body.reason as { text: string } | undefined)?.text), JSON.stringify(r.body).includes('drafter')]).toEqual([202, expect.stringContaining(reads ? 'on /Config/agents/drafter.yaml. Its author has read there.' : 'edits a file that is not shared with its author'), reads]);
    }
  });
});

describe('a save that makes the config invalid', () => {
  const ROOT = (set: string, environment = '') =>
    `${FILES['kortix.yaml']!}  - slug: synthetic-crm\n    provider: mcp\n    url: https://crm.example.test/mcp\n    policy_sets:\n      ${set}:\n        policies:\n          - { match: "*", action: require_approval }\n${environment}`;
  const READER = (more: string) => `${agentFile('reader', LISTS.reader!, 'Reads things.')}${more}`;
  const actions = [...READS, 'project.file.write', 'project.agent.write', 'project.connector.write', 'project.settings.write'];

  test("the issue of an agent's file closed to the author is one line that names nothing; the owner reads it, and so does a reader of the file", async () => {
    const w = await closedWorkspace({ ...FILES, 'kortix.yaml': ROOT('careful'), 'agents/drafter.yaml': `${agentFile('drafter', LISTS.drafter!, 'Drafts things.')}    policy_sets: { synthetic-crm: careful }\n` });
    const person = await personWithId(w, { actions }, 'invalid');
    await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: person.userId }, 'write');
    const as = fx.as(w, person.bearer);
    const issues = async (who: Workspace, files: Record<string, string>) => {
      const r = await save(who, files);
      expect([r.status, r.body.code, r.body.issue_count]).toEqual([422, 'MANIFEST_INVALID', (r.body.issues as unknown[]).length]);
      return { paths: [...new Set((r.body.issues as Array<{ path: string }>).map((issue) => issue.path))], text: JSON.stringify(r.body) };
    };
    const renamed = { 'kortix.yaml': ROOT('calm') };
    const closed = await issues(as, renamed);
    expect(closed.paths).toEqual(['config']);
    expect(closed.text).not.toContain('drafter');
    // Their own mistake in the same file stays, beside the line for the other. Not `default_agent`: naming no agent
    // there makes a default session run unrestricted, which needs every agent action (403 before the validation).
    const ownMistake = await issues(as, { 'kortix.yaml': `${ROOT('calm')}default_environment: ghost\n` });
    expect(ownMistake.paths.sort()).toEqual(['config', 'default_environment']);
    const open = ['agents.drafter.policy_sets.synthetic-crm'];
    expect((await issues(w, renamed)).paths).toEqual(open);
    await storeGrant(w, 'config', '/Config/agents/drafter.yaml', { type: 'user', id: person.userId }, 'read');
    expect((await issues(as, renamed)).paths).toEqual(open);
  });

  test('the issue of a file the author sent lists no name of a file closed to them', async () => {
    const w = await closedWorkspace({ ...FILES, 'kortix.yaml': ROOT('careful', 'environments:\n  synthetic-machine:\n    image: ubuntu:24.04\n'), 'agents/reader.yaml': READER('') });
    const person = await personWithId(w, { actions }, 'lists');
    await storeGrant(w, 'config', '/Config/agents/reader.yaml', { type: 'user', id: person.userId }, 'manage');
    const wrong = { 'agents/reader.yaml': READER('    environment: synthetic-machin\n    policy_sets: { synthetic-crm: other }\n') };
    const [theirs, owners] = [await save(fx.as(w, person.bearer), wrong), await save(w, wrong)].map((r) => [r.status, (r.body.issues as Array<{ path: string }>).map((issue) => issue.path).sort(), JSON.stringify(r.body)] as const);
    expect(theirs!.slice(0, 2)).toEqual(owners!.slice(0, 2));
    expect([owners![2].includes('synthetic-machine'), owners![2].includes('careful')]).toEqual([true, true]);
    expect([theirs![2].includes('synthetic-machine'), theirs![2].includes('careful')]).toEqual([false, false]);
  });
});

describe('a route that repeats a line of a config file', () => {
  const ENVIRONMENT = (name: string) => `  ${name}:\n    image: ubuntu:24.04\n    setup:\n      - echo ${name}\n`;
  const ROOT = `${FILES['kortix.yaml']!.replace('  - agents/\n', '  - agents/\n  - machines.yaml\n')}env:\n  required: [SYNTHETIC_NEEDED]\n  optional: [SYNTHETIC_EXTRA]\ndefault_environment: base\nenvironments:\n${ENVIRONMENT('base')}`;
  const WITH = {
    ...FILES,
    'kortix.yaml': ROOT,
    'machines.yaml': `environments:\n${ENVIRONMENT('spare')}`,
    'agents/reader.yaml': `${FILES['agents/reader.yaml']}    apps: [synthetic-app]\n`,
  };
  const actions = [...READS, 'project.secret.read', 'project.app.read'];

  test("the secrets list: kortix.yaml's `env` names go with the file, and the answer does not say whether it was read", async () => {
    const w = await closedWorkspace(WITH);
    const reader = await personWithId(w, { actions }, 'reader');
    const env = async (as: Workspace) => {
      const { status, body } = await call(as, 'GET', `/v1/projects/${w.projectId}/secrets`);
      return [status, body.required, body.optional, body.manifest_status, body.manifest_error];
    };
    const listed = [200, ['SYNTHETIC_NEEDED'], ['SYNTHETIC_EXTRA'], 'loaded', undefined];
    expect(await env(w)).toEqual(listed);
    expect(await env(fx.as(w, reader.bearer))).toEqual([200, [], [], 'loaded', undefined]);
    await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: reader.userId }, 'read');
    expect(await env(fx.as(w, reader.bearer))).toEqual(listed);
  });

  test('the environments: each with the file that declares it, and the default with both', async () => {
    const w = await closedWorkspace(WITH);
    const reader = await personWithId(w, { actions }, 'reader');
    const seen = async (as: Workspace) => {
      const { status, body } = await call(as, 'GET', `/v1/projects/${w.projectId}/environments`);
      return [status, (body.environments as Array<{ name: string }>).map(({ name }) => name).sort(), body.default_environment];
    };
    expect(await seen(w)).toEqual([200, ['base', 'spare'], 'base']);
    expect(await seen(fx.as(w, reader.bearer))).toEqual([200, [], null]);
    await storeGrant(w, 'config', '/Config/machines.yaml', { type: 'user', id: reader.userId }, 'read');
    expect(await seen(fx.as(w, reader.bearer))).toEqual([200, ['spare'], null]);
    await storeGrant(w, 'config', '/Config/kortix.yaml', { type: 'user', id: reader.userId }, 'read');
    expect(await seen(fx.as(w, reader.bearer))).toEqual([200, ['base', 'spare'], 'base']);
  });

  test('a broken kortix.yaml: only a person who may read it learns that', async () => {
    const w = await closedWorkspace({ ...WITH, 'kortix.yaml': 'environments: [\n' });
    const reader = await personWithId(w, { actions }, 'reader');
    const answers = async (as: Workspace) => {
      const [environments, secrets] = [await call(as, 'GET', `/v1/projects/${w.projectId}/environments`), await call(as, 'GET', `/v1/projects/${w.projectId}/secrets`)];
      return [environments.status, environments.body.environments, secrets.status, secrets.body.manifest_status];
    };
    expect((await answers(w))[0]).toBe(400);
    expect(await answers(fx.as(w, reader.bearer))).toEqual([200, [], 200, 'loaded']);
  });

  test("an App's agents: the ones whose file is shared with the reader", async () => {
    const w = await closedWorkspace(WITH);
    const reader = await personWithId(w, { actions }, 'reader');
    const [app] = await db
      .insert(apps)
      .values({ projectId: w.projectId, accountId: w.accountId, slug: 'synthetic-app', name: 'Synthetic', routeKey: `synthetic-${crypto.randomUUID().slice(0, 8)}`, accessMode: 'project' } as never)
      .returning({ appId: apps.appId });
    const agents = async (as: Workspace) => {
      const { status, body } = await call(as, 'GET', `/v1/projects/${w.projectId}/apps/${app!.appId}/agents`);
      return [status, (body.agents as Array<{ agent_name: string }>).map((agent) => agent.agent_name)];
    };
    expect(await agents(w)).toEqual([200, ['reader']]);
    expect(await agents(fx.as(w, reader.bearer))).toEqual([200, []]);
    await storeGrant(w, 'config', '/Config/agents/reader.yaml', { type: 'user', id: reader.userId }, 'read');
    expect(await agents(fx.as(w, reader.bearer))).toEqual([200, ['reader']]);
  });

  test('the agents a folder can be shared with are the ones the person sees; another name answers as a missing one', async () => {
    const w = await closedWorkspace(WITH);
    const manager = await personWithId(w, { actions: [...actions, 'project.write', 'project.file.write'] }, 'manager');
    const { driveId } = await ensureProjectDrive(w.accountId, w.projectId);
    await storeGrant(w, 'config', '/Config/skills/triage', { type: 'user', id: manager.userId }, 'manage');
    const as = fx.as(w, manager.bearer);
    const listed = async (who: Workspace) => ((await call(who, 'GET', `/v1/drives/${driveId}/principals`)).body.agents as Array<{ id: string }>).map(({ id }) => id);
    const share = async (name: string) => {
      const r = await call(as, 'PUT', `/v1/drives/${driveId}/access`, { path: '/Config/skills/triage', principalType: 'agent', principalId: name, level: 'read' });
      return [r.status, r.body.error];
    };
    const missing = await share('nobody');
    expect(missing[0]).toBe(404);
    expect([await listed(w), await listed(as)]).toEqual([['reader'], []]);
    expect(await share('reader')).toEqual(missing);
    // Once the agent ran, its identity exists: still the answer of a missing one.
    await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'reader' });
    expect(await share('reader')).toEqual(missing);
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'reader', principalType: 'member', principalId: manager.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    expect(await listed(as)).toEqual(['reader']);
    // Seen now: no longer the answer of a missing one. Its rules leave out project.file.read, so a /Config/skills share gives
    // it nothing and is refused by name (AD77).
    const seen = await call(as, 'PUT', `/v1/drives/${driveId}/access`, { path: '/Config/skills/triage', principalType: 'agent', principalId: 'reader', level: 'read' });
    expect([seen.status, seen.body.code]).toEqual([422, 'agent_cannot_read_files']);
  });

  test("an agent's mount plan names no folder the person does not see, mounted or past the limit", async () => {
    const w = await closedWorkspace();
    await db
      .update(projects)
      .set({ metadata: sql`jsonb_set(${projects.metadata}, '{experimental}', coalesce(${projects.metadata} -> 'experimental', '{}'::jsonb) || '{"shared_drives": true}'::jsonb)` })
      .where(eq(projects.projectId, w.projectId));
    const reader = await personWithId(w, { actions: READS }, 'reader');
    const { driveId } = await ensureProjectDrive(w.accountId, w.projectId);
    const agent = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'reader' });
    const limit = await sandboxMountLimit();
    const folders = Array.from({ length: limit + 2 }, (_, i) => `/Folder ${String(i).padStart(2, '0')}`);
    for (const folder of folders) await storeGrant(w, 'folder', folder, { type: 'service_account', id: agent }, 'read');
    await storeGrant(w, 'folder', folders.at(-1)!, { type: 'user', id: reader.userId }, 'read');
    const plan = async (as: Workspace) => {
      const { status, body } = await call(as, 'GET', `/v1/drives/${driveId}/agents/reader/mounts`);
      return [status, (body.mounts as Array<{ path: string }>).map(({ path }) => path), body.skipped];
    };
    const whole = await plan(w);
    expect([whole[0], (whole[1] as string[]).length + (whole[2] as string[]).length, (whole[2] as string[]).includes(folders.at(-1)!)]).toEqual([200, folders.length, true]);
    expect(await plan(fx.as(w, reader.bearer))).toEqual([200, [], [folders.at(-1)]]);
  });
});

describe('the forms that edit an agent or a skill, for a person its file is not shared with', () => {
  /** A closed workspace, a person who edits agents there, and the six forms they send for one agent name. */
  async function formsWorld() {
    const w = await closedWorkspace();
    const actions = [...READS, 'project.agent.write', 'project.connector.read', 'project.connector.write', 'project.secret.read'];
    const person = await personWithId(w, { actions }, 'forms');
    const as = fx.as(w, person.bearer);
    const project = `/v1/projects/${w.projectId}`;
    const connectors = `/v1/connectors/projects/${w.projectId}`;
    const forms = async (agent: string) => {
      const answers = [
        await call(as, 'PUT', `${project}/agents/${agent}/scope`, { connectors: [] }),
        await call(as, 'POST', `${project}/agents/${agent}/grants`, { kind: 'kortix_permissions', item: 'project.read' }),
        await call(as, 'PUT', `${project}/agents/${agent}/config`, { behavior: { description: 'Reads things.' } }),
        await call(as, 'PUT', `${connectors}/agents/${agent}/access/kortix`, { accounts: [] }),
        await call(as, 'PUT', `${connectors}/connectors/kortix/policies?policy_set=@${agent}`, { policies: [] }),
        await call(as, 'GET', `${connectors}/connectors/kortix/policies?policy_set=@${agent}`),
      ];
      return answers.map((r) => [r.status, r.body.code]);
    };
    const mayRun = async () => {
      await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'reader', principalType: 'member', principalId: person.userId, grantedBy: w.owner });
      clearAuthorizeCaches();
    };
    return { w, person, forms, mayRun };
  }

  test('an agent they may not run answers as no agent; one they may run, as a file they read (AD83): no answer holds a line of the file', async () => {
    const { w, forms, mayRun } = await formsWorld();
    const head = fx.headOf(w);
    // An agent they may not run either: the answers of a name no agent has.
    const none = await forms('nobody');
    expect(none.map(([status]) => status)).toEqual([404, 404, 404, 404, 404, 404]);
    expect((await forms('reader')).slice(0, 5)).toEqual(none.slice(0, 5));
    // One they may run: they read its file through it (AD83). An edit is a suggestion (202), an edit that changes
    // nothing answers 200, a policy set the agent lacks answers 404; nothing lands.
    await mayRun();
    const viaAgent = await forms('reader');
    expect(viaAgent).toEqual([
      [202, undefined],
      [200, undefined],
      [202, undefined],
      [200, undefined],
      [404, 'policy_set_not_found'],
      [404, 'policy_set_not_found'],
    ]);
    expect(fx.headOf(w)).toBe(head);
    // A person who may run it and to whom its file is shared at read, in a workspace of its own (the
    // suggestions above are open in this one): the same answers.
    const shared = await formsWorld();
    await shared.mayRun();
    await storeGrant(shared.w, 'config', '/Config/agents/reader.yaml', { type: 'user', id: shared.person.userId }, 'read');
    const sharedHead = fx.headOf(shared.w);
    expect(await shared.forms('reader')).toEqual(viaAgent);
    expect(fx.headOf(shared.w)).toBe(sharedHead);
  });

  test('a new skill: the same refusal whether its name is taken or free', async () => {
    const w = await closedWorkspace();
    const person = await personWithId(w, { actions: [...READS, 'project.skill.write', 'project.settings.write'] }, 'skills');
    const as = fx.as(w, person.bearer);
    const create = async (name: string) => {
      const r = await call(as, 'POST', `/v1/projects/${w.projectId}/skills`, { name, description: 'Synthetic.', body: 'Synthetic.' });
      return [r.status, r.body.code, String(r.body.message).replace(name, '<name>')];
    };
    const taken = await create('vault');
    expect(taken.slice(0, 2)).toEqual([403, 'config_level_insufficient']);
    expect(await create('unknown')).toEqual(taken);
    // With a level on the folder the name is taken as before: the create never writes over a skill.
    for (const level of ['read', 'write'] as const) {
      await storeGrant(w, 'config', '/Config/skills/vault', { type: 'user', id: person.userId }, level);
      expect((await create('vault')).slice(0, 2)).toEqual([409, 'skill_exists']);
    }
  });

  test('a new skill or agent, by an agent session: refused before any name is read, taken or free', async () => {
    const files = { ...FILES, 'agents/drafter.yaml': agentFile('drafter', LISTS.drafter!, 'Drafts things.') };
    // Its list and its stored metadata both allow the repository: view mode alone refuses it (M1).
    const sessionOn = async (w: Workspace) => (await fx.agentSession(w, w.owner, [...READS, 'project.agent.write', 'project.file.write', 'project.skill.write'], 'reader', { repository_access: true })).bearer;
    const newSkill = (as: Workspace, name: string) => call(as, 'POST', `/v1/projects/${as.projectId}/skills`, { name, description: 'Synthetic.', body: 'Synthetic.' });
    const w = await closedWorkspace(files);
    const head = fx.headOf(w);
    const as = await sessionOn(w);
    const answers = [];
    for (const name of ['vault', 'unknown']) answers.push(await newSkill(as, name));
    for (const name of ['drafter', 'nobody']) answers.push(await call(as, 'PUT', `/v1/projects/${w.projectId}/agents/${name}/config`, { behavior: { description: 'Synthetic.' } }));
    for (const r of answers) expect([r.status, r.body]).toEqual([403, answers[0]!.body]);
    expect(answers[0]!.body.code).toBe('session_repository_access_denied');
    expect(fx.headOf(w)).toBe(head);
    // Flag off, the same session reaches the name check, as before.
    const off = await newSkill(await sessionOn(await workspaceAt('off', files)), 'vault');
    expect([off.status, off.body.code]).toEqual([409, 'skill_exists']);
  });
});

describe("an agent's write of a file it may not read", () => {
  test('is held whether or not it equals the file; of a file it reads, an equal write changes nothing', async () => {
    const w = await closedWorkspace();
    const vault = 'skills/vault/SKILL.md';
    const triage = 'skills/triage/SKILL.md';
    const agents = [await session(w, { '/Config/skills/triage': 'read' }), await session(w, {}), await session(w, {})];
    const equal = await save(agents[0]!, { [vault]: FILES[vault]! });
    const other = await save(agents[1]!, { [vault]: skillMd('vault', 'A guess.') });
    expect([equal.status, other.status]).toEqual([202, 202]);
    const same = await save(agents[2]!, { [triage]: FILES[triage]! });
    expect([same.status, same.body.noop]).toEqual([200, true]);
  });
});

describe("who merges an agent's held change (finding 11)", () => {
  /** A service account of `w` whose project role holds the merge and the writes. */
  async function robot(w: Workspace) {
    const account = await createServiceAccount({ accountId: w.accountId, name: `robot-${crypto.randomUUID().slice(0, 8)}`, createdBy: w.owner });
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `robot-${roleId.slice(0, 8)}`, name: 'Synthetic robot', scopeType: 'project' });
    await db.insert(iamRoleActions).values([...READS, 'project.gitops.merge', 'project.file.write', 'project.skill.write'].map((action) => ({ roleId, action })));
    await insertIntoView(db, iamPolicies, { accountId: w.accountId, principalType: 'token', principalId: account.serviceAccountId, roleId, scopeType: 'project', scopeId: w.projectId });
    clearAuthorizeCaches();
    return { id: account.serviceAccountId, bearer: fx.as(w, account.secret) };
  }
  /** The held change request of `r`, its session open to the whole workspace: the service account reads it. */
  const shared = async (r: Parameters<typeof requestOf>[0]) => {
    const crId = requestOf(r);
    const [cr] = await db.select({ session: changeRequests.originSessionId }).from(changeRequests).where(eq(changeRequests.crId, crId));
    await db.update(projectSessions).set({ visibility: 'project' }).where(eq(projectSessions.sessionId, cr!.session!));
    return crId;
  };
  const merge = (as: Workspace, crId: string) => call(as, 'POST', `/v1/projects/${as.projectId}/change-requests/${crId}/merge`, { expected_revision: 1 });

  test('path_access on: a service account gets 403 CR_HELD_NEEDS_PERSON and nothing is saved; the owner merges', async () => {
    const w = await closedWorkspace();
    const bot = await robot(w);
    await storeGrant(w, 'config', '/Config/skills', { type: 'service_account', id: bot.id }, 'manage');
    const crId = await shared(await save(await session(w, { '/Config/skills': 'read' }), { 'skills/triage/SKILL.md': skillMd('triage', 'Edited.') }));
    const head = fx.headOf(w);
    const refused = await merge(bot.bearer, crId);
    expect([refused.status, refused.body.code, fx.headOf(w)]).toEqual([403, 'CR_HELD_NEEDS_PERSON', head]);
    expect((await merge(w, crId)).status).toBe(200);
  });

  test('path_access off: the service account merges it, as before', async () => {
    const w = await workspaceAt('off', FILES);
    const bot = await robot(w);
    const agent = (await fx.agentSession(w, w.owner, [...READS, 'project.file.write', 'project.skill.write'], 'reader')).bearer;
    const crId = await shared(await save(agent, { 'skills/triage/SKILL.md': skillMd('triage', 'Edited.') }));
    expect((await merge(bot.bearer, crId)).status).toBe(200);
  });
});

describe('"Can list" (AD82) names nothing the read scope hides (AD45)', () => {
  test('a skill IAM closes to a person is not listed in /Config/skills; its folder and its file answer as a free name', async () => {
    const w = await closedWorkspace();
    const holder = await personWithId(w, { actions: ['project.read', 'project.skill.read'] }, 'vault-holder');
    const person = await personWithId(w, { actions: ['project.read', 'project.skill.read'] }, 'lister');
    // `triage` is theirs to use, `vault` another person's: IAM closes it to them.
    for (const [skill, userId] of [['triage', person.userId], ['vault', holder.userId]] as const) {
      await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'skill', resourceId: skill, principalType: 'member', principalId: userId, grantedBy: w.owner });
    }
    clearAuthorizeCaches();
    const { driveId } = await ensureProjectDrive(w.accountId, w.projectId);
    const ls = async (as: Workspace, path: string) => {
      const r = await call(as, 'GET', `/v1/drives/${driveId}/files?path=${encodeURIComponent(path)}`);
      return [r.status, ((r.body.entries ?? []) as Array<{ path: string; access?: string }>).map((e) => `${e.path}:${e.access}`).sort()];
    };
    const read = async (as: Workspace, path: string) => {
      const r = await call(as, 'GET', `/v1/drives/${driveId}/files/content?path=${encodeURIComponent(path)}`);
      return [r.status, r.body.code];
    };
    const as = fx.as(w, person.bearer);
    expect(await ls(as, '/Config/skills')).toEqual([200, ['/Config/skills/triage:list']]);
    expect(await read(as, '/Config/skills/triage/SKILL.md')).toEqual([403, 'list_only']);
    expect(await read(as, '/Config/skills/vault/SKILL.md')).toEqual(await read(as, '/Config/skills/synthetic-free/SKILL.md'));
    expect(await ls(as, '/Config/skills/vault')).toEqual(await ls(as, '/Config/skills/synthetic-free'));
    // The holder lists `vault`, not `triage`.
    expect(await ls(fx.as(w, holder.bearer), '/Config/skills')).toEqual([200, ['/Config/skills/vault:list']]);
  });

  test('a skill folder the manifest does not declare, that IAM closes to a person: not listed in /Config/skills; its file answers as a free name', async () => {
    const w = await closedWorkspace({ ...FILES, 'skills/ghost/SKILL.md': skillMd('ghost') });
    const holder = await personWithId(w, { actions: ['project.read', 'project.skill.read'] }, 'ghost-holder');
    const person = await personWithId(w, { actions: ['project.read', 'project.skill.read'] }, 'lister');
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'skill', resourceId: 'ghost', principalType: 'member', principalId: holder.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    const { driveId } = await ensureProjectDrive(w.accountId, w.projectId);
    const names = async (as: Workspace) => {
      const r = await call(as, 'GET', `/v1/drives/${driveId}/files?path=${encodeURIComponent('/Config/skills')}`);
      return ((r.body.entries ?? []) as Array<{ path: string }>).map((e) => e.path).filter((p) => p.endsWith('/ghost'));
    };
    const read = async (as: Workspace, path: string) => {
      const r = await call(as, 'GET', `/v1/drives/${driveId}/files/content?path=${encodeURIComponent(path)}`);
      return [r.status, r.body.code];
    };
    const as = fx.as(w, person.bearer);
    expect(await names(as)).toEqual([]);
    expect(await read(as, '/Config/skills/ghost/SKILL.md')).toEqual(await read(as, '/Config/skills/synthetic-free/SKILL.md'));
    // A change that names the file answers the same as one that names a free name, however the path is spelled.
    const removal = async (path: string) => {
      const r = await save(as, {}, [path]);
      return [r.status, r.body.code];
    };
    for (const shape of ['skills/NAME/SKILL.md', 'skills/NAME/.//SKILL.md', 'skills//NAME/SKILL.md', 'skills/./NAME/SKILL.md']) {
      expect([shape, await removal(shape.replace('NAME', 'ghost'))]).toEqual([shape, await removal(shape.replace('NAME', 'synthetic-free'))]);
    }
    // The holder lists it, by name.
    const theirs = fx.as(w, holder.bearer);
    expect(await names(theirs)).toEqual(['/Config/skills/ghost']);
    expect(await read(theirs, '/Config/skills/ghost/SKILL.md')).toEqual([403, 'list_only']);
  });

  test('a file of the volume that no config level opens (no config path) answers as a free name: on the raw config route and in Files', async () => {
    const w = await closedWorkspace({ ...FILES, 'docs/open.md': 'Synthetic notes.\n' });
    const person = await personWithId(w, { actions: ['project.read'] }, 'lister');
    const as = fx.as(w, person.bearer);
    const raw = async (path: string) => {
      const r = await call(as, 'GET', `/v1/projects/${w.projectId}/files/content?path=${encodeURIComponent(path)}`);
      return [r.status, r.body.code];
    };
    // A config file the head holds: seen by name.
    expect(await raw('kortix.yaml')).toEqual([403, 'list_only']);
    expect(await raw('docs/open.md')).toEqual(await raw('docs/synthetic-free.md'));
    const { driveId } = await ensureProjectDrive(w.accountId, w.projectId);
    const files = async (path: string) => {
      const r = await call(as, 'GET', `/v1/drives/${driveId}/files/content?path=${encodeURIComponent(path)}`);
      return [r.status, r.body.code];
    };
    expect(await files('/Config/docs/open.md')).toEqual(await files('/Config/docs/synthetic-free.md'));
    // The owner reads it on the raw route.
    expect((await call(w, 'GET', `/v1/projects/${w.projectId}/files/content?path=docs/open.md`)).status).toBe(200);
  });

  test("only what a config level opens is listed, whatever IAM's file read: a file no config path names answers as a free name on both routes, and workspace content (memory, an app's files) to a person who does not read files", async () => {
    const w = await closedWorkspace({ ...FILES, 'docs/open.md': 'Synthetic notes.\n', 'memory/notes.md': 'Synthetic memory.\n', 'apps/site/index.html': '<p>synthetic</p>\n' });
    const { driveId } = await ensureProjectDrive(w.accountId, w.projectId);
    for (const [label, actions] of [['file-reader', ['project.read', 'project.file.read']], ['lister', ['project.read']]] as const) {
      const as = fx.as(w, (await personWithId(w, { actions: [...actions] }, label)).bearer);
      const raw = async (path: string) => {
        const r = await call(as, 'GET', `/v1/projects/${w.projectId}/files/content?path=${encodeURIComponent(path)}`);
        return [r.status, r.body.code];
      };
      const files = async (path: string) => {
        const r = await call(as, 'GET', `/v1/drives/${driveId}/files/content?path=${encodeURIComponent(path)}`);
        return [r.status, r.body.code];
      };
      const names = async (folder: string) => {
        const r = await call(as, 'GET', `/v1/drives/${driveId}/files?path=${encodeURIComponent(folder)}`);
        return ((r.body.entries ?? []) as Array<{ path: string }>).map((e) => e.path);
      };
      // A config file the head holds: seen by name, on both routes.
      expect([label, await raw('kortix.yaml'), await files('/Config/kortix.yaml')]).toEqual([label, [403, 'list_only'], [403, 'list_only']]);
      // Workspace content is IAM's file read's to open: a person who holds it reads it, whatever any level.
      const content = label === 'lister' ? [['memory/notes.md', 'memory/synthetic-free.md'], ['apps/site/index.html', 'apps/site/synthetic-free.html']] : [];
      for (const [path, free] of [['docs/open.md', 'docs/synthetic-free.md'], ...content] as Array<[string, string]>) {
        expect([label, path, await raw(path)]).toEqual([label, path, await raw(free)]);
        expect([label, path, await files(`/Config/${path}`)]).toEqual([label, path, await files(`/Config/${free}`)]);
      }
      for (const folder of ['/Config', '/Config/docs', '/Config/memory', '/Config/apps', '/Config/apps/site']) {
        expect([label, folder, (await names(folder)).filter((p) => /\/(docs|memory|apps)(\/|$)/.test(p))]).toEqual([label, folder, []]);
      }
    }
  });
});
