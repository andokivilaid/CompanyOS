/**
 * The Inbox page with its real rows and its real filter sheet. The list, the
 * sheet frame, the thumbnail and the UI primitives are host stubs.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import type { InboxNotification } from '@kortix/sdk';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Props = { children?: React.ReactNode; [key: string]: unknown };
const host = (name: string) => ({ children, ...props }: Props) => React.createElement(name, props, children);
const Pass = ({ children }: Props) => <>{children}</>;
const Empty = () => null;
const noop = () => {};

let rows: InboxNotification[] = [];
let older: InboxNotification[][] = [];
let hasNextPage = false;
let failed = false;
let made: Record<string, Array<Record<string, unknown>>> = {};
const reads: string[][] = [];
const asked: string[] = [];
const opened: unknown[] = [];
const viewed: unknown[] = [];
let focused = true;
let drawerOpen = false;
let markAll: () => Promise<void> = async () => {};
const inboxOptions: Record<string, unknown>[] = [];

mock.module('react-native', () => ({
  View: host('view'), Pressable: host('pressable'), Platform: { OS: 'android' }, BackHandler: { addEventListener: () => ({ remove: noop }) },
}));
mock.module('react-native-reanimated', () => ({ default: { View: host('view') } }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
mock.module('expo-router', () => ({ useIsFocused: () => focused }));
mock.module('@kortix/sdk/react', () => ({
  useNotificationInbox: (options: Record<string, unknown>) => (inboxOptions.push(options), {
    data: failed ? undefined : { notifications: rows }, isError: failed, unreadCount: rows.filter((row) => !row.read).length,
    refetch: async () => {}, markAllRead: () => markAll(), markRead: async (ids: string[]) => void reads.push(ids),
  }),
  useNotificationPages: () => ({
    data: { pages: older.map((notifications) => ({ notifications })) }, hasNextPage, isFetching: false, isFetchingNextPage: false,
    isFetchNextPageError: false, fetchNextPage: async () => void asked.push('older'),
  }),
  useArtifacts: (projectId: string | null, filter: { session_id: string }) => ({ data: projectId ? made[filter.session_id] : undefined }),
}));
mock.module('@/components/artifacts/kind-icons', () => ({ artifactIcon: () => Empty }));
mock.module('@/components/artifacts/library-thumbnail', () => ({ ArtifactThumbnail: ({ artifact, variant }: Props) => React.createElement('thumb', { artifact, variant }) }));
mock.module('@/components/kortix/avatar', () => ({ Avatar: Empty }));
mock.module('@/components/kortix/count-badge', () => ({ CountBadge: ({ count }: Props) => React.createElement('count', {}, String(count)) }));
mock.module('@/components/kortix/header-button', () => ({ HEADER_BUTTON_SIZE: 'icon', HEADER_ICON_SIZE: 20 }));
mock.module('@/components/kortix/native-menu-button', () => ({ NATIVE_MENU_AVAILABLE: false, NativeMenuButton: Empty }));
mock.module('@/components/kortix/page-content', () => ({ PageContent: Pass }));
mock.module('@/components/kortix/page-header', () => ({ PageHeader: ({ rightActions }: Props) => <>{rightActions}</> }));
mock.module('@/components/kortix/page-list', () => ({
  PageList: ({ data, renderItem, keyExtractor, onViewableItemsChanged, isLoading, errorMessage, emptyLabel, footer }: any) => {
    const keys = data.map(keyExtractor).join();
    React.useEffect(() => onViewableItemsChanged({ viewableItems: keys.split(',').map((key: string) => ({ key })) }), [keys]);
    if (isLoading) return React.createElement('loading');
    return <>{errorMessage ?? emptyLabel ?? data.map((entry: unknown) => <React.Fragment key={keyExtractor(entry)}>{renderItem(entry)}</React.Fragment>)}{footer}</>;
  },
}));
mock.module('@/components/kortix/range-calendar', () => ({ RangeCalendar: host('calendar') }));
mock.module('@/components/kortix/reveal', () => ({ Reveal: ({ open, children }: Props) => (open ? <>{children}</> : null) }));
mock.module('@/components/kortix/settings-list', () => ({ SettingsGroup: Pass, SettingsRow: host('row') }));
mock.module('@/components/kortix/sheet', () => ({
  KortixBottomSheetModal: React.forwardRef<unknown, Props>(({ children, titleLeading }, ref) => {
    React.useImperativeHandle(ref, () => ({ present: noop, dismiss: noop }));
    return <><>{titleLeading}</>{children}</>;
  }),
}));
mock.module('@/components/kortix/sheet-parts', () => ({ SheetScrollView: Pass }));
mock.module('@/components/kortix/sheet-push', () => ({ POP_IN: undefined, PUSH_IN: undefined, SheetBackButton: host('back') }));
mock.module('@/components/kortix/toast-provider', () => ({ useToast: () => ({ error: noop }) }));
mock.module('@/components/session/ProjectRoutes', () => ({ useCoveringRoute: noop, useProjectDrawerOpen: () => drawerOpen, useProjectRoute: () => ({ openDrawer: noop }) }));
mock.module('@/components/ui/button', () => ({ Button: host('button') }));
mock.module('@/components/ui/icon', () => ({ Icon: Empty }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/contexts', () => ({ useAuthContext: () => ({ user: { id: 'synthetic-user' } }) }));
mock.module('@/lib/haptics', () => ({ haptics: { tap: noop, selection: noop } }));
mock.module('@/lib/icons', () => Object.fromEntries(
  ['ChatCircleSlash', 'CheckCircle', 'Checks', 'Funnel', 'GitPullRequest', 'Question', 'ShareNetwork', 'ShieldWarning', 'Warning', 'XCircle'].map((name) => [`${name}Icon`, Empty]),
));
mock.module('@/lib/utils/index', () => ({ cn: (...parts: unknown[]) => parts.filter(Boolean).join(' ') }));
mock.module('@/stores/artifact-viewer-store', () => ({ useArtifactViewerStore: { getState: () => ({ open: (target: unknown) => viewed.push(target) }) } }));
mock.module('@/stores/push-store', () => ({ usePushStore: { getState: () => ({ requestOpen: (...target: unknown[]) => opened.push(target) }) } }));

const { InboxPage } = await import('./InboxPage');
const { useInboxViewStore } = await import('@/stores/inbox-view-store');

const note = (id: string, over: Partial<InboxNotification> = {}): InboxNotification => ({
  id, kind: 'turn_done', title: `Session ${id}`, body: '', project_id: 'p1', project_name: 'Website', session_id: `s-${id}`, trigger_slug: null,
  actor_user_id: null, url: '/workspaces/p1', read: true, created_at: new Date().toISOString(), ...over,
} as InboxNotification);
const work = (id: string) => ({ artifact_id: id, project_id: 'p1', title: `Work ${id}`, type: 'doc', kind: 'doc', entry: 'a.md' });

let tree: ReactTestRenderer;
const show = async () => { await act(async () => { tree = create(<InboxPage />); }); };
const all = (testID: string) => tree.root.findAll((node: ReactTestInstance) => typeof node.type === 'string' && node.props.testID === testID);
const press = async (node: ReactTestInstance) => { await act(async () => { node.props.onPress(); }); };
const labelled = (label: string) => tree.root.find((node) => typeof node.type === 'string' && (node.props.label === label || node.props.accessibilityLabel === label));
const text = () => JSON.stringify(tree.toJSON());

beforeEach(() => {
  rows = []; older = []; hasNextPage = false; failed = false; made = {};
  reads.length = asked.length = opened.length = viewed.length = inboxOptions.length = 0;
  focused = true; drawerOpen = false; markAll = async () => {};
  useInboxViewStore.getState().reset();
});
afterEach(async () => { await act(async () => tree?.unmount()); });

test('a session is one row: a tap marks every update about it read and opens it', async () => {
  rows = [note('2', { session_id: 's', read: false }), note('1', { session_id: 's', kind: 'question', read: false })];
  await show();
  expect(all('inbox-row')).toHaveLength(1);
  expect(all('inbox-row')[0]!.props.accessibilityHint).toBe('Opens the session');
  expect(all('inbox-row')[0]!.props.accessibilityLabel).toContain('Website');
  await press(all('inbox-row')[0]!);
  expect(reads).toEqual([['2', '1']]);
  expect(opened).toEqual([['p1', 's']]);
});

test('one piece of work is a picture that opens the viewer, also from another workspace', async () => {
  rows = [note('1', { read: false })];
  made = { 's-1': [work('a')] };
  await show();
  expect(all('inbox-outcomes')).toHaveLength(0);
  await press(all('inbox-outcome')[0]!);
  expect(viewed).toEqual([{ projectId: 'p1', artifactId: 'a', title: 'Work a', anyProject: true }]);
  expect(reads).toEqual([['1']]);
  expect(opened).toEqual([]);
});

test('several are one closed stack; a tap lays them out and a second folds them', async () => {
  rows = [note('1')];
  made = { 's-1': [work('a'), work('b'), work('c')] };
  await show();
  const stack = () => all('inbox-outcomes')[0]!;
  expect(stack().props.accessibilityState).toEqual({ expanded: false });
  expect(all('inbox-tile')).toHaveLength(0);
  await press(stack());
  expect(stack().props.accessibilityState).toEqual({ expanded: true });
  expect(all('inbox-tile').map((tile) => tile.props.accessibilityLabel)).toEqual(['Work a', 'Work b', 'Work c']);
  await press(all('inbox-tile')[1]!);
  expect(viewed).toMatchObject([{ artifactId: 'b' }]);
  await press(stack());
  expect(all('inbox-tile')).toHaveLength(0);
});

test('a filter keeps its matches, marks the button and clears', async () => {
  rows = [note('1', { kind: 'question' }), note('2')];
  await show();
  expect(all('inbox-row')).toHaveLength(2);
  expect(all('inbox-filter-dot')).toHaveLength(0);
  await press(labelled('Filter and sort'));
  await press(labelled('Type'));
  await press(labelled('Question'));
  expect(all('inbox-row').map((row) => row.props.accessibilityLabel.split(', ')[1])).toEqual(['Session 1']);
  expect(all('inbox-filter-dot')).toHaveLength(1);
  // The sheet stays on the choices; Back returns to the menu.
  await press(tree.root.findByType('back' as never));
  await press(labelled('Clear filters'));
  expect(all('inbox-row')).toHaveLength(2);
});

test('Custom opens the calendar and its range filters the list', async () => {
  rows = [note('1', { created_at: new Date(2026, 11, 5, 9).toISOString() }), note('2', { created_at: new Date(2026, 11, 20, 9).toISOString() })];
  await show();
  await press(labelled('Since'));
  await press(labelled('Custom…'));
  const calendar = tree.root.findByType('calendar' as never);
  await act(async () => { (calendar.props as { onChange: (range: unknown) => void }).onChange({ from: new Date(2026, 11, 4), to: new Date(2026, 11, 6) }); });
  expect(all('inbox-row')).toHaveLength(1);
  expect(all('inbox-row')[0]!.props.accessibilityLabel).toContain('Session 1');
});

test('a filter reads older pages by itself, and says loading instead of no match', async () => {
  rows = [note('1')];
  hasNextPage = true;
  await show();
  expect(asked).toEqual([]);
  await act(async () => useInboxViewStore.getState().setView({ ...useInboxViewStore.getState().view, filters: { ...useInboxViewStore.getState().view.filters, types: ['question'] } }));
  expect(asked.length).toBeGreaterThan(0);
  expect(tree.root.findAllByType('loading' as never)).toHaveLength(1);
  older = [[note('9', { kind: 'question' })]];
  hasNextPage = false;
  await act(async () => tree.update(<InboxPage />));
  expect(all('inbox-row')).toHaveLength(1);
});

test('empty, no match and failed say so', async () => {
  await show();
  expect(text()).toContain('Nothing here yet');
  rows = [note('1')];
  await act(async () => useInboxViewStore.getState().setView({ ...useInboxViewStore.getState().view, filters: { ...useInboxViewStore.getState().view.filters, types: ['question'] } }));
  expect(text()).toContain('Nothing matches these filters');
  failed = true;
  await act(async () => tree.update(<InboxPage />));
  expect(text()).toContain('Unable to load your inbox.');
});

test('the inbox polls only while the page is in front', async () => {
  await show();
  expect(inboxOptions.at(-1)).toMatchObject({ userId: 'synthetic-user', poll: true });
  await act(async () => tree.unmount());
  focused = false;
  await show();
  expect(inboxOptions.at(-1)).toMatchObject({ userId: 'synthetic-user', poll: false });
});

test('a double tap on Mark all as read sends one request', async () => {
  let calls = 0;
  let done = noop;
  markAll = () => new Promise<void>((resolve) => { calls += 1; done = resolve; });
  rows = [note('1', { read: false })];
  await show();
  const button = labelled('Mark all as read');
  await act(async () => { button.props.onPress(); button.props.onPress(); });
  expect(calls).toBe(1);
  expect(labelled('Mark all as read').props.disabled).toBe(true);
  await act(async () => done());
  expect(labelled('Mark all as read').props.disabled).toBe(false);
});
