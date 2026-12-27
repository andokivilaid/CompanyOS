// The Files editor over the workspace config (path_access on, config volume
// serving the workspace): a file the caller may only view saves as
// "Suggest", and a save the API holds (202 `drive_write_held`) reads as
// "Sent as a suggestion" with its change request, never as a failure. With
// the flags off the editor is the one dev has.
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiError } from '@kortix/sdk';
import { Window } from 'happy-dom';

const win = new Window({ width: 1440, height: 900 });
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  window: win,
  document: win.document,
  navigator: win.navigator,
  location: win.location,
  getComputedStyle: win.getComputedStyle.bind(win),
});

/** The project's flags as `useFeatureFlag` reads them. */
const flags: Record<string, boolean> = {};
/** The caller's level on the open file, as the access read answers it. */
let level: 'read' | 'write' | 'manage' = 'read';
/** Each access read the source asked for, as [path, enabled]. */
const accessReads: Array<[string, boolean]> = [];
/** What the next upload does: `null` saves, an error is thrown. */
let uploadThrows: unknown = null;
const uploadConditions: Array<string | null | undefined> = [];
/** Toasts shown, as [kind, title, options]. */
const toasts: Array<[string, string, { description?: string; actions?: Array<{ label: string; onClick: () => void }> } | undefined]> = [];
/** Paths the router went to. */
const pushes: string[] = [];

const HELD = {
  status: 'held',
  held: true,
  change_request: { cr_id: 'cr-1', number: 7, url: 'http://127.0.0.1:3000/workspaces/proj-1/review?id=cr%3Acr-1' },
  reason: { code: 'config_level_insufficient', text: 'Saving this change needs write on /Config/agents/foo.yaml. Its author has read there.' },
  message: 'Nothing was saved yet: a person must merge change request #7 to apply this change.',
};
const heldError = () => new ApiError(HELD.message, { status: 202, code: 'drive_write_held', details: HELD, data: HELD });

const sdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...sdk,
  uploadDriveFile: async (...args: Parameters<typeof sdk.uploadDriveFile>) => {
    uploadConditions.push(args[3]?.ifMatch);
    if (uploadThrows) throw uploadThrows;
    return { path: '/Config/agents/foo.yaml', size: 1, version: 'v2' };
  },
}));
const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useFeatureFlag: (_projectId: string, key: string) => ({ enabled: !!flags[key], isLoading: false }),
}));
const files = await import('@kortix/ui/files');
mock.module('@kortix/ui/files', () => ({
  ...files,
  useFolderAccess: (_driveId: string | null, path: string, enabled = true) => {
    accessReads.push([path, enabled]);
    return { data: enabled ? { path, access: level, grantable: true, grants: [] } : undefined };
  },
}));
const toast = await import('@kortix/ui/toast');
mock.module('@kortix/ui/toast', () => ({
  ...toast,
  successToast: (title: string, options?: (typeof toasts)[number][2]) => toasts.push(['success', title, options]),
  errorToast: (title: string, options?: (typeof toasts)[number][2]) => toasts.push(['error', title, options]),
}));
mock.module('next/navigation', () => ({
  useRouter: () => ({ push: (path: string) => pushes.push(path), replace: () => undefined, back: () => undefined, prefetch: () => undefined }),
  usePathname: () => '/workspaces/proj-1/drive',
  useSearchParams: () => new URLSearchParams(),
}));

const { DriveFilesProvider, driveExplorerSource } = await import('./drive-explorer-source');
const { useFilesStore } = await import('@kortix/ui/internal/stores/files-store');
const { FILE_SAVE_SUGGESTED } = await import('@kortix/ui/file-viewer');
const { UiProvider } = await import('@kortix/ui');
const nextNavigation = await import('next/navigation');
// The navigation apps/web gives the UI (components/kortix-ui-provider.tsx): the held toast's Open goes through it.
const navigation = { ...nextNavigation, useParams: () => ({}), observesHistory: true };
const { createRoot } = await import('react-dom/client');
type Source = ReturnType<typeof driveExplorerSource.useFileViewerSource>;

let root: Root | null = null;
let source: Source | null = null;

function Probe() {
  source = driveExplorerSource.useFileViewerSource();
  return null;
}

async function open(path: string) {
  useFilesStore.setState({ selectedFilePath: path });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host as unknown as Element);
  await act(async () => {
    root!.render(
      <QueryClientProvider client={client}>
        <UiProvider navigation={navigation}>
          <DriveFilesProvider driveId="drive-1" projectId="proj-1" userId="user-1" personalFolder="/Users/me">
            <Probe />
          </DriveFilesProvider>
        </UiProvider>
      </QueryClientProvider>,
    );
  });
  return source!;
}

const save = (s: Source) => s.save!('/Config/agents/foo.yaml', new File(['agents: {}\n'], 'foo.yaml'));

beforeEach(() => {
  for (const key of Object.keys(flags)) delete flags[key];
  level = 'read';
  accessReads.length = 0;
  uploadThrows = null;
  uploadConditions.length = 0;
  toasts.length = 0;
  pushes.length = 0;
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  source = null;
});

const configTreeOn = () => Object.assign(flags, { path_access: true, config_volume: true });

test('config tree on, a file the caller may only view: the editor offers Suggest, from the access read of that file', async () => {
  configTreeOn();
  const s = await open('/Config/agents/foo.yaml');
  expect(accessReads.at(-1)).toEqual(['/Config/agents/foo.yaml', true]);
  expect(s.editablePreview).toBe(true);
  expect(s.suggests).toBe(true);
});

test('config tree on, a file the caller may edit: the editor offers Save', async () => {
  configTreeOn();
  level = 'write';
  const s = await open('/Config/agents/foo.yaml');
  expect(s.editablePreview).toBe(true);
  expect(s.suggests).toBeUndefined();
});

test('a held save is a suggestion: "Sent as a suggestion" names its change request and opens it, never "Failed to save"', async () => {
  configTreeOn();
  uploadThrows = heldError();
  const s = await open('/Config/agents/foo.yaml');
  let outcome: unknown;
  await act(async () => {
    outcome = await save(s);
  });
  expect(outcome).toBe(FILE_SAVE_SUGGESTED);
  expect(toasts.map(([kind, title, options]) => [kind, title, options?.description, options?.actions?.map((a) => a.label)])).toEqual([
    ['success', 'Sent as a suggestion', 'Change request #7 waits for review.', ['Open']],
  ]);
  toasts[0]![2]!.actions![0]!.onClick();
  expect(pushes).toEqual(['/workspaces/proj-1/review?id=cr%3Acr-1']);
});

test('a refusal that is not a hold still fails the save', async () => {
  configTreeOn();
  uploadThrows = new ApiError('Conflict', { status: 409, code: 'conflict' });
  const s = await open('/Config/agents/foo.yaml');
  await expect(save(s)).rejects.toThrow('Conflict');
  expect(toasts).toEqual([]);
});

test('flags off: no access read, no editor over a config path, and the save is the one dev has', async () => {
  uploadThrows = heldError();
  const s = await open('/Config/agents/foo.yaml');
  expect(accessReads.every(([, enabled]) => !enabled)).toBe(true);
  expect(s.editablePreview).toBeUndefined();
  expect(s.suggests).toBeUndefined();
  await expect(save(s)).rejects.toThrow(HELD.message);
  expect(toasts).toEqual([]);
});

test('path_access on without the config volume: Files shows no config tree, and nothing changes', async () => {
  flags.path_access = true;
  const s = await open('/Config/agents/foo.yaml');
  expect(accessReads.every(([, enabled]) => !enabled)).toBe(true);
  expect(s.editablePreview).toBeUndefined();
  expect(s.suggests).toBeUndefined();
});

test('config tree on, a Files folder outside the config tree: no access read, no editor', async () => {
  configTreeOn();
  const s = await open('/Sales/notes.md');
  expect(accessReads.every(([, enabled]) => !enabled)).toBe(true);
  expect(s.editablePreview).toBeUndefined();
  expect(s.suggests).toBeUndefined();
});

for (const path of ['/Project/Memory/wiki.md', '/Project/Memory/agents/helper/notes/agent.md', '/Users/me/Memory/personal.md']) {
  test(`Memory Markdown uses the revision the draft opened: ${path}`, async () => {
    flags.memory_v2 = true;
    level = 'write';
    const s = await open(path);
    expect(accessReads.at(-1)).toEqual([path, true]);
    expect(s.editablePreview).toBe(true);
    expect(s.suggests).toBeUndefined();
    const file = new File(['# Markdown\n'], 'note.md');
    await expect(s.save!(path, file)).rejects.toThrow();
    expect(uploadConditions).toEqual([]);
    await s.save!(path, file, '"opened"');
    expect(uploadConditions).toEqual(['"opened"']);
  });
}

test.each(['/Project/Memory/wiki.md', '/Project/Memory/legacy.markdown', '/Project/Memory/legacy.txt', '/Users/me/Memory/personal.md'])('config_volume without memory_v2 keeps conditional editing in Files: %s', async (path) => {
  flags.config_volume = true;
  level = 'write';
  const s = await open(path);
  expect(accessReads.at(-1)).toEqual([path, true]);
  expect(s.editablePreview).toBe(true);
  const file = new File(['# Markdown\n'], 'note.md');
  const save = s.save;
  if (!save) throw new Error('Memory must use the Files save adapter');
  await expect(save(path, file)).rejects.toThrow();
  expect(uploadConditions).toEqual([]);
  expect(await save(path, file, 'opened-version')).toEqual({ revision: 'v2' });
  expect(uploadConditions).toEqual(['opened-version']);
});

test('with one tree the wiki in /Memory is the one Files edits, and the old /Project copy is not', async () => {
  Object.assign(flags, { config_volume: true, path_access: true, config_one_tree: true });
  level = 'write';
  const s = await open('/Memory/wiki.md');
  expect(accessReads.at(-1)).toEqual(['/Memory/wiki.md', true]);
  expect(s.editablePreview).toBe(true);
  await act(async () => root?.unmount());
  const old = await open('/Project/Memory/wiki.md');
  expect(accessReads.at(-1)?.[1]).toBe(false);
  expect(old.editablePreview).toBeUndefined();
});

test('Memory preview is read-only without per-file write or with both flags off', async () => {
  const path = '/Project/Memory/wiki.md';
  level = 'write';
  const s = await open(path);
  expect(s.editablePreview).toBeUndefined();
  expect(accessReads.at(-1)?.[1]).toBe(false);
  await act(async () => root?.unmount());
  flags.config_volume = true;
  level = 'read';
  const readOnly = await open(path);
  expect(accessReads.at(-1)).toEqual([path, true]);
  expect(readOnly.editablePreview).toBeUndefined();
  expect(readOnly.suggests).toBeUndefined();
});

test('Memory preview leaves ordinary Files, other personal folders, and channel tabs unchanged', async () => {
  flags.memory_v2 = true;
  level = 'manage';
  for (const path of ['/Project/Memoryish/no.md', '/Project/Memory/data.json', '/Users/other/Memory/no.md', '/Company/Channels/demo/Memory/legacy.md']) {
    const s = await open(path);
    expect(accessReads.at(-1)?.[1]).toBe(false);
    expect(s.editablePreview).toBeUndefined();
    await act(async () => root?.unmount());
    root = null;
  }
});
