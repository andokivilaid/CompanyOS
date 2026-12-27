import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PROJECT_ACTIONS, type ChangeRequest, type ReviewItem } from '@kortix/sdk';

// Config Volume P1.8: `SessionChangeRequestsProvider` feeds a thread's change
// request rows. It reads the session's own change requests (every status,
// filtered by the session on the server) and the viewer's merge permission;
// a viewer who may not merge gets no Revert. A revert, or a refused one,
// reads the request's detail again, so an open Review sheet shows it.
// Real: the provider, the data hooks, the rows, the dialog. Stubs: the HTTP
// client, the permission probe and the primitives.

const host = (name: string) => ({ children, ...props }: any) => React.createElement(name, props, children);

const listCalls: unknown[][] = [];
let records: ChangeRequest[] = [];
const revertCalls: string[] = [];
let revertAnswer: () => Promise<unknown> = async () => ({});
let allowed: string[] = [];
let listError: Error | null = null;
// The read starts and never answers: the query stays fetching.
let listHangs = false;

const projectsClient = await import('@/lib/projects/projects-client');
mock.module('@/lib/projects/projects-client', () => ({
  ...projectsClient,
  listChangeRequests: async (...args: unknown[]) => {
    listCalls.push(args);
    if (listHangs) return new Promise(() => {});
    if (listError) throw listError;
    return { change_requests: records, next_cursor: null };
  },
  revertChangeRequest: async (_projectId: string, crId: string) => {
    revertCalls.push(crId);
    return revertAnswer();
  },
}));
const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useCans: (_scope: unknown, actions: readonly string[]) =>
    Object.fromEntries(actions.map((action) => [action, { allowed: allowed.includes(action) }])),
}));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('@/components/kortix/settings-list', () => ({
  SettingsGroup: host('Group'),
  SettingsRow: (props: any) => React.createElement('Row', { description: props.description }, props.right),
}));
mock.module('@/components/review/review-icons', () => ({ REVIEW_KIND_ICONS: { change: 'icon' } }));
mock.module('@/components/ui/icon', () => ({ Icon: host('Icon') }));
mock.module('@/components/ui/button', () => ({ Button: host('Button') }));
mock.module('@/components/ui/text', () => ({ Text: host('Text') }));
mock.module('@/lib/haptics', () => ({ haptics: { tap() {}, success() {}, warning() {} } }));
mock.module('@/lib/review/review-meta', () => ({ reviewItemTone: () => 'muted' }));
mock.module('@/lib/utils/theme', () => ({ THEME: { light: { mutedForeground: '#000' }, dark: { mutedForeground: '#fff' }, accent: { light: {}, dark: {} } } }));
mock.module('@/components/kortix/toast-provider', () => ({ useToast: () => ({ success() {}, error() {} }) }));
// The Android dialog: iOS shows the native alert (pending-confirm-dialog.tsx).
mock.module('@/components/kortix/confirm-dialog', () => ({ usesNativeConfirm: () => false, showNativeConfirm() {} }));
mock.module('@/components/ui/alert-dialog', () => ({
  AlertDialog: ({ open, children }: any) => (open ? React.createElement('alert-dialog', null, children) : null),
  AlertDialogContent: host('alert-content'),
  AlertDialogHeader: host('alert-header'),
  AlertDialogTitle: host('alert-title'),
  AlertDialogDescription: host('alert-description'),
  AlertDialogFooter: host('alert-footer'),
  AlertDialogCancel: ({ children }: any) => React.createElement('alert-cancel', null, children),
}));

let SessionChangeRequestsProvider: typeof import('./SessionChangeRequestsProvider').SessionChangeRequestsProvider;
let SessionChangeRequests: typeof import('./SessionChangeRequests').SessionChangeRequests;
let projectKeys: typeof import('@/lib/projects/hooks').projectKeys;
beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  ({ SessionChangeRequestsProvider } = await import('./SessionChangeRequestsProvider'));
  ({ SessionChangeRequests } = await import('./SessionChangeRequests'));
  ({ projectKeys } = await import('@/lib/projects/hooks'));
});

const item = {
  id: 'cr:cr-1',
  kind: 'change',
  status: 'approved',
  title: 'Tidy the footer',
  createdAt: '2026-12-04T08:00:00.000Z',
  sessionId: 'ps-1',
  detail: { crId: 'cr-1', number: 7 },
} as unknown as Extract<ReviewItem, { kind: 'change' }>;
const merged = { cr_id: 'cr-1', number: 7, status: 'merged', merge_mode: 'auto', base_ref: 'main' } as ChangeRequest;
const MANAGER = [PROJECT_ACTIONS.PROJECT_WRITE, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE];
const REVIEWER = [PROJECT_ACTIONS.PROJECT_WRITE, PROJECT_ACTIONS.PROJECT_REVIEW_ACT];

let tree: any;
let client: QueryClient;
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  client?.clear();
  listCalls.length = 0;
  revertCalls.length = 0;
  records = [];
  allowed = [];
  listError = null;
  listHangs = false;
  revertAnswer = async () => ({});
});

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

async function renderThread() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  await act(async () => {
    tree = create(
      <QueryClientProvider client={client}>
        <SessionChangeRequestsProvider projectId="proj-1" sessionId="ps-1" busy={false}>
          <SessionChangeRequests items={[item]} onOpen={() => {}} />
        </SessionChangeRequestsProvider>
      </QueryClientProvider>,
    );
  });
  await settle();
}
const description = () => tree.root.findByType('Row').props.description as string;
const revertButtons = () =>
  tree.root.findAll((node: any) => node.type === 'Button' && node.props.accessibilityLabel === 'Revert change request #7');
const confirmRevert = async () => {
  const confirm = tree.root
    .findAll((node: any) => node.type === 'Button' && node.findAll((n: any) => n.type === 'Text' && n.props.children === 'Revert').length > 0)
    .find((node: any) => node.props.accessibilityLabel !== 'Revert change request #7');
  if (!confirm) throw new Error('no confirm button');
  await act(async () => confirm.props.onPress());
  await settle();
};

describe('SessionChangeRequestsProvider', () => {
  test('reads every change request this session opened, filtered by the session on the server', async () => {
    records = [merged];
    await renderThread();
    expect(listCalls).toEqual([['proj-1', 'all', { originSessionId: 'ps-1', cursor: undefined }]]);
    // The row reads the request it loaded.
    expect(description()).toBe('Change request #7 · Merged automatically');
  });

  test('a viewer without the merge permission gets no Revert', async () => {
    records = [merged];
    allowed = REVIEWER;
    await renderThread();
    expect(description()).toBe('Change request #7 · Merged automatically');
    expect(revertButtons()).toHaveLength(0);
  });

  test('a viewer who may merge gets Revert; a revert reads the request\'s detail again', async () => {
    records = [merged];
    allowed = MANAGER;
    await renderThread();
    client.setQueryData(projectKeys.changeRequest('proj-1', 'cr-1'), merged);
    expect(revertButtons()).toHaveLength(1);
    await act(async () => revertButtons()[0].props.onPress());
    await confirmRevert();
    expect(revertCalls).toEqual(['cr-1']);
    expect(client.getQueryState(projectKeys.changeRequest('proj-1', 'cr-1'))?.isInvalidated).toBe(true);
  });

  test('a refused revert reads the request again too: another person may have reverted it', async () => {
    records = [merged];
    allowed = MANAGER;
    revertAnswer = async () => {
      throw Object.assign(new Error('Change request #7 is already reverted. Nothing was reverted.'), { status: 409 });
    };
    await renderThread();
    client.setQueryData(projectKeys.changeRequest('proj-1', 'cr-1'), merged);
    await act(async () => revertButtons()[0].props.onPress());
    await confirmRevert();
    expect(revertCalls).toEqual(['cr-1']);
    expect(client.getQueryState(projectKeys.changeRequest('proj-1', 'cr-1'))?.isInvalidated).toBe(true);
    // The thread's rows read the session's list again (a second read).
    expect(listCalls).toHaveLength(2);
  });

  // The provider wraps the transcript list: no project, no session, a failed
  // read or a read still in flight never stops its children from rendering.
  describe('the transcript always renders', () => {
    const child = () => tree.root.findAllByType('transcript');
    const mountWith = async (props: { projectId: string | null; sessionId: string | null }) => {
      client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      await act(async () => {
        tree = create(
          <QueryClientProvider client={client}>
            <SessionChangeRequestsProvider projectId={props.projectId} sessionId={props.sessionId} busy={false}>
              {React.createElement('transcript')}
            </SessionChangeRequestsProvider>
          </QueryClientProvider>,
        );
      });
    };

    test('without a project and a session, nothing is read', async () => {
      await mountWith({ projectId: null, sessionId: null });
      expect(child()).toHaveLength(1);
      expect(listCalls).toHaveLength(0);
    });

    test('while the read is in flight', async () => {
      listHangs = true;
      await mountWith({ projectId: 'proj-1', sessionId: 'ps-1' });
      expect(listCalls).toHaveLength(1);
      expect(client.getQueryState(projectKeys.sessionChangeRequests('proj-1', 'ps-1'))?.fetchStatus).toBe('fetching');
      expect(child()).toHaveLength(1);
    });

    test('when the read fails', async () => {
      listError = new Error('network down');
      await mountWith({ projectId: 'proj-1', sessionId: 'ps-1' });
      await settle();
      expect(listCalls).toHaveLength(1);
      expect(client.getQueryState(projectKeys.sessionChangeRequests('proj-1', 'ps-1'))?.status).toBe('error');
      expect(child()).toHaveLength(1);
    });
  });
});
