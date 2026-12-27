import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create } from 'react-test-renderer';
import { readFileSync } from 'node:fs';

// The project drawer re-renders on every open, close and poll. Its session
// rows, the children blocks and Previous chats must not re-render with it
// unless their own inputs changed. Real: the drawer, its rows, the list logic
// and the stores. Every other import is a stub.

const files = ['ProjectLeftDrawer.tsx', 'DrawerSessionRows.tsx'];
const source = files.map((file) => readFileSync(`${import.meta.dir}/${file}`, 'utf8')).join('\n');
const host = (name: string) => ({ children, ...props }: any) => React.createElement(name, props, children);
const Empty = () => null;

const renders = { mark: 0, children: 0 };
let childrenProps: any[] = [];
let navPills: any[] = [];
// The IAM leaves the caller holds; null = every leaf (a project manager).
let held: string[] | null = null;
let appCount = 0;
// The project stores a Drive (`useFeatureFlag(id, 'artifacts')`).
let artifactsAvailable = false;
let paged: Record<string, any> = {};
/** The options of each list's latest read, by its starter or view. */
const pagedOptions: Record<string, any> = {};
// iOS with the native context menu: `useSessionContextMenu` answers a menu.
let nativeMenuOn = false;
const nativeActions = [{ id: 'rename', title: 'Rename', section: 0 }];
// The same actions as named screen-reader actions (`useSessionContextMenu`).
const a11yActions = [{ name: 'rename', label: 'Rename' }];
const ranA11y: string[] = [];
const VirtualList = (props: any) => {
  // A virtualised list renders each cell as a PureComponent: a cell re-renders
  // only when its item or `renderItem` changes.
  return React.createElement(
    'List',
    null,
    props.ListHeaderComponent,
    props.data.map((item: any) =>
      React.createElement(Cell, { key: props.keyExtractor(item), item, renderItem: props.renderItem })
    ),
    props.ListFooterComponent
  );
};
const Cell = React.memo(({ item, renderItem }: any) => renderItem({ item }));
const fakes: Record<string, Record<string, unknown>> = {
  'react-native': { View: host('View'), Pressable: host('Pressable'), RefreshControl: Empty, StyleSheet: { absoluteFill: {} } },
  'react-native-reanimated': {
    default: { FlatList: VirtualList, View: host('View') },
    Extrapolation: { CLAMP: 'clamp' },
    interpolate: () => 0,
    useAnimatedReaction: () => {},
    useAnimatedScrollHandler: () => () => {},
    useAnimatedStyle: () => ({}),
    useSharedValue: (value: unknown) => ({ value }),
  },
  'react-native-drawer-layout': { useDrawerProgress: () => ({ value: 1 }) },
  'expo-router': { useIsFocused: () => true },
  'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
  nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
  '@/components/ui/text': { Text: host('Text') },
  '@/components/ui/button': { Button: host('Button') },
  '@/components/kortix/kortix-loader': { KortixLoader: host('Loader') },
  './DrawerNavRows': { NavPill: (props: any) => { navPills.push(props); return null; } },
  '@/components/session/SessionStatusMark': { SessionStatusMark: () => { renders.mark++; return null; } },
  '@/components/session/SessionTreeParts': {
    SessionChildren: (props: any) => { renders.children++; childrenProps.push(props); return null; },
  },
  '@/lib/projects/hooks': {
    useProject: () => ({ data: { name: 'Project', account_id: 'a-1' } }),
    useAccounts: () => ({ data: [] }),
    // The Pinned query is keyed by its view, the three sections by their
    // starter. A test that sets no Pinned page gets an empty one.
    useProjectSessionsPaged: (_: string, options: { startedBy?: string; view?: string }) => {
      pagedOptions[options.view ?? options.startedBy ?? ''] = options;
      return paged[options.view ?? options.startedBy ?? ''] ?? page([]);
    },
  },
  '@kortix/sdk/react': {
    useCans: (_: unknown, actions: string[]) =>
      Object.fromEntries(actions.map((a) => [a, { allowed: held === null || held.includes(a), isLoading: false }])),
    useProjectApps: () => ({ data: Array.from({ length: appCount }) }),
    useFeatureFlag: (_: string, key: string) => ({ enabled: key === 'artifacts' && artifactsAvailable, isLoading: false }),
  },
  '@/contexts': { useAuthContext: () => ({ user: { id: 'me' } }) },
  '@/hooks/useProfileEditor': { useProfileEditor: () => profile },
  '@/hooks/useActivePlanName': { useActivePlanName: () => null },
  '@/components/session/use-refetch-on-open': { useRefetchOnOpen: () => {} },
  '@/lib/utils/index': { cn: (...classes: unknown[]) => classes.filter(Boolean).join(' ') },
  '@/lib/utils/theme': {
    THEME: { light: { mutedForeground: 'm', foreground: 'f', chromeBackground: 'c' }, dark: { mutedForeground: 'm', foreground: 'f', chromeBackground: 'c' } },
    withAlpha: (color: string) => color,
  },
  '@/lib/ui/font-scale': { BUTTON_LABEL_MAX_FONT_SCALE: { sm: 1, lg: 1 }, maxFontScaleForBox: () => 1 },
  '@/lib/haptics': { haptics: { tap() {}, selection() {} } },
  '@/modules/kortix-context-menu': { NativeContextMenu: host('NativeContextMenu') },
  '@/components/session/use-session-actions': {
    useSessionContextMenu: () =>
      nativeMenuOn
        ? {
            actions: nativeActions,
            onPressAction() {},
            accessibilityActions: a11yActions,
            runAccessibilityAction: (name: string) => {
              ranA11y.push(name);
              return true;
            },
          }
        : null,
  },
};
const profile = { avatarUrl: null, displayName: 'Me' };
const real = new Set([
  'react',
  '@kortix/sdk',
  './DrawerSessionRows',
  '@/lib/session/session-list',
  '@/lib/session/session-tree',
  '@/lib/session/session-pages',
  '@/lib/session/project-stack',
  '@/lib/session/nav-access',
  '@/stores/session-tree-store',
  '@kortix/shared/session/session-starter',
  '@/components/session/SessionSubsessionTree',
]);
const named = new Map<string, Set<string>>();
for (const [, names, name] of source.matchAll(/import\s+(?:\w+\s*,\s*)?\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/gs)) {
  const set = named.get(name) ?? new Set<string>();
  for (const item of names.split(',')) {
    const key = item.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0];
    if (key) set.add(key);
  }
  named.set(name, set);
}
for (const [name, keys] of named) {
  if (real.has(name)) continue;
  const values: Record<string, unknown> = { ...fakes[name] };
  for (const key of keys) if (!(key in values)) values[key] = Empty;
  mock.module(name, () => values);
}
// The drawer's Pinned title and SessionSubsessionTree (real): the key, or the plural default.
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, o?: any) => o?.defaultValue_other ?? key }) }));

let Drawer: typeof import('./ProjectLeftDrawer');
beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Drawer = await import('./ProjectLeftDrawer');
});

const page = (sessions: any[]) => ({
  sessions,
  isPending: false,
  isError: false,
  hasNextPage: false,
  isFetchingNextPage: false,
  // react-query's answer: the query after the read (here, no more pages).
  fetchNextPage: async () => ({ data: { pages: [] }, hasNextPage: false, isError: false }),
  refetch: async () => {},
});
const at = new Date().toISOString();
const row = (id: string, extra: Record<string, unknown> = {}) => ({ session_id: id, name: id, updated_at: at, ...extra });

let tree: any;
beforeEach(() => {
  renders.mark = renders.children = 0;
  childrenProps = [];
  navPills = [];
  held = null;
  appCount = 0;
  artifactsAvailable = false;
  nativeMenuOn = false;
  // `p-1` is expanded below: its children block shows.
  paged = {
    me: page([row('s-1'), row('s-2'), row('p-1', { child_count: 2 })]),
    others: page([row('o-1', { initiator: { type: 'member', id: 'u-2', label: 'Ana' } })]),
    automated: page([]),
    pinned: page([]),
  };
});
afterEach(async () => {
  if (tree) await act(async () => tree.unmount());
  tree = undefined;
});

// Every call the drawer makes, in order: `close`, then the navigation.
const calls: string[] = [];
const navigated: unknown[][] = [];
const handlers = {
  onNewSession() {
    calls.push('new-session');
  },
  onOpenProjectSession(session: { session_id: string }) {
    calls.push(`session:${session.session_id}`);
  },
  onOpenSubsession() {},
  onNavigateRoute(...args: unknown[]) {
    navigated.push(args);
    calls.push(`route:${String(args[0])}`);
  },
  onOpenPage(pageId: string) {
    calls.push(`page:${pageId}`);
  },
  onSessionActions() {},
  onOpenSwitcher() {},
  onClose() {
    calls.push('close');
  },
};

describe('ProjectLeftDrawer renders', () => {
  test('iOS: the native context menu owns a row long press; elsewhere the row opens the sheet', async () => {
    const props = { projectId: 'proj', ...handlers, open: true };
    const rowFor = (id: string) =>
      tree.root.find((node: any) => node.type === 'Pressable' && String(node.props.accessibilityLabel).startsWith(`${id}, `));
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, props));
    });
    expect(typeof rowFor('s-1').props.onLongPress).toBe('function');
    expect(tree.root.findAll((node: any) => node.type === 'NativeContextMenu')).toHaveLength(0);
    await act(async () => tree.unmount());

    nativeMenuOn = true;
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, props));
    });
    expect(rowFor('s-1').props.onLongPress).toBeUndefined();
    // The tap still opens the session (its navigation waits a frame).
    const realRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = ((callback: () => void) => {
      callback();
      return 0;
    }) as typeof requestAnimationFrame;
    calls.length = 0;
    try {
      await act(async () => rowFor('s-1').props.onPress());
    } finally {
      globalThis.requestAnimationFrame = realRaf;
    }
    expect(calls).toContain('session:s-1');
    const menus = tree.root.findAll((node: any) => node.type === 'NativeContextMenu');
    expect(menus.length).toBeGreaterThan(0);
    expect(menus[0].props.actions).toBe(nativeActions);
    expect(menus[0].props.previewCornerRadius).toBe(12);
    // VoiceOver cannot long-press the menu open: its actions are the row's
    // named actions, and a double tap (`activate`) still opens the session.
    const s1 = rowFor('s-1');
    expect(s1.props.accessibilityActions).toEqual([{ name: 'activate' }, ...a11yActions]);
    expect(s1.props.accessibilityHint).toBeUndefined();
    ranA11y.length = 0;
    await act(async () => s1.props.onAccessibilityAction({ nativeEvent: { actionName: 'rename' } }));
    expect(ranA11y).toEqual(['rename']);
  });

  test('opening and closing re-renders no session row and no Previous chats', async () => {
    const { useSessionTreeStore, parentKey, sectionKey } = await import('@/stores/session-tree-store');
    useSessionTreeStore.getState().setChoice(parentKey('proj', 'p-1'), true);
    useSessionTreeStore.getState().setChoice(sectionKey('proj', 'shared'), true);
    const props = { projectId: 'proj', ...handlers, open: false };
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, props));
    });
    // 3 own rows + 1 shared row, one status mark each.
    expect(renders.mark).toBe(4);
    expect(renders.children).toBe(1);
    expect(childrenProps.at(-1).showLoader).toBe(false);
    const before = { ...renders };
    await act(async () => tree.update(React.createElement(Drawer.ProjectLeftDrawer, { ...props, open: true })));
    expect(renders.mark).toBe(before.mark);
    // The children block's loader follows `open`.
    expect(childrenProps.at(-1).showLoader).toBe(true);
    await act(async () => tree.update(React.createElement(Drawer.ProjectLeftDrawer, { ...props, open: false })));
    expect(renders.mark).toBe(before.mark);
    expect(childrenProps.at(-1).showLoader).toBe(false);
  });

  test('the open starts the slide first: the poll and the side reads switch on one frame later', async () => {
    const frames: Array<() => void> = [];
    const realRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = ((callback: () => void) => {
      frames.push(callback);
      return frames.length;
    }) as typeof requestAnimationFrame;
    try {
      const props = { projectId: 'proj', ...handlers, open: false };
      await act(async () => {
        tree = create(React.createElement(Drawer.ProjectLeftDrawer, props));
      });
      expect(pagedOptions.me.poll).toBe(false);
      expect(pagedOptions.others.enabled).toBe(false);
      await act(async () => tree.update(React.createElement(Drawer.ProjectLeftDrawer, { ...props, open: true })));
      // The opening commit only starts the slide: the queries do not change yet.
      expect(pagedOptions.me.poll).toBe(false);
      expect(pagedOptions.others.enabled).toBe(false);
      await act(async () => frames.splice(0).forEach((frame) => frame()));
      expect(pagedOptions.me.poll).toBe(true);
      expect(pagedOptions.others.enabled).toBe(true);
      expect(pagedOptions.automated.enabled).toBe(true);
      // A close stops the poll in the closing commit; the side reads stay loaded.
      await act(async () => tree.update(React.createElement(Drawer.ProjectLeftDrawer, { ...props, open: false })));
      expect(pagedOptions.me.poll).toBe(false);
      expect(pagedOptions.others.enabled).toBe(true);
    } finally {
      globalThis.requestAnimationFrame = realRaf;
    }
  });

  test('a new session on screen re-renders only the rows it touches', async () => {
    const props = { projectId: 'proj', ...handlers, open: true, activeProjectSessionId: null as string | null };
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, props));
    });
    const before = renders.mark;
    await act(async () =>
      tree.update(React.createElement(Drawer.ProjectLeftDrawer, { ...props, activeProjectSessionId: 's-2', activeRuntimeSessionId: 'rt-2' }))
    );
    // Only the newly highlighted row.
    expect(renders.mark - before).toBe(1);
    const rowLabels = tree.root
      .findAll((node: any) => node.type === 'Pressable' && node.props.accessibilityState?.selected === true)
      .map((node: any) => node.props.accessibilityLabel);
    expect(rowLabels).toHaveLength(1);
    expect(rowLabels[0]).toStartWith('s-2, ');
  });

  test('the open sub-session stays highlighted when it is past the 5-row cap', async () => {
    // Root `rt-root` with 8 sub-sessions, newest first: child-0 … child-7.
    const runtime = [
      { id: 'rt-root', parent_id: null, updated_at: 100 },
      ...Array.from({ length: 8 }, (_, index) => ({ id: `child-${index}`, parent_id: 'rt-root', title: `Child ${index}`, updated_at: 90 - index })),
    ];
    paged.me = page([row('s-9', { runtime_session_id: 'rt-root', runtime_sessions: runtime })]);
    await act(async () => {
      tree = create(
        React.createElement(Drawer.ProjectLeftDrawer, {
          projectId: 'proj',
          ...handlers,
          open: true,
          activeProjectSessionId: 's-9',
          activeRuntimeSessionId: 'child-6',
        })
      );
    });
    const selected = tree.root
      .findAll((node: any) => node.type === 'Pressable' && node.props.accessibilityState?.selected === true)
      .map((node: any) => node.props.accessibilityLabel);
    expect(selected).toHaveLength(1);
    expect(selected[0]).toStartWith('Child 6, sub-session of ');
  });

  test('the nav pills are Search, Files, Library and Review: Notifications is the home bell', async () => {
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, { projectId: 'proj', ...handlers, open: true }));
    });
    expect([...new Set(navPills.map((props) => props.label))]).toEqual(['Search', 'Files', 'library.title', 'Review']);
  });

  test('a plain member sees neither Review nor Library; an existing App brings Library back', async () => {
    held = ['project.review.read'];
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, { projectId: 'proj', ...handlers, open: true }));
    });
    expect([...new Set(navPills.map((props) => props.label))]).toEqual(['Search', 'Files']);
    appCount = 1;
    navPills = [];
    await act(async () => {
      tree.unmount();
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, { projectId: 'proj', ...handlers, open: true }));
    });
    expect([...new Set(navPills.map((props) => props.label))]).toEqual(['Search', 'Files', 'library.title']);
  });

  test('Library follows Files when the project stores a Drive and the caller may read artifacts', async () => {
    artifactsAvailable = true;
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, { projectId: 'proj', ...handlers, open: true }));
    });
    expect([...new Set(navPills.map((props) => props.label))]).toEqual(['Search', 'Files', 'library.title', 'Review']);
  });

  test('no Drive, or no read leaf, and no App hides Library', async () => {
    held = ['project.review.read'];
    artifactsAvailable = true;
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, { projectId: 'proj', ...handlers, open: true }));
    });
    expect(navPills.map((props) => props.label)).not.toContain('library.title');
    held = ['project.artifact.read'];
    artifactsAvailable = false;
    navPills = [];
    await act(async () => {
      tree.unmount();
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, { projectId: 'proj', ...handlers, open: true }));
    });
    expect(navPills.map((props) => props.label)).not.toContain('library.title');
  });

});

// The drawer library starts its close in a layout effect of the commit that
// sets `open` to false. A navigation in the same tick put the new page's mount
// into that commit, and the drawer stayed open until the page had rendered.
// The navigation now waits one frame: the close commits alone first.
describe('ProjectLeftDrawer closes before it navigates', () => {
  let frames: Array<() => void> = [];
  let realRaf: typeof requestAnimationFrame;
  beforeEach(() => {
    calls.length = 0;
    navigated.length = 0;
    frames = [];
    realRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = ((callback: () => void) => {
      frames.push(callback);
      return frames.length;
    }) as typeof requestAnimationFrame;
  });
  afterEach(() => {
    globalThis.requestAnimationFrame = realRaf;
  });
  const flushFrame = () => {
    const pending = frames;
    frames = [];
    for (const callback of pending) callback();
  };
  const press = async (label: string) => {
    const pill = navPills.filter((props) => props.label === label).at(-1);
    if (!pill) throw new Error(`no ${label} pill`);
    await act(async () => pill.onPress());
  };
  const mount = async () => {
    artifactsAvailable = true;
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, { projectId: 'proj', ...handlers, open: true }));
    });
  };

  test.each([
    ['Files', 'route:files'],
    ['library.title', 'route:artifacts'],
    ['Search', 'route:sessions'],
    ['Review', 'page:page:review'],
  ])('%s: the close lands in a frame of its own, the navigation in the next', async (label, move) => {
    await mount();
    await press(label);
    expect(calls).toEqual(['close']);
    flushFrame();
    expect(calls).toEqual(['close', move]);
  });

  test('a second tap before the drawer has closed navigates once', async () => {
    await mount();
    await press('Files');
    await press('Review');
    flushFrame();
    expect(calls).toEqual(['close', 'route:files']);
  });

  const sessionRow = (id: string) =>
    tree.root.find(
      (node: any) => node.type === 'Pressable' && String(node.props.accessibilityLabel).startsWith(`${id}, `)
    );

  test('a session row closes first and opens on the next frame', async () => {
    await mount();
    await act(async () => sessionRow('s-1').props.onPress());
    expect(calls).toEqual(['close']);
    flushFrame();
    expect(calls).toEqual(['close', 'session:s-1']);
  });

  test('mixed taps before the drawer has closed open only the first: a row, a pill, another row', async () => {
    await mount();
    await act(async () => sessionRow('s-1').props.onPress());
    await press('Files');
    await act(async () => sessionRow('s-2').props.onPress());
    flushFrame();
    expect(calls).toEqual(['close', 'session:s-1']);
  });
});

// KRTX-1727: the server drops rows the viewer may not see after a bounded
// scan, so a page can come back empty with a cursor. That is not an empty list.
describe('ProjectLeftDrawer past page one', () => {
  const textOf = (node: any): string =>
    (node.children ?? []).map((child: any) => (typeof child === 'string' ? child : textOf(child))).join('');
  const emptyFlower = () =>
    tree.root.findAll((node: any) => typeof node.type === 'string' && node.props.accessibilityLabel === 'No sessions yet');
  const header = (title: string) =>
    tree.root.findAll((node: any) => node.type === 'Pressable' && String(node.props.accessibilityLabel).startsWith(`${title}, `));
  const buttons = (label: string) => tree.root.findAll((node: any) => node.type === 'Button' && textOf(node) === label);
  const mount = async () => {
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, { projectId: 'proj', ...handlers, open: true }));
    });
  };

  test('Shared with no row has no header, also with a next page', async () => {
    paged.others = { ...page([]), hasNextPage: true };
    await mount();
    expect(header('Shared')).toHaveLength(0);
    expect(buttons('Show more')).toHaveLength(0);
  });

  test('Automated shows its header only while it has a row', async () => {
    paged.automated = { ...page([]), hasNextPage: true };
    await mount();
    expect(header('Automated')).toHaveLength(0);
    await act(async () => tree.unmount());
    paged.automated = page([row('a-1', { initiator: { type: 'trigger', id: 't', label: 'nightly' } })]);
    await mount();
    expect(header('Automated')).toHaveLength(1);
  });

  // The reported bug: Pinned showed its header and a Show more over no row,
  // and the press loaded pages whose rows the section drops.
  test('Pinned with no shown row has no header and no Show more, also with a next page', async () => {
    paged.pinned = { ...page([row('x-1')]), hasNextPage: true };
    await mount();
    expect(tree.root.findAll((node: any) => node.type === 'Pressable' && String(node.props.accessibilityLabel).startsWith('sessions.pinnedSection'))).toHaveLength(0);
    expect(buttons('Show more')).toHaveLength(0);
  });

  test('a Pinned Show more reads past pages it does not show until a pinned row arrives', async () => {
    const answers = [
      { rows: [row('x-2')], next: true },
      { rows: [row('pin-2', { pinned_at: at, archived_at: null })], next: true },
      { rows: [row('pin-3', { pinned_at: at, archived_at: null })], next: false },
    ];
    let reads = 0;
    const pages: any[] = [{ items: [row('pin-1', { pinned_at: at, archived_at: null })], next_cursor: 'c' }];
    const fetchNextPage = async () => {
      const answer = answers[reads++]!;
      pages.push({ items: answer.rows, next_cursor: answer.next ? 'c' : null });
      return { data: { pages: [...pages] }, hasNextPage: answer.next, isError: false };
    };
    paged.pinned = { ...page([row('pin-1', { pinned_at: at, archived_at: null })]), hasNextPage: true, fetchNextPage };
    await mount();
    expect(buttons('Show more')).toHaveLength(1);
    await act(async () => buttons('Show more')[0].props.onPress());
    expect(reads).toBe(2);
  });

  test('Shared with no row and no next page has no header', async () => {
    paged.others = page([]);
    await mount();
    expect(header('Shared')).toHaveLength(0);
  });

  test('no row anywhere but a next page: Show more, never "No sessions yet"', async () => {
    let fetched = 0;
    paged = {
      me: { ...page([]), hasNextPage: true, fetchNextPage: async () => void fetched++ },
      others: page([]),
      automated: page([]),
    };
    await mount();
    expect(emptyFlower()).toHaveLength(0);
    expect(buttons('Show more')).toHaveLength(1);
    await act(async () => buttons('Show more')[0].props.onPress());
    expect(fetched).toBe(1);
  });

  // The render between two scan pages: no page fetch runs, the scan is not over.
  test('while the list reads past empty pages on its own: a loader, no button', async () => {
    paged = {
      me: { ...page([]), hasNextPage: true, isScanning: true, isFetchingNextPage: false },
      others: page([]),
      automated: page([]),
    };
    await mount();
    expect(emptyFlower()).toHaveLength(0);
    expect(buttons('Show more')).toHaveLength(0);
    expect(tree.root.findAll((node: any) => node.type === 'Loader').length).toBeGreaterThan(0);
  });

  test('a Shared Show more reads past a page of rows an earlier section already shows', async () => {
    const answers = [
      { rows: [row('s-1')], next: true },
      { rows: [row('o-2')], next: true },
      { rows: [row('o-3')], next: false },
    ];
    let reads = 0;
    const pages: any[] = [{ items: [row('o-1')], next_cursor: 'c' }];
    const fetchNextPage = async () => {
      const answer = answers[reads++]!;
      pages.push({ items: answer.rows, next_cursor: answer.next ? 'c' : null });
      return { data: { pages: [...pages] }, hasNextPage: answer.next, isError: false };
    };
    const { useSessionTreeStore, sectionKey } = await import('@/stores/session-tree-store');
    useSessionTreeStore.getState().setChoice(sectionKey('proj', 'shared'), true);
    paged.others = { ...page([row('o-1')]), hasNextPage: true, fetchNextPage };
    await mount();
    await act(async () => buttons('Show more')[0].props.onPress());
    expect(reads).toBe(2);
  });

  test('Shared whose loaded rows all show earlier reads its next page on its own', async () => {
    let reads = 0;
    const fetchNextPage = async () => {
      reads++;
      return { data: { pages: [{ items: [row('s-1')], next_cursor: 'c' }, { items: [row('o-9')], next_cursor: null }] }, hasNextPage: false, isError: false };
    };
    paged.others = { ...page([row('s-1')]), hasNextPage: true, fetchNextPage };
    await mount();
    expect(reads).toBe(1);
  });

  test('no own row: the flower waits while Shared reads past empty pages', async () => {
    paged = { me: page([]), others: { ...page([]), hasNextPage: true, isScanning: true }, automated: page([]), pinned: page([]) };
    await mount();
    expect(emptyFlower()).toHaveLength(0);
    // The scan ends with no row: the flower shows.
    await act(async () => tree.unmount());
    paged.others = page([]);
    await mount();
    expect(emptyFlower()).toHaveLength(1);
    // A scan paused offline does not hold it.
    await act(async () => tree.unmount());
    paged.others = { ...page([]), hasNextPage: true, isScanning: true, fetchStatus: 'paused' };
    await mount();
    expect(emptyFlower()).toHaveLength(1);
  });

  test('no own row: an Automated first read paused offline does not hold the flower', async () => {
    paged = { me: page([]), others: page([]), automated: { ...page([]), isPending: true, fetchStatus: 'paused' }, pinned: page([]) };
    await mount();
    expect(emptyFlower()).toHaveLength(1);
  });

  test('no own row: the flower waits for Automated to answer, then gives way to its header', async () => {
    paged = { me: page([]), others: page([]), automated: { ...page([]), isPending: true }, pinned: page([]) };
    await mount();
    expect(emptyFlower()).toHaveLength(0);
    await act(async () => tree.unmount());
    paged.automated = page([row('a-1')]);
    await mount();
    expect(emptyFlower()).toHaveLength(0);
    expect(header('Automated')).toHaveLength(1);
  });

  test('a second Show more press while a read runs starts no second read', async () => {
    let reads = 0;
    let release: () => void = () => {};
    const fetchNextPage = () => {
      reads++;
      return new Promise<any>((resolve) => {
        release = () => resolve({ data: { pages: [{ items: [row('o-1'), row('o-2')], next_cursor: null }] }, hasNextPage: false, isError: false });
      });
    };
    const { useSessionTreeStore, sectionKey } = await import('@/stores/session-tree-store');
    useSessionTreeStore.getState().setChoice(sectionKey('proj', 'shared'), true);
    paged.others = { ...page([row('o-1')]), hasNextPage: true, fetchNextPage };
    await mount();
    const press = buttons('Show more')[0].props.onPress;
    await act(async () => press());
    expect(buttons('Loading…')).toHaveLength(1);
    await act(async () => press());
    expect(reads).toBe(1);
    await act(async () => release());
  });

  test('Shared while its next page loads: its row reads Loading…, not Show more', async () => {
    const { useSessionTreeStore, sectionKey } = await import('@/stores/session-tree-store');
    useSessionTreeStore.getState().setChoice(sectionKey('proj', 'shared'), true);
    paged.others = { ...page([row('o-1')]), hasNextPage: true, isFetchingNextPage: true };
    await mount();
    expect(buttons('Show more')).toHaveLength(0);
    expect(buttons('Loading…')).toHaveLength(1);
    expect(buttons('Loading…')[0].props.disabled).toBe(true);
  });

  // COR-146: a failed own list is an error with a retry, also while Shared
  // has a next page. Shared and Automated never decide that verdict.
  test('the own list failed and Shared has a next page: the error and Try again', async () => {
    paged = {
      me: { ...page([]), isError: true },
      others: { ...page([]), hasNextPage: true },
      automated: page([]),
    };
    await mount();
    const texts = tree.root.findAll((node: any) => node.type === 'Text').map(textOf);
    expect(texts).toContain("Couldn't load sessions");
    expect(buttons('Try again')).toHaveLength(1);
    expect(emptyFlower()).toHaveLength(0);
  });

  test('no row anywhere, and only Shared has a next page: the empty flower, no Shared header, no error', async () => {
    paged = {
      me: page([]),
      others: { ...page([]), hasNextPage: true },
      automated: page([]),
    };
    await mount();
    expect(emptyFlower()).toHaveLength(1);
    expect(header('Shared')).toHaveLength(0);
    expect(buttons('Try again')).toHaveLength(0);
  });

  test('no row and no next page anywhere: the empty flower as before', async () => {
    paged = { me: page([]), others: page([]), automated: page([]) };
    await mount();
    expect(emptyFlower()).toHaveLength(1);
  });

  // KRTX-2418: the viewer's pinned sessions, above the three sections.
  test('a pinned session shows once, under Pinned at the top, not again under Sessions', async () => {
    paged.pinned = page([row('s-2', { pinned_at: at, archived_at: null })]);
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, { projectId: 'proj', ...handlers, open: true }));
    });
    const labels: string[] = tree.root
      .findAll((node: any) => node.type === 'Pressable' && typeof node.props.accessibilityLabel === 'string')
      .map((node: any) => node.props.accessibilityLabel);
    const pinnedHeader = labels.indexOf('sessions.pinnedSection, collapse');
    const sessionsHeader = labels.indexOf('Sessions, collapse');
    expect(pinnedHeader).toBeGreaterThanOrEqual(0);
    expect(sessionsHeader).toBeGreaterThan(pinnedHeader);
    const s2 = labels.filter((label) => label.startsWith('s-2, '));
    expect(s2).toHaveLength(1);
    expect(labels.indexOf(s2[0])).toBe(pinnedHeader + 1);
    expect(labels.some((label) => label.startsWith('s-1, '))).toBe(true);
  });

  test('no pinned session: no Pinned header', async () => {
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, { projectId: 'proj', ...handlers, open: true }));
    });
    const labels = tree.root
      .findAll((node: any) => node.type === 'Pressable' && typeof node.props.accessibilityLabel === 'string')
      .map((node: any) => node.props.accessibilityLabel);
    expect(labels.some((label: string) => label.startsWith('sessions.pinnedSection'))).toBe(false);
  });

  // A server without the feature ignores `pinned=only` and answers the whole list.
  test('rows without a pin stamp never fill Pinned', async () => {
    paged.pinned = page([row('s-1'), row('s-2')]);
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, { projectId: 'proj', ...handlers, open: true }));
    });
    const labels = tree.root
      .findAll((node: any) => node.type === 'Pressable' && typeof node.props.accessibilityLabel === 'string')
      .map((node: any) => node.props.accessibilityLabel);
    expect(labels.some((label: string) => label.startsWith('sessions.pinnedSection'))).toBe(false);
    expect(labels.filter((label: string) => label.startsWith('s-1, '))).toHaveLength(1);
  });
});

// KRTX-5918: Slack-started sessions stay out of the sidebar, with no control
// to bring them back. A linked sender's session is the member's own row; an
// unlinked one is the channel's, among the automated rows.
describe('Slack-started sessions in the sidebar (KRTX-5918)', () => {
  const linked = (id: string, extra: Record<string, unknown> = {}) => row(id, { metadata: { source: 'slack' }, ...extra });
  const channel = (id: string) => row(id, { initiator: { type: 'channel', id: 'slack', label: 'Slack' } });
  const scheduled = (id: string) => row(id, { initiator: { type: 'trigger', id: 'nightly', label: 'nightly' } });
  const labels = (): string[] =>
    tree.root.findAll((node: any) => node.type === 'Pressable').map((node: any) => String(node.props.accessibilityLabel));
  const shows = (id: string) => labels().some((label) => label.startsWith(`${id}, `));
  const texts = (): string[] =>
    tree.root.findAll((node: any) => node.type === 'Text').map((node: any) => (node.children ?? []).join(''));
  const showMore = () =>
    tree.root.findAll((node: any) => node.type === 'Button' && node.findAll((n: any) => n.type === 'Text' && n.children[0] === 'Show more').length > 0);
  const mount = async (projectId: string, extra: Record<string, unknown> = {}) => {
    const { useSessionTreeStore, sectionKey } = await import('@/stores/session-tree-store');
    for (const section of ['shared', 'automated'] as const) useSessionTreeStore.getState().setChoice(sectionKey(projectId, section), true);
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, { projectId, ...handlers, open: true, ...extra }));
    });
  };

  test('in-app and automated rows show, Slack rows do not, and no control mentions Slack, also after a restart', async () => {
    paged.me = page([row('in-app'), linked('slack-mine')]);
    paged.others = page([row('teammate'), linked('slack-shared')]);
    paged.automated = page([channel('slack-channel'), scheduled('nightly-run')]);
    const needsYouBySession = new Map([['slack-mine', { newestAt: 1 }]]);
    for (let start = 0; start < 2; start++) {
      await mount('slack-hidden', { needsYouBySession });
      expect(['in-app', 'teammate', 'nightly-run'].filter(shows)).toEqual(['in-app', 'teammate', 'nightly-run']);
      expect(['slack-mine', 'slack-shared', 'slack-channel'].filter(shows)).toEqual([]);
      expect([...labels(), ...texts()].filter((label) => /slack/i.test(label))).toEqual([]);
      expect(tree.root.findAll((node: any) => node.type === 'Switch')).toHaveLength(0);
      if (start === 0) await act(async () => tree.unmount());
    }
  });

  test('a Slack session the viewer pinned stays under Pinned', async () => {
    paged.me = page([row('in-app'), linked('slack-pinned')]);
    paged.pinned = page([linked('slack-pinned', { pinned_at: at, archived_at: null })]);
    await mount('slack-pinned');
    expect(labels().filter((label) => label.startsWith('slack-pinned, '))).toHaveLength(1);
  });

  test.each([
    ['others', 'Shared', () => row('older')],
    ['automated', 'Automated', () => scheduled('older')],
  ] as const)('%s: Slack-only pages keep Show more until an older row is reached', async (list, title, older) => {
    const pages: any[] = [{ items: [linked('slack-0')], next_cursor: 'c' }];
    let reads = 0;
    const projectId = `slack-pages-${list}`;
    const fetchNextPage = async () => {
      reads++;
      // The drawer's own bounded read is 5 pages; the older row is on the 6th.
      const last = reads === 6;
      pages.push({ items: [last ? older() : linked(`slack-${reads}`)], next_cursor: last ? null : 'c' });
      paged[list] = { ...paged[list], sessions: pages.flatMap((p) => p.items), hasNextPage: !last };
      return { data: { pages: [...pages] }, hasNextPage: !last, isError: false };
    };
    paged = { me: page([]), others: page([]), automated: page([]), pinned: page([]) };
    paged[list] = { ...page(pages[0].items), hasNextPage: true, fetchNextPage };
    await mount(projectId);
    expect(reads).toBe(5);
    expect(labels()).toContain(`${title}, collapse`);
    expect(tree.root.findAll((node: any) => node.props.accessibilityLabel === 'No sessions yet')).toHaveLength(0);
    await act(async () => showMore()[0].props.onPress());
    expect(reads).toBe(6);
    expect(shows('older')).toBe(true);
    expect(showMore()).toHaveLength(0);
  });

  test('Sessions collapsed over a Slack-only page keeps its header, so it can open again', async () => {
    const { useSessionTreeStore, sectionKey } = await import('@/stores/session-tree-store');
    useSessionTreeStore.getState().setChoice(sectionKey('slack-collapsed', 'sessions'), false);
    paged.me = { ...page([linked('slack-1')]), hasNextPage: true };
    await mount('slack-collapsed');
    expect(labels()).toContain('Sessions, expand');
    expect(shows('slack-1')).toBe(false);
  });

  test('only Slack sessions and no next page: the empty sidebar, no bare section header', async () => {
    paged = { me: page([linked('slack-1')]), others: page([]), automated: page([channel('slack-2')]), pinned: page([]) };
    await mount('slack-only');
    expect(labels().filter((label) => /, (collapse|expand)$/.test(label))).toEqual([]);
    expect(tree.root.findAll((node: any) => typeof node.type === 'string' && node.props.accessibilityLabel === 'No sessions yet')).toHaveLength(1);
  });
});
