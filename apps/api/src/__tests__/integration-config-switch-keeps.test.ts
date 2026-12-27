/**
 * Integration test (real Postgres, the real app over HTTP, a local git
 * repository, Platinum faked at `fetch`): what a workspace has at the moment
 * `config_volume` goes on, and has after it (projects/config-switch): its
 * triggers, connectors, agents and what each is granted, an App whose source
 * is a folder of the repository, its memory, who reads and changes a file,
 * and a session that runs with its clone. Asked before and after, and again
 * once the flag is off.
 */
import { describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { connectors, projectSessions, sessionSandboxes } from '@kortix/db';

const { installOneTreeSuite, AGENTS, CONFIG, levelOf, person, session } = await import('./helpers/one-tree-switch');
const { gitWorkspace, metadataOf, OTHER, writeConfigVolume } = await import('./helpers/config-switch');
const { batch } = await import('./helpers/config-switch-batch');
const { folderFiles } = await import('./helpers/repo-sync');
const { findProjectDrive } = await import('../drives/service');
const { loadProjectAgents } = await import('../projects/agents');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { syncProjectConnectors } = await import('../connectors/sync');
const { withProjectGitAuth } = await import('../projects/lib/git');
const { db } = await import('../shared/db');
const { app } = await import('../index');

type Ws = Awaited<ReturnType<typeof gitWorkspace>>;
installOneTreeSuite('integration-config-switch-keeps');

const FILES: Record<string, string> = {
  ...CONFIG,
  ...OTHER,
  'agents/writer.yaml': CONFIG['agents/writer.yaml']!.replace('connectors: []', 'connectors: [synthetic-crm]').replace('secrets: []', 'secrets: [SYNTHETIC_KEY]'),
  'kortix.yaml': `${CONFIG['kortix.yaml']}connectors:
  - slug: synthetic-crm
    provider: mcp
    url: http://127.0.0.1:9/mcp
triggers:
  - slug: synthetic-nightly
    type: cron
    agent: writer
    cron: "0 0 1 1 *"
    prompt: Check the synthetic ledger.
    enabled: false
apps:
  site:
    type: static
    path: apps/site
`,
};

const get = async (who: { token: string }, path: string) => {
  const res = await app.request(path, { headers: { Authorization: `Bearer ${who.token}` } });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
};

/** A saved agent names each right by its current name (`workspace.…`), an older file by the older one: one right. */
const rights = (set: unknown) => (Array.isArray(set) ? set.map((r) => String(r).replace(/^project\./, 'workspace.')).sort() : set);

/** What the workspace's own surfaces answer about it. */
async function facts(ws: Ws) {
  const project = (await loadProjectRow(ws.projectId))!;
  await syncProjectConnectors(ws.projectId, ws.accountId);
  const agents = await loadProjectAgents(await withProjectGitAuth(project), { forceRefresh: true });
  const triggers = await get(ws.owner, `/v1/projects/${ws.projectId}/triggers`);
  expect(triggers.status).toBe(200);
  return {
    triggers: triggers.body.triggers.map((t: Record<string, unknown>) => ({ slug: t.slug, type: t.type, agent: t.agent, cron: t.cron, enabled: t.enabled, prompt: t.prompt })),
    connectors: (await db.select().from(connectors).where(eq(connectors.projectId, ws.projectId))).map((c) => ({ id: c.connectorId, slug: c.slug, type: c.providerType, config: c.config, enabled: c.enabled })).sort((a, b) => (a.slug < b.slug ? -1 : 1)),
    agents: agents.specs.map((a) => ({ name: a.name, connectors: a.connectors, env: a.env, permissions: rights(a.permissions) })).sort((a, b) => (a.name < b.name ? -1 : 1)),
  };
}

test('triggers, connectors and what each agent is granted stay, and stay once it is off again', async () => {
  const ws = await gitWorkspace(FILES);
  const before = await facts(ws);
  expect(before.triggers).toHaveLength(1);
  expect(before.connectors.map((c) => c.slug)).toContain('synthetic-crm');
  expect(before.agents.map((a) => a.name)).toEqual(Object.keys(AGENTS).sort());
  await writeConfigVolume(ws.projectId, true);
  expect(await facts(ws)).toEqual(before);
  await writeConfigVolume(ws.projectId, false);
  expect(await facts(ws)).toEqual(before);
});

test('the memory and an App from the repository: every byte is in /Project, and the project says so to the deploy', async () => {
  const ws = await gitWorkspace(FILES);
  await writeConfigVolume(ws.projectId, true);
  const folder = await folderFiles(ws.projectId);
  expect(folder['Apps/site/index.html']).toBe(OTHER['apps/site/index.html']!);
  expect(folder['Memory/notes.md']).toBe(OTHER['memory/notes.md']!);
  // `kortix apps deploy` reads /Project only when both hold (apps/cli/src/commands/apps-source.ts).
  const project = (await get(ws.owner, `/v1/projects/${ws.projectId}`)).body;
  expect((project.project ?? project).metadata.project_folder.made_at).toBeString();
  expect((await metadataOf(ws.projectId)).experimental).toMatchObject({ config_volume: true });
});

describe('access', () => {
  test('who reads and changes a file of the repository reads and changes it in /Project; who did not, does not', async () => {
    const ws = await gitWorkspace(FILES);
    const people = {
      owner: ws.owner,
      admin: await person(ws, 'admin'),
      manager: await person(ws, 'manager'),
      reads: await person(ws, ['project.read', 'project.file.read']),
      writes: await person(ws, ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.push']),
      // A change of a repository file takes both rights; so does a change in /Project.
      cannotPush: await person(ws, ['project.read', 'project.file.read', 'project.file.write']),
      noFiles: await person(ws, ['project.read']),
      outside: await person(ws, 'member'),
    };
    const reads = async (who: { token: string }) => (await get(who, `/v1/projects/${ws.projectId}/files/content?path=docs/guide.md`)).status === 200;
    const before = Object.fromEntries(await Promise.all(Object.entries(people).map(async ([name, who]) => [name, await reads(who)] as const)));
    expect(before).toEqual({ owner: true, admin: true, manager: true, reads: true, writes: true, cannotPush: true, noFiles: false, outside: false });
    await writeConfigVolume(ws.projectId, true);
    const drive = { driveId: (await findProjectDrive(ws.projectId))!.driveId };
    const levels: Record<string, string> = {};
    for (const [name, who] of Object.entries(people)) levels[name] = await levelOf(drive, who, '/Project/docs/guide.md');
    expect(levels).toEqual({ owner: 'manage', admin: 'manage', manager: 'manage', reads: 'read', writes: 'write', cannotPush: 'read', noFiles: 'none', outside: 'none' });
    const agents: Record<string, string> = {};
    for (const name of Object.keys(AGENTS)) agents[name] = await levelOf(drive, await session(ws, name, ws.owner.id), '/Project/docs/guide.md');
    // `writer` may write files and holds no `project.gitops.push`: it did not change the default branch by itself before.
    expect(agents).toEqual({ writer: 'read', reader: 'read', blind: 'none' });
  });
});

test('a session that runs with its clone is counted, and nothing of it is touched', async () => {
  const ws = await gitWorkspace(FILES);
  await session(ws, 'writer', ws.owner.id);
  const rows = async () => ({
    sessions: (await db.select().from(projectSessions).where(eq(projectSessions.projectId, ws.projectId))).map((s) => [s.sessionId, s.branchName, s.status]),
    boxes: (await db.select().from(sessionSandboxes).where(eq(sessionSandboxes.projectId, ws.projectId))).map((b) => [b.sandboxId, b.externalId, b.status]),
  });
  const before = await rows();
  expect((await batch([ws.projectId], { dryRun: true })).records[0]).toMatchObject({ state: 'would_switch', running_sessions: 1 });
  expect((await batch([ws.projectId])).records[0]).toMatchObject({ state: 'switched', running_sessions: 1 });
  expect(await rows()).toEqual(before);
});
