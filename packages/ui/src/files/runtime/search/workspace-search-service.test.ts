import { expect, test, mock } from 'bun:test';

mock.module('../../../internal/files/runtime-files', () => ({
  findFilesOf: async () => [],
  listFilesOf: async (_owner: unknown, path: string) => path === '/workspace'
    ? [{ path: '/workspace/src', type: 'directory' }]
    : [{ path: '/workspace/src/app.ts', type: 'file' }, { path: '/workspace/src/app.test.ts', type: 'file' }],
}));
const realReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({ ...realReact, getRuntimeCacheKey: () => 'characterization' }));

const { searchWorkspaceFilePaths } = await import('./workspace-search-service');
test('web service ranks shared path corpus', async () => {
  expect(await searchWorkspaceFilePaths('src/app.ts')).toEqual([
    '/workspace/src/app.ts', '/workspace/src/app.test.ts',
  ]);
});
