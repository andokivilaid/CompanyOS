import { expect, mock, test } from 'bun:test';
import { runWithContext } from '../../lib/request-context';
import { requestTimingLogField } from '../../lib/request-log-level';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const artifactId = '22222222-2222-4222-8222-222222222222';
const row = {
  artifactId, projectId: workspaceId, createdByUserId: 'owner', visibility: 'private',
  sharedWithUserIds: [], editUserIds: [], pinnedByUserIds: [], type: 'markdown',
  path: '/test.md', entry: 'test.md', createdAt: new Date(0), updatedAt: new Date(0),
};
let releaseLoad = () => {};
let releaseFiles = () => {};
let releasePeople = () => {};
let enteredFiles = () => {};
let enteredPeople = () => {};
const access = await import('../lib/artifact-access');
mock.module('../lib/artifact-access', () => ({ ...access, loadArtifactForCaller: async () => {
  await new Promise<void>((resolve) => { releaseLoad = resolve; });
  return { ok: true, row, viewer: { userId: 'owner' }, loaded: { userId: 'owner', row: { accountId: 'account', projectId: workspaceId } } };
} }));
const service = await import('../../artifacts/service');
mock.module('../../artifacts/service', () => ({ ...service,
  artifactFiles: async () => {
    enteredFiles();
    await new Promise<void>((resolve) => { releaseFiles = resolve; });
    return { via: null, version: null, files: [] };
  },
  lapsedEditUserIds: async () => [], canManage: () => false,
}));
const accessHelpers = await import('../lib/access');
mock.module('../lib/access', () => ({ ...accessHelpers,
  projectCapabilityAllowed: async () => {
    enteredPeople();
    await new Promise<void>((resolve) => { releasePeople = resolve; });
    return true;
  },
  resolveUserIdentities: async () => new Map(),
}));
const identities = await import('../lib/user-identity');
mock.module('../lib/user-identity', () => ({ ...identities, resolveUserIdentities: async () => new Map() }));
const analytics = await import('../../artifacts/analytics');
mock.module('../../artifacts/analytics', () => ({ ...analytics, captureArtifactViewed: () => {} }));
const { projectsApp } = await import('../lib/app');
const { registerArtifactRoutes } = await import('./artifacts');
registerArtifactRoutes();

test('artifact GET records load and concurrent detail/participants before they finish', async () => {
  await runWithContext('GET', '/synthetic-artifact', async () => {
    const filesStarted = new Promise<void>((resolve) => { enteredFiles = resolve; });
    const peopleStarted = new Promise<void>((resolve) => { enteredPeople = resolve; });
    const response = projectsApp.request(`/${workspaceId}/artifacts/${artifactId}`);
    await Bun.sleep(0);
    expect(requestTimingLogField(25_000, 503)).toContain('artifact_load;dur=');
    releaseLoad();
    await Promise.all([filesStarted, peopleStarted]);
    const pending = requestTimingLogField(25_000, 503);
    expect(pending).toContain('artifact_detail;dur=');
    expect(pending).toContain('artifact_participants;dur=');
    releaseFiles();
    releasePeople();
    expect((await response).status).toBe(200);
    for (const stage of ['artifact_load', 'artifact_detail', 'artifact_participants']) {
      expect(requestTimingLogField(25_000, 503)).toContain(`${stage};dur=`);
    }
  });
});
