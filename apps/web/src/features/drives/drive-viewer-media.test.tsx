// The Drive page's viewer plays a video from byte ranges (KRTX-6340). It read the whole file twice over: once for
// the player, once to learn whether the caller sees the file by name only.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { configureKortix, platformConfig } from '@kortix/sdk';
import { UiProvider } from '@kortix/ui';
import { useFilesStore } from '@kortix/ui/internal/stores/files-store';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { DriveFilesProvider, driveExplorerSource } from './drive-explorer-source';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const realFetch = globalThis.fetch;
const realConfig = platformConfig();
const api: string[] = [];
let media: () => Response;
let view: ReactTestRenderer | undefined;
let seen: { url: string | null; refused: string | undefined } | undefined;
let held: { error: string | null | undefined; bytes: number | undefined } | undefined;
let upload: ((file: File, targetPath?: string) => void) | undefined;

beforeEach(() => {
  api.length = 0;
  configureKortix({
    backendUrl: 'https://api.example.test/v1',
    getToken: async () => 'synthetic',
    fetch: async (input) => {
      api.push(String(input instanceof Request ? input.url : input));
      return Response.json({});
    },
  });
  globalThis.fetch = Object.assign(async () => media(), { preconnect: realFetch.preconnect });
});
afterEach(async () => {
  await act(async () => view?.unmount());
  globalThis.fetch = realFetch;
  configureKortix(realConfig);
});

function Probe({ path }: { path: string }) {
  const source = driveExplorerSource.useFileViewerSource();
  const stream = source.useMediaStream?.(path);
  seen = { url: stream?.url ?? null, refused: source.useListedRefusal?.(path)?.request.resourceId };
  const blob = source.useBinaryBlob(stream?.active ? null : path);
  held = { error: stream?.error, bytes: blob.blob?.size };
  return null;
}

function Uploader() {
  upload = driveExplorerSource.useUploadPreview?.();
  return null;
}

let client: QueryClient;
async function open(path: string, before?: () => void) {
  useFilesStore.setState({ selectedFilePath: path });
  client = new QueryClient();
  const page = (node: ReactNode) => (
    <QueryClientProvider client={client}>
      <UiProvider config={{ driveMediaPath: '/api/drive-media' }}>
        <DriveFilesProvider driveId="drive-1" projectId="proj-1" userId="user-1" personalFolder="/Users/me">
          {node}
        </DriveFilesProvider>
      </UiProvider>
    </QueryClientProvider>
  );
  await act(async () => { view = create(page(<Uploader />)); });
  await act(async () => before?.());
  await act(async () => view?.update(page(<Probe path={path} />)));
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
const wholeReads = () => api.filter((url) => url.includes('/files/content'));

test('a video in Drive streams, and nothing reads the whole file', async () => {
  media = () => new Response('x', { status: 206, headers: { etag: '"v1"' } });
  await open('Project/demos/clip.mp4');
  expect(seen).toEqual({ url: '/api/drive-media/drive-1?path=%2FProject%2Fdemos%2Fclip.mp4&v=%22v1%22', refused: undefined });
  expect(wholeReads()).toEqual([]);
});

test('a video the caller sees by name only still offers the access request the refusal names', async () => {
  media = () => Response.json({
    message: 'Ask for access to open this file', code: 'list_only',
    request_access: { resource_type: 'drive_folder', resource_id: 'folder-1', level: 'read' },
  }, { status: 403 });
  await open('Project/demos/clip.mp4');
  expect(seen).toEqual({ url: null, refused: 'folder-1' });
  expect(wholeReads()).toEqual([]);
});

test('a video opened while it is still going up plays the bytes the page holds, not a "not found"', async () => {
  media = () => Response.json({ message: 'File or folder not found' }, { status: 404 });
  await open('Project/new.mp4', () => upload?.(new File(['local bytes'], 'new.mp4', { type: 'video/mp4' }), 'Project'));
  expect(held).toEqual({ error: null, bytes: 11 });
  expect(wholeReads()).toEqual([]);
});

test('an upload that lands while its video is open keeps playing the same bytes; opened later, it streams', async () => {
  const path = 'Project/new.mp4';
  const file = new File(['local bytes'], 'new.mp4', { type: 'video/mp4' });
  media = () => Response.json({ message: 'File or folder not found' }, { status: 404 });
  await open(path, () => upload?.(file, 'Project'));
  media = () => new Response('x', { status: 206, headers: { etag: '"v1"' } });
  // What the upload writes when it is done: the same bytes, at their version.
  const landed = client.getQueryCache().getAll().find(({ queryKey }) => queryKey.includes('blob') && queryKey.at(-1) === path);
  const land = (updatedAt?: number) => client.setQueryData(landed?.queryKey ?? [], { blob: file, version: '"v1"' }, { updatedAt });
  await act(async () => { land(); });
  expect(seen?.url).toBeNull();
  expect(held).toEqual({ error: null, bytes: 11 });

  await act(async () => view?.unmount());
  await open(path, () => { land(Date.now() - 60_000); });
  expect(seen?.url).toContain('/api/drive-media/drive-1');
  expect(wholeReads()).toEqual([]);
});
