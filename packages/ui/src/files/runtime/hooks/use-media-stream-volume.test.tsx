/**
 * A video of a session whose computer is parked: the box answers 503 until
 * woken, so a stream from it stayed pending (a spinner, no frame). When the
 * session's /workspace is its Workspace Volume, the stream is not used and the
 * Blob read plays the bytes from the volume; otherwise the stream waits for the
 * box as before.
 */
import { afterEach, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { MediaStreamResult } from '../../viewer/file-source';

let source: 'volume' | 'running-volume' | 'pending' | 'other' = 'volume';
mock.module('./use-server-health', () => ({ useServerHealth: () => ({ parked: true }), useCurrentProject: () => ({}) }));
let askedPath: string | null | undefined;
mock.module('../../../internal/files/session-workspace-volume', () => ({
  workspaceVolumePath: (path: string) => path,
  useWorkspaceVolumeSource: (_parked: boolean, path?: string | null) => {
    askedPath = path;
    return source;
  },
}));
const realSdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...realSdkReact,
  useRuntimeStore: (pick: (s: { getActiveServerUrl: () => string }) => string) => pick({ getActiveServerUrl: () => 'http://api.test/v1/p/sbx-1/8000' }),
}));
const { useMediaStream } = await import('./use-media-stream');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | null = null;
afterEach(() => act(() => root?.unmount()));

function render(): MediaStreamResult | null {
  let seen: MediaStreamResult | null = null;
  function Probe() {
    seen = useMediaStream('/workspace/clips/demo.mp4');
    return null;
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  act(() => {
    root = create(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    );
  });
  return seen;
}

test('parked, the volume holds /workspace: no stream from the box, the Blob read plays it', () => {
  source = 'volume';
  expect(render()).toMatchObject({ active: false, url: null });
  expect(askedPath).toBe('/workspace/clips/demo.mp4');
});

test('a volume that is running, or not confirmed absent: no sandbox stream', () => {
  source = 'running-volume';
  expect(render()?.active).toBe(false);
  source = 'pending';
  expect(render()?.active).toBe(false);
});

test('a confirmed legacy session: the stream reads the box as before', () => {
  source = 'other';
  expect(render()?.active).toBe(true);
});
