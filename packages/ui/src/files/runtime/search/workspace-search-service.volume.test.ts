/**
 * Workspace search lists a stopped session's files from its own Workspace
 * Volume. Its index was cached under the runtime URL, which two sessions can
 * share (no runtime bound: the empty one on cloud, the default sandbox on
 * self-hosted), so a search in session B answered with session A's paths and
 * never listed B. Its find still asked that runtime, another session's
 * computer, and mixed its paths into B's answer.
 */
import { afterEach, expect, mock, test } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';

const listed: string[] = [];
const runtimeFinds: string[] = [];
let held: { session: string; reached: () => void; release: Promise<void> } | null = null;

const realSdk = await import('@kortix/sdk');
realSdk.configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'tok', billingEnabled: false, sandboxId: 'kortix-sandbox' });
mock.module('@kortix/sdk', () => ({
  ...realSdk,
  getWorkspaceVolume: async (_project: string, session: string) => {
    if (session === 'legacy') throw new realSdk.ApiError('none', { status: 404, code: 'no_workspace_volume' });
    return { name: `kws-${session}`, region: null, mount: '/workspace', box: 'stopped', writable: true };
  },
  listWorkspaceVolumeFiles: async (_project: string, session: string, path: string) => {
    listed.push(`${session} ${path}`);
    if (held?.session === session) {
      held.reached();
      await held.release;
    }
    return path === '/workspace' ? [{ name: `report-${session}.txt`, path: `/workspace/report-${session}.txt`, type: 'file', size: 1, mtime: 1 }] : [];
  },
  // The runtime the page resolves (the self-hosted default sandbox) answers with its own file.
  findFiles: async (query: string, options: { type?: string } | undefined, base: string) => {
    runtimeFinds.push(`${query} @ ${base}`);
    return options?.type === 'directory' ? [] : [`/workspace/${query}-runtime.txt`];
  },
  listFiles: async () => [],
}));

const { setSessionDriveFilesScope } = await import('../../../internal/files/session-drive-files');
const { searchWorkspaceFilePaths } = await import('./workspace-search-service');

const queryClient = new QueryClient();
const open = (sessionId: string) => setSessionDriveFilesScope({ projectId: 'p1', sessionId, queryClient });
let undo: (() => void) | null = null;
afterEach(() => {
  undo?.();
  undo = null;
  held = null;
  listed.length = 0;
  runtimeFinds.length = 0;
});

test('two stopped sessions on one runtime each search their own volume', async () => {
  undo = open('A');
  expect(await searchWorkspaceFilePaths('report')).toEqual(['/workspace/report-A.txt']);
  undo();
  undo = open('B');
  expect(await searchWorkspaceFilePaths('report')).toEqual(['/workspace/report-B.txt']);
  expect(listed).toEqual(['A /workspace', 'B /workspace']);
  expect(runtimeFinds).toEqual([]);
});

test('a session without a volume still finds through its own computer', async () => {
  undo = open('legacy');
  expect(await searchWorkspaceFilePaths('report')).toEqual(['/workspace/report-runtime.txt']);
  expect(runtimeFinds).toEqual(Array(3).fill('report @ http://api.test/v1/p/kortix-sandbox/8000'));
  expect(listed).toEqual([]);
});

test('a switch while the index builds never caches the other session’s paths', async () => {
  let reached = () => {};
  let release = () => {};
  held = { session: 'C', reached: () => reached(), release: new Promise<void>((resolve) => (release = resolve)) };
  const atList = new Promise<void>((resolve) => (reached = resolve));
  undo = open('C');
  const inC = searchWorkspaceFilePaths('report');
  await atList;
  undo();
  undo = open('D');
  expect(await searchWorkspaceFilePaths('report')).toEqual(['/workspace/report-D.txt']);
  release();
  expect(await inC).toEqual(['/workspace/report-C.txt']);
  undo();
  undo = open('C');
  expect(await searchWorkspaceFilePaths('report')).toEqual(['/workspace/report-C.txt']);
});
