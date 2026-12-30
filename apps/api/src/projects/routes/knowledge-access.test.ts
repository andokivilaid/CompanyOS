/**
 * The two refusals the knowledge routes add to the shared gates: an agent
 * session never commits to the default branch, and a workspace served from
 * its config volume takes no git commit. Neither reaches the repository.
 */
import { beforeEach, expect, mock, test } from 'bun:test';

let sessionId: string | null = null;
let served = false;
let gates: string[] = [];
let stores: string[] = [];

const row = { projectId: 'p1', accountId: 'a1', defaultBranch: 'main', metadata: {}, manifestPath: null };
const realAccess = await import('../lib/access');
const realVolume = await import('../lib/config-volume-files');
const realWriteGate = await import('../lib/config-write-gate');
const realReadGate = await import('../lib/http-project-access');
const realGit = await import('../lib/git');
const realStore = await import('../knowledge/store');
const realCaller = await import('../../middleware/caller-session');

mock.module('../lib/access', () => ({ ...realAccess, loadProjectForUser: async () => ({ row, userId: 'u1' }) }));
mock.module('../lib/config-volume-files', () => ({ ...realVolume, servedConfigVolume: async () => (served ? { head: 'v' } : null) }));
mock.module('../lib/config-write-gate', () => ({
  ...realWriteGate,
  assertConfigWriteGate: async (_c: unknown, _l: unknown, gate: string) => void gates.push(`write:${gate}`),
}));
mock.module('../lib/http-project-access', () => ({
  ...realReadGate,
  assertConfigRead: async () => {
    gates.push('read');
    return { fileRead: true };
  },
}));
mock.module('../lib/git', () => ({ ...realGit, withProjectGitAuth: async (r: unknown) => r }));
mock.module('../../middleware/caller-session', () => ({ ...realCaller, callerKortixSessionId: () => sessionId }));
mock.module('../knowledge/store', () => ({
  ...realStore,
  readKnowledge: async () => {
    stores.push('read');
    return { files: [] };
  },
  deleteKnowledgeFile: async () => {
    stores.push('delete');
    return { commit_sha: 'c', branch: 'main', path: 'a.md' };
  },
}));

const { projectsApp } = await import('../lib/app');
const { registerKnowledgeRoutes } = await import('./knowledge');
registerKnowledgeRoutes();

const id = '00000000-0000-4000-8000-000000000001';
const list = () => projectsApp.request(`/${id}/knowledge`);
const remove = () => projectsApp.request(`/${id}/knowledge?path=a.md`, { method: 'DELETE' });

beforeEach(() => {
  sessionId = null;
  served = false;
  gates = [];
  stores = [];
});

test('a person deletes a document through the file editor gate', async () => {
  expect((await remove()).status).toBe(200);
  expect(gates).toEqual(['write:file']);
  expect(stores).toEqual(['delete']);
});

test('an agent session reads, and its write is refused before the repository', async () => {
  sessionId = 's1';
  expect((await list()).status).toBe(200);
  const res = await remove();
  expect(res.status).toBe(403);
  expect((await res.json()).code).toBe('knowledge_session_write_refused');
  expect(stores).toEqual(['read']);
});

test('a workspace served from its config volume gets 409 on read and write', async () => {
  served = true;
  for (const res of [await list(), await remove()]) {
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('served_from_config_volume');
  }
  expect(stores).toEqual([]);
});
