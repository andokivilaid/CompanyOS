/**
 * The change-request gates and an agent named after a JavaScript object key
 * (Drive-style Access Plan A7.8). Real HTTP route, real PostgreSQL and a
 * real local git upstream.
 *
 * `main` declares agent `constructor` in an imported file. Before the fix
 * the import merge read `constructor` as an inherited key, so no manifest
 * of the branch loaded and every merge answered 422 `MANIFEST_INVALID`
 * ("declared in both function Object() …"). The validator now refuses a
 * reserved agent name with a `newOnly` error: a merge whose base already
 * declares it lands, and a merge or an agent's create that adds one is
 * refused. Every fixture is synthetic.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { projects } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { createAutomergeWorld, MANIFEST, type AutomergeWorld } from './helpers/automerge-world';

let world: AutomergeWorld;
const crs = () => `/v1/projects/${world.project.project_id}/change-requests`;
const agentFile = (name: string) => `agents:\n  ${name}:\n    tools: "*"\n    kortix_permissions: [project.read]\n`;
const ROOT = MANIFEST.replace('agents:\n', 'imports:\n  - agents/\nagents:\n');

async function open(token: string, branch: string) {
  const res = await world.post(crs(), token, { title: `Change on ${branch}`, head_ref: branch });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function merge(token: string, number: number) {
  const res = await world.post(`${crs()}/${number}/merge`, token, {});
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const issuePaths = (body: Record<string, unknown>) => ((body.issues ?? []) as Array<{ path: string }>).map((i) => i.path).filter((p) => p.startsWith('agents.'));

beforeAll(async () => {
  world = await createAutomergeWorld('cr-reserved-agent');
  world.providerPush('main', { 'kortix.yaml': ROOT, 'agents/constructor.yaml': agentFile('constructor') });
  await db
    .update(projects)
    .set({ metadata: sql`coalesce(${projects.metadata}, '{}'::jsonb) || ${JSON.stringify({ experimental: { change_request_lifecycle: true } })}::jsonb` })
    .where(eq(projects.projectId, world.project.project_id));
});

afterAll(async () => {
  await world.remove();
});

test('a person merges a change of another file while main declares agent constructor: 200, merged', async () => {
  const manager = await world.personToken(world.MANAGER);
  const branch = `notes-${crypto.randomUUID().slice(0, 8)}`;
  await world.pushBranch(branch, { 'notes.md': 'Synthetic notes.\n' });
  const opened = await open(manager, branch);
  expect(opened.status, JSON.stringify(opened.body)).toBe(201);
  const merged = await merge(manager, opened.body.number as number);
  expect(merged.status, JSON.stringify(merged.body)).toBe(200);
  expect(world.fileOnMain('notes.md')).toBe('Synthetic notes.\n');
  expect(world.fileOnMain('agents/constructor.yaml')).toBe(agentFile('constructor'));
});

test('a person merges a change that adds agent prototype: 422 MANIFEST_INVALID naming agents.prototype, main unchanged', async () => {
  const manager = await world.personToken(world.MANAGER);
  const branch = `proto-${crypto.randomUUID().slice(0, 8)}`;
  await world.pushBranch(branch, { 'agents/prototype.yaml': agentFile('prototype') });
  const opened = await open(manager, branch);
  expect(opened.status, JSON.stringify(opened.body)).toBe(201);
  const before = world.tip('main');
  const refused = await merge(manager, opened.body.number as number);
  expect([refused.status, refused.body.code, issuePaths(refused.body)]).toEqual([422, 'MANIFEST_INVALID', ['agents.constructor', 'agents.prototype']]);
  expect([world.tip('main'), world.fileOnMain('agents/prototype.yaml')]).toEqual([before, null]);
});

test("an agent's create checks (change_request_lifecycle): a change of another file opens (201), one that adds agent prototype is refused (422)", async () => {
  const session = await world.session('builder', world.MANAGER);
  await world.pushBranch(session.branch, { 'notes-agent.md': 'Synthetic.\n' });
  const opened = await open(session.secret, session.branch);
  expect(opened.status, JSON.stringify(opened.body)).toBe(201);

  const second = await world.session('builder', world.MANAGER);
  await world.pushBranch(second.branch, { 'agents/prototype.yaml': agentFile('prototype') });
  const refused = await open(second.secret, second.branch);
  expect([refused.status, refused.body.code, issuePaths(refused.body)]).toEqual([422, 'MANIFEST_INVALID', ['agents.constructor', 'agents.prototype']]);
});
