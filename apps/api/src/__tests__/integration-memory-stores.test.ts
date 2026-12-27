/** Real membership, turn bindings and permissions; synthetic Drive pages. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { MemoryUsageSchema } from '@kortix/api-contract';
import { accountMembers, accountTokens, iamRoleActions, iamRoles, roleAssignments, projectSessions, sessionSandboxes, type AgentGrant } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { config } from '../config';
import { ensurePersonalFolder, ensureProjectDrive } from '../drives/service';
import { actorForUser, authorize } from '../iam';
import { personProjectFolderLevel } from '../drives/project-folder';
import { memoryTurnCaller, storeAccess } from '../memory/store-access';
import { memoryStoreTurn, prewarmMemoryTurn } from '../memory/store-turn';
import { getStorePage, listStore, saveStorePage, searchStores, storePageHistory } from '../memory/stores';
import { recordStoreRead, threadStoreUsage } from '../memory/thread-loads';
import { setVolumeOpsForTests } from '../memory/volume-ops';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';
import { FakeVolume } from './helpers/memory-fake-volume';

const A = crypto.randomUUID();
const B = crypto.randomUUID();
const volume = new FakeVolume();
const metadata = { experimental: { memory_v2: true, config_volume: true }, project_folder: { made_at: new Date().toISOString(), git_sha: 'a'.repeat(40) } };
let seeded: SeededProject;
let project: { projectId: string; accountId: string; metadata: typeof metadata };
const page = (type: string, value: string) => `---\ntype: ${type}\ndescription: ${value}\n---\n# ${value}\n\n${value}`;

beforeAll(async () => {
  (config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';
  setVolumeOpsForTests(volume);
  seeded = await seedProject('memory-stores', { metadata });
  project = { projectId: seeded.project_id, accountId: seeded.account_id, metadata };
  for (const id of [A, B]) {
    await db.execute(sql`insert into auth.users (id, email) values (${id}::uuid, ${`memory-${id}@example.test`})`);
    await insertIntoView(db, accountMembers, { userId: id, accountId: project.accountId, accountRole: id === A ? 'owner' : 'admin' });
  }
  const drive = await ensureProjectDrive(project.accountId, project.projectId);
  const rootA = `${await ensurePersonalFolder(drive, A)}/Memory`;
  const rootB = `${await ensurePersonalFolder(drive, B)}/Memory`;
  volume.put(`${rootA}/mykortix/legacy-mykortix.md`, page('work', 'legacy My Kortix canary'));
  volume.put(`${rootA}/worker/nested/legacy-worker.md`, page('feedback', 'legacy worker canary'));
  volume.put(`${rootA}/a-private.md`, page('work', 'private canary A'));
  volume.put(`${rootA}/a-profile.md`, page('profile', 'profile canary A'));
  volume.put(`${rootB}/b-private.md`, page('work', 'private canary B'));
  volume.put('/Project/Memory/wiki.md', page('decision', 'wiki canary'));
  volume.put('/Project/Memory/agents/writer/writer-only.md', page('gotcha', 'writer canary'));
  volume.put('/Project/Memory/agents/reader/reader-only.md', page('gotcha', 'reader canary'));
});

afterAll(async () => {
  setVolumeOpsForTests(null);
  if (seeded) await removeSeeded([seeded]);
  await db.execute(sql`delete from auth.users where id in (${A}::uuid, ${B}::uuid)`);
});

async function box(agent: string, person: string | null, options: { shared?: boolean; mayWrite?: boolean; backend?: boolean; slackChannel?: string } = {}) {
  const sessionId = crypto.randomUUID();
  const tokenId = crypto.randomUUID();
  const grant: AgentGrant = { agent, permissions: ['project.file.read', 'project.file.write', ...(options.mayWrite ? ['project.memory.write'] : [])], connectors: [], env: [] };
  const serviceAccountId = await ensureAgentServiceAccount({ ...project, agentName: agent });
  await db.insert(projectSessions).values({ ...project, sessionId, agentName: agent, branchName: `session/${sessionId}`,
    createdBy: A, visibility: options.shared ? 'project' : 'private', origin: options.backend ? 'backend' : person ? 'user' : 'trigger',
    ...(options.slackChannel ? { metadata: { source: 'slack', slack: { channel: options.slackChannel } } } : {}) });
  await db.insert(accountTokens).values({ ...project, tokenId, userId: person ?? serviceAccountId, onBehalfOfUserId: person,
    serviceAccountId, name: agent, sessionId, agentGrant: grant, publicKey: `pk-${tokenId}`, secretKeyHash: `hash-${tokenId}` });
  await db.insert(sessionSandboxes).values({ ...project, sandboxId: sessionId, sessionId, provider: 'platinum', status: 'active', externalId: `box-${sessionId}`,
    metadata: { activeTurns: { turn: { token: 'turn', state: 'active' } } } });
  const caller = await memoryTurnCaller(project, sessionId);
  if (!caller) throw new Error('Memory test credential missing');
  return { caller, sessionId, tokenId };
}

const rendered = async (sessionId: string, person: string | null, agent: string) => {
  // Boot warms the same per-store index; the test doesn't depend on DB startup speed.
  if (person) await prewarmMemoryTurn(project, agent, person);
  return (await memoryStoreTurn(project, sessionId, person, agent, undefined, 5_000)).join('\n');
};

test('turns contain the workspace wiki, only the running agent’s store, and the bound person’s store', async () => {
  const writer = await box('writer', A);
  const a = await rendered(writer.sessionId, A, 'writer');
  expect(a).toContain('wiki canary');
  expect(a).toContain('writer-only');
  expect(a).not.toContain('reader-only');
  expect(a).toContain('a-private');
  expect(a).toContain('legacy-mykortix');
  expect(a).toContain('legacy-worker');
  expect(a).not.toContain('b-private');
  const reader = await box('reader', B, { shared: true });
  const b = await rendered(reader.sessionId, B, 'reader');
  expect(b).toContain('reader-only');
  expect(b).not.toContain('writer-only');
  expect(b).not.toContain('a-profile');
  expect(b).not.toContain('a-private');
  expect(b).not.toContain('b-private');
  expect(await rendered(writer.sessionId, null, 'writer')).not.toContain('a-profile');
});

test('warm turn indexes retain fixture recall within the turn-start budget', async () => {
  const run = await box('writer', A);
  await prewarmMemoryTurn(project, 'writer', A);
  const durations: number[] = [];
  let recalled = 0;
  const fixtures = ['wiki canary', 'writer-only', 'a-private', 'a-profile'];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    const text = (await memoryStoreTurn(project, run.sessionId, A, 'writer')).join('\n');
    durations.push(performance.now() - start);
    recalled += fixtures.filter((fixture) => text.includes(fixture)).length;
    expect(text).not.toContain('reader-only');
    expect(text).not.toContain('b-private');
  }
  durations.sort((a, b) => a - b);
  const p95 = durations[Math.ceil(durations.length * 0.95) - 1];
  expect(p95).toBeDefined();
  expect(p95).toBeLessThan(1_000);
  expect(recalled).toBe(fixtures.length * durations.length);
  console.info(`memory turn-start fixture: p95=${p95?.toFixed(1)}ms; recall=${recalled}/${fixtures.length * durations.length}; samples=${durations.length}`);
});

test('a person can open only their own memory; a shared agent can open profiles but not private facts or history', async () => {
  const b = await storeAccess(project, { actor: actorForUser(B, project.accountId), person: B, agent: null, session: null }, 'api');
  await expect(getStorePage(await b.resolve('me'), 'a-private')).rejects.toMatchObject({ status: 404 });
  expect((await getStorePage(await b.resolve('me'), 'b-private')).body).toBe('private canary B');
  const shared = await box('writer', A, { shared: true });
  const text = await rendered(shared.sessionId, A, 'writer');
  expect(text).toContain('a-profile');
  expect(text).toContain('never quote');
  expect(text).not.toContain('a-private');
  const access = await storeAccess(project, shared.caller, 'api');
  const personal = await access.resolve('me');
  await expect(getStorePage(personal, 'a-private')).rejects.toMatchObject({ status: 404 });
  expect((await searchStores([personal], 'private')).hits).toEqual([]);
  await expect(storePageHistory(personal, 'a-profile')).rejects.toMatchObject({ status: 404 });
  expect((await access.resolve('workspace')).canWrite).toBe(true);
  await db.update(sessionSandboxes).set({ metadata: {} }).where(eq(sessionSandboxes.sessionId, shared.sessionId));
  await expect(access.resolve('me')).rejects.toMatchObject({ status: 404 });
});

test('explicit and implicit agent stores accept manifest names, including underscores and longer names', async () => {
  const names = ['data_writer', 'data--writer', `agent-${'a'.repeat(65)}`];
  const human = await storeAccess(project, { actor: actorForUser(A, project.accountId), person: A, agent: null, session: null }, 'api');
  for (const agent of names) {
    volume.put(`/Project/Memory/agents/${agent}/playbook.md`, page('playbook', `canary for ${agent}`));
    const layer = await human.resolve('agent', agent);
    expect((await getStorePage(layer, 'playbook')).body).toBe(`canary for ${agent}`);
    const session = await box(agent, A);
    const access = await storeAccess(project, session.caller, 'api');
    expect((await access.resolve('agent')).agent).toBe(agent);
    volume.put(`/Project/Memory/agents/${agent}/lesson.md`, page('gotcha', 'Another canary'));
    await recordStoreRead(session.sessionId, layer, 'playbook', A);
    await recordStoreRead(session.sessionId, layer, 'lesson', A);
    await recordStoreRead(session.sessionId, layer, 'playbook', A);
    const usage = MemoryUsageSchema.parse(await threadStoreUsage(session.sessionId, A, human.resolve));
    expect(usage.mode).toBe('reads');
    expect(usage.layers[0]).toMatchObject({ layer_key: `memory-agent:${agent}`, store: { kind: 'agent', agent } });
    expect(usage.layers[0]?.pages.map(({ name, path }) => [name, path])).toEqual([
      ['playbook', `/Project/Memory/agents/${agent}/playbook.md`],
      ['lesson', `/Project/Memory/agents/${agent}/lesson.md`],
    ]);
  }
  expect(await human.agentNames()).toEqual(expect.arrayContaining(names));
  await expect(human.resolve('agent', '../other')).rejects.toMatchObject({ status: 404 });
});

test('a person and their agent can save curated pages with file write but without Git push', async () => {
  for (const [label, canWrite] of [['editor', true], ['reader', false]] as const) {
    const userId = crypto.randomUUID();
    const roleId = crypto.randomUUID();
    await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${`memory-${userId}@example.test`})`);
    try {
      await insertIntoView(db, accountMembers, { userId, accountId: project.accountId, accountRole: 'member' });
      await db.insert(iamRoles).values({ roleId, accountId: project.accountId, key: roleId, name: label, scopeType: 'project' });
      await db.insert(iamRoleActions).values(['project.read', 'project.file.read', ...(canWrite ? ['project.file.write'] : [])].map((action) => ({ roleId, action })));
      await db.insert(roleAssignments).values({ accountId: project.accountId, roleId, principalType: 'user', principalId: userId, scopeType: 'project', scopeId: project.projectId });
      const actor = actorForUser(userId, project.accountId);
      const may = async (action: string) => (await authorize(actor, action, { type: 'project', id: project.projectId })).allowed;
      expect(await may('project.gitops.push')).toBe(false);
      expect(await personProjectFolderLevel(may)).toBe('read');
      const run = await box('writer', userId);
      for (const [origin, caller] of [['person', { actor, person: userId, agent: null, session: null }], ['agent', run.caller]] as const) {
        const access = await storeAccess(project, caller, 'api');
        for (const store of ['workspace', 'agent'] as const) {
          const layer = await access.resolve(store, 'writer');
          const name = `${label}-${origin}-${store}`;
          const save = saveStorePage(layer, name, userId, { type: 'note', description: 'Synthetic note', body: 'Synthetic note' });
          if (canWrite) {
            expect((await save).created).toBe(true);
            expect((await getStorePage(layer, name)).body).toBe('Synthetic note');
          } else {
            await expect(save).rejects.toMatchObject({ status: 403 });
            await expect(getStorePage(layer, name)).rejects.toMatchObject({ status: 404 });
          }
        }
      }
      expect(await may('project.gitops.push')).toBe(false);
      expect(await personProjectFolderLevel(may)).toBe('read');
    } finally {
      await db.execute(sql`delete from auth.users where id = ${userId}::uuid`);
    }
  }
});

test('plain Markdown is listed and indexed on the next turn', async () => {
  const run = await box('writer', A);
  expect(await rendered(run.sessionId, A, 'writer')).not.toContain('manual-checklist');
  volume.put('/Project/Memory/manual-checklist.md', '# Manual checklist\n\nKeep the gate clear.');
  const access = await storeAccess(project, run.caller, 'api');
  expect((await listStore(await access.resolve('workspace'))).entries).toContainEqual(expect.objectContaining({ name: 'manual-checklist', title: 'Manual checklist', type: 'note' }));
  expect(await rendered(run.sessionId, A, 'writer')).toContain('manual-checklist');
});

test('a listing started with the prompt is in the turn when storage is slower than the turn may wait', async () => {
  const run = await box('writer', A);
  volume.put('/Project/Memory/slow-storage.md', page('note', 'written before the prompt'));
  await rendered(run.sessionId, A, 'writer');
  const list = volume.list.bind(volume);
  const storage = Promise.withResolvers<void>();
  let listings = 0;
  volume.list = async (...args) => { listings++; await storage.promise; return list(...args); };
  try {
    const late = (await memoryStoreTurn(project, run.sessionId, A, 'writer', undefined, 80)).join('\n');
    expect(late).not.toContain('slow-storage');
    expect(late).toContain('kortix memory ls --store workspace');
    while (listings < 3) await Bun.sleep(1); // the late turn still asks for its three folders
    const started = prewarmMemoryTurn(project, 'writer', A);
    await started;
    storage.resolve(); // storage answers during the env sync the turn waits for anyway
    const text = (await memoryStoreTurn(project, run.sessionId, A, 'writer', started, 5_000)).join('\n');
    expect(text).toContain('slow-storage');
    expect(text).toContain('writer-only');
    expect(text).toContain('a-private');
    expect(listings).toBe(6); // the turn lists nothing itself
  } finally {
    storage.resolve();
    volume.list = list;
  }
});

test('access is resolved after admission: a listing started for a private session never reaches one that became shared', async () => {
  const run = await box('writer', A);
  const started = prewarmMemoryTurn(project, 'writer', A);
  await started;
  await db.update(projectSessions).set({ visibility: 'project' }).where(eq(projectSessions.sessionId, run.sessionId));
  const text = (await memoryStoreTurn(project, run.sessionId, A, 'writer', started, 5_000)).join('\n');
  expect(text).toContain('a-profile');
  expect(text).not.toContain('a-private');
  const other = (await memoryStoreTurn(project, run.sessionId, B, 'writer', started, 5_000)).join('\n');
  expect(other).not.toContain('a-profile');
  expect(other).toContain('wiki canary');
  // The prompt was answered for another person and agent than the listings were started for.
  const reader = await box('reader', B);
  const theirs = (await memoryStoreTurn(project, reader.sessionId, B, 'reader', started, 5_000)).join('\n');
  expect(theirs).not.toContain('a-profile');
  expect(theirs).toContain('reader-only');
  expect(theirs).not.toContain('a-private');
  expect(theirs).not.toContain('writer-only');
});

test('after a session switches its agent, its turn has the new agent’s pages, also while its token names the old one', async () => {
  const run = await box('writer', A);
  await db.update(projectSessions).set({ agentName: 'reader' }).where(eq(projectSessions.sessionId, run.sessionId));
  expect((await memoryTurnCaller(project, run.sessionId))?.agent).toBe('reader');
  const text = await rendered(run.sessionId, A, 'reader');
  expect(text).toContain('Your memory as reader');
  expect(text).toContain('reader-only');
  expect(text).not.toContain('writer-only');
});

test('shared turns hide reclassified personal pages after same-size unversioned edits, warm and cold', async () => {
  const run = await box('writer', A, { shared: true });
  const access = await storeAccess(project, run.caller, 'api');
  const personal = await access.resolve('me');
  const path = `${personal.root}/reclassified.md`;
  const visible = `${page('profile', 'privacy canary')}\n`;
  const hidden = page('feedback', 'privacy canary');
  expect(Buffer.byteLength(visible)).toBe(Buffer.byteLength(hidden));
  for (const warm of [true, false]) {
    volume.put(path, visible);
    expect(await rendered(run.sessionId, A, 'writer')).toContain('reclassified');
    const mtime = volume.files.get(path)!.mtime;
    volume.put(path, hidden);
    volume.files.get(path)!.mtime = mtime;
    const started = warm ? prewarmMemoryTurn(project, 'writer', A) : undefined;
    const text = (await memoryStoreTurn(project, run.sessionId, A, 'writer', started, 5_000)).join('\n');
    expect(text).not.toContain('reclassified');
    expect(text).not.toContain('privacy canary');
    expect((await listStore(personal)).entries.map(({ name }) => name)).not.toContain('reclassified');
  }
});

test('only a shared turn waits for the personal pages it reads again', async () => {
  const alone = await box('writer', A);
  const shared = await box('writer', A, { shared: true });
  await rendered(alone.sessionId, A, 'writer');
  const read = volume.read.bind(volume);
  const gate = Promise.withResolvers<void>();
  volume.read = async (drive, path, opts) => { if (path.endsWith('/a-profile.md')) await gate.promise; return read(drive, path, opts); };
  try {
    const started = prewarmMemoryTurn(project, 'writer', A);
    const own = (await memoryStoreTurn(project, alone.sessionId, A, 'writer', started, 1_000)).join('\n');
    expect(own).toContain('a-profile');
    expect(own).toContain('a-private');
    const waiting = (await memoryStoreTurn(project, shared.sessionId, A, 'writer', started, 1_000)).join('\n');
    expect(waiting).not.toContain('a-profile');
    expect(waiting).toContain('kortix memory ls --store me');
    gate.resolve();
    const confirmed = (await memoryStoreTurn(project, shared.sessionId, A, 'writer', started, 5_000)).join('\n');
    expect(confirmed).toContain('a-profile');
    expect(confirmed).not.toContain('a-private');
  } finally {
    gate.resolve();
    volume.read = read;
  }
});

test('unversioned headers are reused, except the personal pages a shared view would show', async () => {
  const run = await box('writer', A);
  await rendered(run.sessionId, A, 'writer');
  const read = volume.read.bind(volume);
  const paths: string[] = [];
  volume.read = async (drive, path, opts) => { paths.push(path); return read(drive, path, opts); };
  try {
    volume.put('/Project/Memory/wiki.md', page('decision', 'wiki Canary')); // the same size
    expect(await rendered(run.sessionId, A, 'writer')).toContain('wiki Canary');
    expect(paths.filter((path) => path.startsWith('/Project/'))).toEqual(['/Project/Memory/wiki.md']);
    expect(paths.some((path) => path.endsWith('/a-profile.md'))).toBe(true);
    expect(paths.some((path) => path.endsWith('/a-private.md'))).toBe(false);
  } finally {
    volume.read = read;
    volume.put('/Project/Memory/wiki.md', page('decision', 'wiki canary'));
  }
});

test('automation has no personal access and must have the memory-write grant to edit the wiki', async () => {
  const denied = await box('writer', null);
  const allowed = await box('writer', null, { mayWrite: true });
  for (const [run, canWrite] of [[denied, false], [allowed, true]] as const) {
    const access = await storeAccess(project, run.caller, 'api');
    await expect(access.resolve('me')).rejects.toMatchObject({ status: 404 });
    expect((await access.resolve('workspace')).canWrite).toBe(canWrite);
    expect(await rendered(run.sessionId, null, 'writer')).not.toContain('a-private');
  }
});


test('a backend launch with a borrowed identity does not get that person’s memory', async () => {
  const run = await box('writer', A, { backend: true, mayWrite: true });
  const access = await storeAccess(project, run.caller, 'api');
  await expect(access.resolve('me')).rejects.toMatchObject({ status: 404 });
  expect(await rendered(run.sessionId, A, 'writer')).not.toContain('a-private');
});


test('linked Slack one-to-one turns retain private notes; channel turns do not', async () => {
  const previous = config.SLACK_REQUIRE_USER_IDENTITY;
  config.SLACK_REQUIRE_USER_IDENTITY = true;
  try {
    const dm = await box('writer', A, { slackChannel: 'D123' });
    const channel = await box('writer', A, { slackChannel: 'C123' });
    expect(await rendered(dm.sessionId, A, 'writer')).toContain('legacy-mykortix');
    expect(await rendered(channel.sessionId, A, 'writer')).not.toContain('legacy-mykortix');
  } finally {
    config.SLACK_REQUIRE_USER_IDENTITY = previous;
  }
});

test('with one tree the wiki and agent pages are in /Memory, and the old /Project copy is never read or written', async () => {
  const underProject = () => new Map([...volume.files].filter(([path]) => path.startsWith('/Project/')));
  const before = underProject();
  const flags = { ...metadata.experimental, path_access: true, config_one_tree: true };
  const run = await box('writer', A);
  // The switch needs no import: a workspace with no `project_folder` record is ready too.
  for (const [name, oneTree] of [
    ['switched', { ...project, metadata: { ...metadata, experimental: flags } }],
    ['new', { ...project, metadata: { experimental: flags } }],
  ] as const) {
    const access = await storeAccess(oneTree, run.caller, 'api');
    const [wiki, agent] = [await access.resolve('workspace'), await access.resolve('agent')];
    expect([wiki.root, agent.root, wiki.canWrite, agent.canWrite]).toEqual(['/Memory', '/Memory/agents/writer', true, true]);
    const input = { type: 'note' as const, description: `${name} canary`, body: `Saved in a ${name} workspace.` };
    expect((await saveStorePage(wiki, `${name}-wiki`, A, input)).page.path).toBe(`/Memory/${name}-wiki.md`);
    expect((await saveStorePage(agent, `${name}-lesson`, A, input)).page.path).toBe(`/Memory/agents/writer/${name}-lesson.md`);
    const names = (await listStore(wiki)).entries.map((entry) => entry.name);
    expect(names).toContain(`${name}-wiki`);
    expect(names).not.toContain('wiki');
    expect(names).not.toContain(`${name}-lesson`);
    expect(await access.agentNames()).toEqual(['writer']);
    const started = prewarmMemoryTurn(oneTree, 'writer', A);
    const turn = (await memoryStoreTurn(oneTree, run.sessionId, A, 'writer', started, 5_000)).join('\n');
    expect(turn).toContain(`${name}-wiki — ${name} canary`);
    expect(turn).toContain(`${name}-lesson — ${name} canary`);
    expect(turn).not.toContain('wiki canary');
    expect(turn).not.toContain('writer-only');
  }
  expect(underProject()).toEqual(before);
});
