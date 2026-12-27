/**
 * Integration test (real Postgres, a local git repository, Platinum faked at
 * `fetch`): the version in which the switch converted an old manifest is in
 * the config history, and a person can undo it over HTTP.
 */
import { expect, test } from 'bun:test';

const { app } = await import('../index');
const { installOneTreeSuite } = await import('./helpers/one-tree-switch');
const { gitWorkspace, OTHER } = await import('./helpers/config-switch');
const { dryThenReal } = await import('./helpers/config-switch-batch');
const { configFiles } = await import('./helpers/repo-sync');
const { V2, whatSessionsGet } = await import('./helpers/legacy-config');

installOneTreeSuite('integration-config-switch-legacy-undo');

const CONVERTED = 'Convert the config to the current format';

async function switched(flags: Record<string, boolean>) {
  const ws = await gitWorkspace({ ...V2, ...OTHER }, { flags });
  const before = await whatSessionsGet(ws.projectId);
  expect((await dryThenReal(ws)).state).toBe('switched');
  const call = async (method: string, path: string) => {
    const res = await app.request(`/v1/projects/${ws.projectId}/config/${path}`, { method, headers: { authorization: `Bearer ${ws.owner.token}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const { body } = await call('GET', 'versions');
  const versions = body.versions as Array<{ id: string; message: string | null }>;
  return { ws, before, call, conversion: versions.find((version) => version.message === CONVERTED)!, split: versions.find((version) => version.message?.startsWith('Move each agent')) };
}

test('path_access off: undone, the workspace is on the old manifest and a session gets the same', async () => {
  const { ws, before, call, conversion } = await switched({ path_access: false });
  expect((await call('POST', `versions/${conversion.id}/revert`)).status).toBe(200);
  expect((await configFiles(ws.projectId))['kortix.yaml']).toBe(V2['kortix.yaml']!);
  expect(await whatSessionsGet(ws.projectId)).toEqual(before);
});

test('path_access on: the agents moved since, so undo names the conflict and changes nothing', async () => {
  const { ws, before, call, conversion } = await switched({});
  const undone = await call('POST', `versions/${conversion.id}/revert`);
  expect(undone).toMatchObject({ status: 409, body: { code: 'config_conflict' } });
  expect(await whatSessionsGet(ws.projectId)).toEqual(before);
});
