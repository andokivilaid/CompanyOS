import { afterAll, expect, spyOn, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { create } from 'react-test-renderer';

/**
 * One volume-state lookup serves the file panel (a mounted hook) and the file
 * client's reads. A panel that unmounts while the lookup is in flight (a
 * source swap remounts it) must not cancel the lookup a read waits on: the read
 * would lose its volume and fall back to the stopped computer (503).
 */
let releaseLookup = () => {};
const lookup = new Promise<void>((resolve) => {
  releaseLookup = resolve;
});
const requests: string[] = [];
/** What the volume lookup answers: a box state, or a failure status. */
let lookupAnswer: 'stopped' | 'running' | 503 = 'stopped';
const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  requests.push(url.pathname);
  const base = '/v1/workspaces/p1/sessions/s1/workspace-volume';
  if (url.pathname === base) {
    await lookup;
    request.signal.throwIfAborted();
    if (lookupAnswer === 503) return Response.json({ error: 'unavailable' }, { status: 503 });
    return Response.json({ name: 'kws-s1', region: null, mount: '/workspace', box: lookupAnswer, writable: lookupAnswer === 'stopped' });
  }
  if (url.pathname === `${base}/files/content`) return new Response('from the volume', { headers: { etag: '"v1"' } });
  return new Response('{}', { status: 503 });
}, { preconnect: globalThis.fetch.preconnect }));
configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'test' });
afterAll(() => fetchSpy.mockRestore());

const { setSessionDriveFilesScope } = await import('./session-drive-files');
const { useWorkspaceVolumeSource } = await import('./session-workspace-volume');
const { readFile } = await import('./runtime-files');
const { SessionIdsProvider } = await import('../../providers/session-ids');

function Panel() {
  useWorkspaceVolumeSource(true);
  return null;
}

test('a read waiting on the volume lookup still reads the volume after the panel that started it unmounts', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const undo = setSessionDriveFilesScope({ projectId: 'p1', sessionId: 's1', queryClient });
  let view: ReturnType<typeof create> | null = null;
  await act(async () => {
    view = create(
      <QueryClientProvider client={queryClient}>
        <SessionIdsProvider projectId="p1" sessionId="s1">
          <Panel />
        </SessionIdsProvider>
      </QueryClientProvider>,
    );
  });
  try {
    const read = readFile('/workspace/a.txt');
    await act(async () => view?.unmount());
    releaseLookup();
    expect(await read).toMatchObject({ type: 'text', content: 'from the volume', revision: '"v1"' });
    expect(requests.filter((path) => path.includes('/p/'))).toEqual([]);
  } finally {
    undo();
    queryClient.clear();
  }
});

/**
 * The lookup cache can say the computer runs when it stopped since. Trusted, a
 * stopped session's HTML page opened the computer's preview server (it would
 * wake the computer), also after the fresh lookup failed.
 */
test.each([
  ['the fresh lookup fails', 503, 'unavailable'],
  ['the computer stopped since', 'stopped', 'volume'],
  ['the computer still runs', 'running', 'running-volume'],
] as const)('a cached running computer is not trusted before a fresh lookup: %s', async (_, answer, settled) => {
  lookupAnswer = answer;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(['workspace-volume', 'p1', 's1'], { name: 'kws-s1', region: null, mount: '/workspace', box: 'running', writable: false });
  const seen: string[] = [];
  function Preview() {
    seen.push(useWorkspaceVolumeSource(false, '/workspace/site/index.html'));
    return null;
  }
  let view: ReturnType<typeof create> | null = null;
  await act(async () => {
    view = create(
      <QueryClientProvider client={queryClient}>
        <SessionIdsProvider projectId="p1" sessionId="s1">
          <Preview />
        </SessionIdsProvider>
      </QueryClientProvider>,
    );
  });
  try {
    for (let i = 0; i < 100 && seen.at(-1) !== settled; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(seen.at(-1)).toBe(settled);
    if (answer !== 'running') expect(seen).not.toContain('running-volume');
  } finally {
    await act(async () => view?.unmount());
    queryClient.clear();
    lookupAnswer = 'stopped';
  }
});
