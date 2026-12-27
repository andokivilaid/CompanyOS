/**
 * The `@` menu of a composer that writes to an embedded session (a sub-agent
 * in the side panel) lists that session's files. It read the active
 * runtime, the parent's computer, so a mention offered a parent path the
 * child does not have.
 */
import { configureKortix, platformConfig } from '@kortix/sdk';
import { afterAll, afterEach, expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { ProjectScope } from '../../../internal/project-scope';
import { useFileSearch } from './use-file-search';

const previousConfig = platformConfig();
const requests: string[] = [];
let childVolume = false;
let childAvailable = true;
// The parent's computer is the active runtime: no session bound, the default sandbox.
configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'tok', billingEnabled: false, sandboxId: 'parent-box', fetch: async (input) => {
  const url = String(input);
  requests.push(url);
  if (url.includes('/find/file') && url.includes('type=directory')) return Response.json([]);
  if (url.includes('/p/parent-box/8000/find/file')) return Response.json(['/workspace/parent-only.md']);
  if (url.includes('/p/parent-box/8000/file?')) return Response.json([{ name: 'parent-only.md', path: 'parent-only.md', absolute: '/workspace/parent-only.md', type: 'file' }]);
  if (url.endsWith('/sessions/ses_child/workspace-volume')) return childVolume ? Response.json({ name: 'kws-ses_child', region: null, mount: '/workspace', box: 'stopped', writable: true }) : Response.json({ error: 'no volume', code: 'no_workspace_volume' }, { status: 404 });
  if (url.includes('/sessions/ses_child/workspace-volume/files?')) return Response.json({ entries: [{ name: 'child-volume-only.md', path: '/workspace/child-volume-only.md', type: 'file' }] });
  if (url.endsWith('/sessions/ses_child')) return Response.json({ session_id: 'ses_child', sandbox_url: childAvailable ? 'http://stale.test/v1/p/child-box/8000' : null });
  if (url.includes('/p/child-box/8000/find/file')) return Response.json(['/workspace/child-only.md']);
  if (url.includes('/p/child-box/8000/file?')) return Response.json([{ name: 'child-only.md', path: 'child-only.md', absolute: '/workspace/child-only.md', type: 'file' }]);
  throw new Error(`Unexpected request: ${url}`);
} });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | null = null;
afterEach(() => {
  act(() => root?.unmount());
  requests.length = 0;
  childVolume = false;
  childAvailable = true;
});
afterAll(() => configureKortix(previousConfig));

/** The files the `@` menu lists for `only`, once its search settles (at most ~2 s). */
async function listed(wrap: (node: ReactNode) => ReactNode): Promise<string[]> {
  let files: string[] = [];
  function Probe() {
    files = useFileSearch('only', true).files;
    return null;
  }
  await act(async () => {
    root = create(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{wrap(<Probe />)}</QueryClientProvider>);
  });
  for (let i = 0; i < 200 && files.length === 0; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  return files;
}

test('an embedded child’s composer lists the child’s files, never the parent’s', async () => {
  const files = await listed((node) => <ProjectScope projectId="proj_test" sessionId="ses_child" embedded>{node}</ProjectScope>);
  expect(files).toEqual(['/workspace/child-only.md']);
  expect(requests.some((url) => url.includes('/p/parent-box/'))).toBe(false);
});

test('an embedded child on its Workspace Volume lists the volume, never a computer', async () => {
  childVolume = true;
  const files = await listed((node) => <ProjectScope projectId="proj_test" sessionId="ses_child" embedded>{node}</ProjectScope>);
  expect(files).toEqual(['/workspace/child-volume-only.md']);
  expect(requests.filter((url) => /\/p\/(parent|child)-box\//.test(url))).toEqual([]);
});

test('an embedded child with no computer and no volume lists none of its files, never the parent’s', async () => {
  childAvailable = false;
  const files = await listed((node) => <ProjectScope projectId="proj_test" sessionId="ses_child" embedded>{node}</ProjectScope>);
  expect(files).toEqual([]);
  expect(requests.filter((url) => /\/p\/(parent|child)-box\//.test(url))).toEqual([]);
});

test('the main composer still lists the active computer’s files', async () => {
  const files = await listed((node) => <ProjectScope projectId="proj_test" sessionId="ses_parent">{node}</ProjectScope>);
  expect(files).toEqual(['/workspace/parent-only.md']);
});
