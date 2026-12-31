import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create } from 'react-test-renderer';
import { readFileSync } from 'node:fs';
import { ApiError } from '@kortix/sdk';

// Versions (Config Volume Plan P5.2): the page lists the versions newest
// first and the agent changes that wait for a person; a version opens a sheet
// whose Restore and Revert ask first, after the sheet has closed, and write
// one new version. Real: the page, the SDK's PROJECT_ACTIONS and ApiError, the
// relative-time helpers. Every other import is a stub.

const source = readFileSync(`${import.meta.dir}/VersionsPage.tsx`, 'utf8');
const host = (name: string) => ({ children, ...props }: any) => React.createElement(name, props, children);
const Empty = () => null;

type Can = { allowed: boolean; reason: string | null; isLoading: boolean; isError: boolean };
const can = (allowed: boolean): Can => ({ allowed, reason: null, isLoading: false, isError: false });

const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const VERSIONS = [
  { id: 'v3', message: 'Sharpen the writer prompt\n\nLonger body', author: { kind: 'person', label: 'Ada Example' }, created_at: ago(5), parent_id: 'v2' },
  { id: 'v2', message: '', author: { kind: 'agent', label: 'Writer agent' }, created_at: ago(120), parent_id: 'v1' },
  { id: 'v1', message: 'Import from git', author: { kind: 'system', label: 'Import' }, created_at: ago(3000), parent_id: null },
  { id: 'v0', message: 'Bad date entry', author: { kind: 'system', label: 'Import' }, created_at: '', parent_id: null },
];
const HELD = { cr_id: 'cr-9', number: 9, title: 'Add the notes skill', metadata: { held_change: { reason: 'automerge', author: { label: 'Writer agent' } } } };
const PLAIN_CR = { cr_id: 'cr-4', number: 4, title: 'A branch change request', metadata: {} };

let cans: Record<string, Can> = {};
let listError: unknown = null;
let listPending = false;
let rows: any[] = [];
let list: { isLoading?: boolean; errorMessage?: string | null; emptyLabel?: string | null } = {};
const writes: Array<[string, unknown]> = [];
const confirms: any[] = [];
const toasts: Array<[string, string]> = [];
const navigated: string[] = [];
let sheet: { onDismiss?: () => void; title?: string } = {};

const mutation = (name: string) => ({
  isPending: false,
  mutate: (input: unknown, opts: { onSuccess: (result: unknown) => void }) => {
    writes.push([name, input]);
    opts.onSuccess({ status: 'applied', noop: false });
  },
});

const fakes: Record<string, Record<string, unknown>> = {
  'react-native': { View: host('View') },
  'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) },
  '@kortix/sdk/react': {
    useCans: (_target: unknown, actions: readonly string[]) => Object.fromEntries(actions.map((action) => [action, cans[action] ?? can(false)])),
    useConfigVersions: () => ({
      data: listError || listPending ? undefined : { pages: [{ head: 'v3', versions: VERSIONS }] },
      isLoading: false,
      isPending: listPending,
      isError: !!listError,
      isSuccess: !listError && !listPending,
      error: listError,
      hasNextPage: false,
      refetch: async () => {},
      fetchNextPage: async () => {},
      restore: mutation('restore'),
      revert: mutation('revert'),
    }),
    useConfigVersion: (_projectId: string, versionId: string | null) =>
      versionId
        ? { data: { version: VERSIONS.find((v) => v.id === versionId), diff: [{ path: 'agents/writer.md', status: 'changed' }, { path: 'skills/notes/SKILL.md', status: 'added' }] }, isLoading: false, isPending: false, isError: false }
        : { data: undefined, isLoading: false, isPending: false, isError: false },
    useChangeRequests: () => ({ data: { change_requests: [HELD, PLAIN_CR] }, refetch: async () => {} }),
  },
  '@/components/kortix/page-content': { PageContent: host('PageContent') },
  '@/components/kortix/page-header': { PageHeader: host('PageHeader') },
  '@/components/kortix/page-list': {
    PageList: ({ children, data, renderItem, keyExtractor, footer, isLoading, errorMessage, emptyLabel }: any) => {
      list = { isLoading, errorMessage, emptyLabel };
      if (isLoading || errorMessage || emptyLabel) return null;
      if (data && renderItem) {
        return React.createElement(
          React.Fragment,
          null,
          data.map((item: unknown, index: number) =>
            React.createElement(React.Fragment, { key: keyExtractor ? keyExtractor(item, index) : index }, renderItem(item, index)),
          ),
          footer ?? null,
        );
      }
      return children ?? null;
    },
  },
  '@/components/kortix/settings-list': {
    SettingsGroup: host('Group'),
    SettingsGroupItem: host('GroupItem'),
    SettingsRow: (props: any) => {
      rows.push(props);
      return React.createElement('Row', { label: props.label });
    },
  },
  '@/components/kortix/sheet': {
    KortixBottomSheetModal: React.forwardRef((props: any, ref: any) => {
      sheet = { onDismiss: props.onDismiss, title: props.title };
      React.useImperativeHandle(ref, () => ({ present() {}, dismiss: () => props.onDismiss?.() }));
      return React.createElement('Sheet', { title: props.title }, props.children);
    }),
  },
  '@/components/kortix/sheet-parts': { SheetScrollView: host('SheetScrollView') },
  '@/components/kortix/confirm-dialog': { useConfirmDialog: () => ({ confirm: (request: unknown) => confirms.push(request), dialog: null }) },
  '@/components/kortix/toast-provider': {
    useToast: () => ({
      success: (m: string) => toasts.push(['success', m]),
      info: (m: string) => toasts.push(['info', m]),
      error: (m: string) => toasts.push(['error', m]),
    }),
  },
  '@/components/ui/badge': { Badge: host('Badge') },
  '@/components/ui/button': { Button: host('Button') },
  '@/components/ui/text': { Text: host('Text') },
  '@/stores/tab-store': { useTabStore: { getState: () => ({ navigateToPage: (pageId: string) => navigated.push(pageId) }) } },
  '@/lib/haptics': { haptics: { tap() {}, success() {}, warning() {} } },
  '@/contexts': {
    useLanguage: () => ({
      currentLanguage: 'en',
      t: (key: string, opt?: string | { defaultValue?: string }) => (typeof opt === 'string' ? opt : (opt?.defaultValue ?? key)),
    }),
  },
};
const real = new Set(['react', '@kortix/sdk', '@/lib/session/session-list']);
const stubs: Record<string, Record<string, unknown>> = {};
for (const [, names, name] of source.matchAll(/import\s+(?:type\s+)?(?:\w+\s*,\s*)?\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/gs)) {
  if (real.has(name)) continue;
  const values = (stubs[name] ??= { ...fakes[name] });
  for (const item of names.split(',')) {
    const key = item.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0];
    if (key && !(key in values)) values[key] = Empty;
  }
}
for (const [name, values] of Object.entries(stubs)) mock.module(name, () => values);

let VersionsPage: typeof import('./VersionsPage').VersionsPage;
beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  VersionsPage = (await import('./VersionsPage')).VersionsPage;
});

let tree: any;
function render(next: Record<string, Can>) {
  cans = next;
  rows = [];
  act(() => {
    tree = create(<VersionsPage page={{ id: 'page:versions', label: 'Versions' }} projectId="proj-1" onBack={() => {}} />);
  });
}
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  listError = null;
  listPending = false;
  writes.length = 0;
  confirms.length = 0;
  toasts.length = 0;
  navigated.length = 0;
});

const row = (label: string) => rows.filter((r) => r.label === label).at(-1);
const WRITER = { 'project.file.write': can(true) };

describe('the Versions page', () => {
  test('lists the versions newest first: first line of the message, author, time, Current on the head; No message for an empty one', () => {
    render(WRITER);
    const history = rows.filter((r) => ['Sharpen the writer prompt', 'No message', 'Import from git'].includes(r.label));
    expect(history.map((r) => r.label)).toEqual(['Sharpen the writer prompt', 'No message', 'Import from git']);
    expect(history.map((r) => r.description)).toEqual(['Ada Example', 'Writer agent', 'Import']);
    expect(history[0].value).toBe('5m');
    expect(history[0].labelAccessory).toBeTruthy();
    expect(history[1].labelAccessory).toBeUndefined();
  });

  test('a held change is listed with its reason; a tap opens Review. A change request with no held change is not listed', () => {
    render(WRITER);
    const held = row('Add the notes skill');
    expect(held.value).toBe('#9');
    expect(held.description).toBe('Writer agent · The agent may not apply config changes on its own.');
    expect(row('A branch change request')).toBeUndefined();
    act(() => held.onPress());
    expect(navigated).toEqual(['page:review']);
  });

  test('a version opens its sheet: its files with their status; Restore asks after the sheet closed, then writes one version', () => {
    render(WRITER);
    act(() => row('No message').onPress());
    expect(row('agents/writer.md').value).toBe('Changed');
    expect(row('skills/notes/SKILL.md').value).toBe('Added');
    act(() => row('Restore version').onPress());
    expect(writes).toEqual([]);
    expect(confirms.at(-1).title).toBe('Restore this version?');
    act(() => confirms.at(-1).onConfirm());
    expect(writes).toEqual([['restore', { version: 'v2' }]]);
    expect(toasts).toEqual([['success', 'Version restored']]);
  });

  test('Revert asks, then writes; the head has no Restore, and the first version has no Revert', () => {
    render(WRITER);
    act(() => row('Sharpen the writer prompt').onPress());
    expect(row('Restore version')).toBeUndefined();
    act(() => row('Revert version').onPress());
    expect(confirms.at(-1).title).toBe('Revert this version?');
    act(() => confirms.at(-1).onConfirm());
    expect(writes).toEqual([['revert', { versionId: 'v3' }]]);
    expect(toasts).toEqual([['success', 'Version reverted']]);
    render(WRITER);
    act(() => row('Import from git').onPress());
    expect(row('Revert version')).toBeUndefined();
    expect(row('Restore version')).toBeTruthy();
  });

  test('a viewer without project.file.write reads every version and writes none', () => {
    render({ 'project.file.write': can(false) });
    act(() => row('No message').onPress());
    expect(row('agents/writer.md')).toBeTruthy();
    expect(row('Restore version')).toBeUndefined();
    expect(row('Revert version')).toBeUndefined();
  });

  test('a workspace that keeps its config in git says so instead of a list; another failure offers a retry', () => {
    listError = new ApiError('config is in git', { status: 409, code: 'config_volume_off' });
    render(WRITER);
    expect(list.emptyLabel).toBe("This workspace keeps its config in git. Its history is the repository's commits.");
    expect(list.errorMessage).toBeNull();
    listError = new Error('network');
    render(WRITER);
    expect(list.errorMessage).toBe('Could not load versions');
    expect(list.emptyLabel).toBeNull();
  });

  test('an invalid created_at omits NaN in the list and does not crash VersionSheet (C2, F2)', () => {
    render(WRITER);
    const badRow = row('Bad date entry');
    expect(badRow.value).toBeUndefined();
    expect(badRow.accessibilityLabel).toBe('Bad date entry, Import');
    act(() => badRow.onPress());
    const sheetTexts = tree.root
      .findByType('Sheet')
      .findAllByType('Text')
      .map((node: any) => String(node.props.children ?? ''));
    expect(sheetTexts).toContain('Import');
    expect(sheetTexts.some((text: string) => text.includes('null') || text.includes('NaN'))).toBe(false);
  });

  test('offline paused first load (isPending true, isLoading false) shows loading state (B9)', () => {
    listPending = true;
    render(WRITER);
    expect(list.isLoading).toBe(true);
  });
});
