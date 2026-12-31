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
let botsRenders: any[] = [];
let markProps: any[] = [];
let selectionHaptics = 0;
// The IAM leaves the caller holds; null = every leaf (a project manager).
let held: string[] | null = null;
let appCount = 0;
// Feature flags toggled per test (`artifacts`, `goals`, `kortix_v2_ux`).
let artifactsAvailable = false;
let goalsAvailable = false;
let botsAvailable = false;
let accentTint = {
  id: 'default',
  isCustom: false,
  ctaFill: 'p',
  ctaOnFill: '#ffffff',
  bubbleFill: 'b',
  bubbleText: 't',
  selection: 's',
  swatch: 'sw',
};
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
  'react-native': { View: host('View'), Pressable: host('Pressable'), RefreshControl: Empty, StyleSheet: { absoluteFill: {} }, Platform: { OS: 'ios' } },
  'react-native-reanimated': {
    default: { FlatList: VirtualList, View: host('AnimatedView') },
    Extrapolation: { CLAMP: 'clamp' },
    FadeIn: { duration: () => ({ __fadeIn: true }) },
    interpolate: () => 0,
    useAnimatedReaction: () => {},
    useAnimatedScrollHandler: () => () => {},
    useAnimatedStyle: () => ({}),
    useReducedMotion: () => false,
    useSharedValue: (value: unknown) => ({ value }),
  },
  'react-native-drawer-layout': { useDrawerProgress: () => ({ value: 1 }) },
  'expo-router': { useIsFocused: () => true },
  'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
  nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
  '@/components/ui/text': { Text: host('Text') },
  '@/components/ui/icon': { Icon: host('Icon') },
  '@/components/ui/button': { Button: host('Button') },
  '@/components/kortix/kortix-loader': { KortixLoader: host('Loader') },
  '@/components/kortix/pinned-bar': { PinnedBar: host('PinnedBar'), usePinnedBarInset: () => 0 },
  '@/components/kortix/liquid-glass': {
    GlassButtons: host('GlassButtons'),
    GlassGroup: host('GlassGroup'),
    LIQUID_GLASS_AVAILABLE: false,
    useLiquidGlassAvailable: () => false,
  },
  './DrawerNavRows': { NavPill: (props: any) => { navPills.push(props); return null; } },
  '@/components/bots/DrawerBotsSection': {
    DrawerBotsSection: (props: any) => {
      botsRenders.push(props);
      return React.createElement('DrawerBotsSection', props);
    },
  },
  '@/components/session/SessionStatusMark': {
    SessionStatusMark: (props: any) => {
      renders.mark++;
      markProps.push(props);
      return null;
    },
  },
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
    useFeatureFlag: (_: string, key: string) => ({
      enabled:
        (key === 'artifacts' && artifactsAvailable) ||
        (key === 'goals' && goalsAvailable) ||
        (key === 'kortix_v2_ux' && botsAvailable),
      isLoading: false,
    }),
  },
  '@/contexts': { useAuthContext: () => ({ user: { id: 'me' } }) },
  '@/hooks/useProfileEditor': { useProfileEditor: () => profile },
  '@/hooks/useActivePlanName': { useActivePlanName: () => null },
  '@/components/session/use-refetch-on-open': { useRefetchOnOpen: () => {} },
  '@/lib/utils/index': { cn: (...classes: unknown[]) => classes.filter(Boolean).join(' ') },
  '@/lib/utils/theme': {
    THEME: {
      light: { mutedForeground: 'm', foreground: 'f', chromeBackground: 'c', primary: 'p' },
      dark: { mutedForeground: 'm', foreground: 'f', chromeBackground: 'c', primary: 'p' },
    },
    toHexColor: (color: string) => color,
    withAlpha: (color: string) => color,
  },
  '@/lib/ui/accent-tint': { useAccentTint: () => accentTint },
  '@/lib/ui/font-scale': { BUTTON_LABEL_MAX_FONT_SCALE: { sm: 1, lg: 1 }, maxFontScaleForBox: () => 1 },
  '@/stores/tab-store': { PAGE_TABS: { 'page:files-nav': { label: 'Files' }, 'page:review': { label: 'Review' } } },
  '@/lib/haptics': { haptics: { tap() {}, selection() { selectionHaptics++; } } },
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
  '@/lib/session/next-page',
  '@/stores/session-tree-store',
  '@/stores/session-filter-store',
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
// The drawer's strings: string defaults, template defaults, or bare keys.
mock.module('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, o?: any) => {
      if (typeof o === 'string') return o;
      if (o && typeof o === 'object') {
        const template = o.defaultValue_other ?? o.defaultValue ?? key;
        return String(template).replace(/\{\{(\w+)\}\}/g, (_, k) => String(o[k] ?? ''));
      }
      return key;
    },
  }),
}));

let Drawer: typeof import('./ProjectLeftDrawer');
let TreeStore: typeof import('@/stores/session-tree-store');
beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  TreeStore = await import('@/stores/session-tree-store');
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
  TreeStore.useSessionTreeStore.getState().reset();
  renders.mark = renders.children = 0;
  childrenProps = [];
  navPills = [];
  botsRenders = [];
  markProps = [];
  selectionHaptics = 0;
  held = null;
  appCount = 0;
  artifactsAvailable = false;
  goalsAvailable = false;
  botsAvailable = false;
  nativeMenuOn = false;
  accentTint = {
    id: 'default',
    isCustom: false,
    ctaFill: 'p',
    ctaOnFill: '#ffffff',
    bubbleFill: 'b',
    bubbleText: 't',
    selection: 's',
    swatch: 'sw',
  };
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
  onOpenSubPage(pageId: string) {
    calls.push(`subpage:${pageId}`);
  },
  onOpenBot(bot: { bot_id: string }) {
    calls.push(`bot:${bot.bot_id}`);
  },
  onOpenSessionById(sessionId: string) {
    calls.push(`session-id:${sessionId}`);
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
    expect(menus[0].props.previewCornerRadius).toBe(14);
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

  test('the nav pills are Search, Files, Library and Review (with no Explore, Agents, Goals or Triggers), while Avatar and + New session pill sit in the bottom bar', async () => {
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, { projectId: 'proj', ...handlers, open: true }));
    });
    expect([...new Set(navPills.map((props) => props.label))]).toEqual(['Search', 'Files', 'library.title', 'Review']);
    expect(botsRenders).toHaveLength(0);

    const accountButtons = tree.root.findAll(
      (node: any) => node.type === 'Button' && node.props.accessibilityLabel === 'Account'
    );
    expect(accountButtons).toHaveLength(1);
    expect(accountButtons[0].props.size).toBe('icon-lg');

    const searchButtons = tree.root.findAll(
      (node: any) => node.type === 'Button' && node.props.accessibilityLabel === 'Search'
    );
    expect(searchButtons).toHaveLength(0);

    const newSessionButtons = tree.root.findAll(
      (node: any) => node.type === 'Button' && node.props.accessibilityLabel === 'New session'
    );
    expect(newSessionButtons).toHaveLength(1);
    expect(newSessionButtons[0].props.size).toBe('default');
    const newSessionText = newSessionButtons[0]
      .findAll((node: any) => node.type === 'Text')
      .map((node: any) => (node.children ?? []).join(''));
    expect(newSessionText).toContain('New session');
  });

  test('New session pill uses custom accent tint when configured and primaryFill on default', async () => {
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, { projectId: 'proj', ...handlers, open: true }));
    });
    let glassPills = tree.root.findAll((node: any) => node.type === 'GlassButtons' && node.props.tintColor != null);
    expect(glassPills).toHaveLength(1);
    expect(glassPills[0].props.tintColor).toBe('p');
    let newBtn = tree.root.find(
      (node: any) => node.type === 'Button' && node.props.accessibilityLabel === 'New session'
    );
    expect(newBtn.props.style).toBeUndefined();

    await act(async () => tree.unmount());
    accentTint = {
      id: 'blue',
      isCustom: true,
      ctaFill: '#2563EB',
      ctaOnFill: '#FFFFFF',
      bubbleFill: '#2563EB',
      bubbleText: '#FFFFFF',
      selection: '#2563EB',
      swatch: '#2563EB',
    };
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, { projectId: 'proj', ...handlers, open: true }));
    });
    glassPills = tree.root.findAll((node: any) => node.type === 'GlassButtons' && node.props.tintColor != null);
    expect(glassPills).toHaveLength(1);
    expect(glassPills[0].props.tintColor).toBe('#2563EB');
    newBtn = tree.root.find(
      (node: any) => node.type === 'Button' && node.props.accessibilityLabel === 'New session'
    );
    expect(newBtn.props.style).toEqual({ backgroundColor: '#2563EB' });
    const plusIcon = newBtn.find((node: any) => node.type === 'Icon');
    expect(plusIcon.props.color).toBe('#FFFFFF');
  });

  test('Needs you section is absent and waiting sessions stay visible in Sessions and Pinned with waiting indicators', async () => {
    paged.pinned = page([row('pin-wait', { pinned_at: at, archived_at: null })]);
    const needsYouBySession = new Map([
      ['s-1', { count: 1, reason: 'Waiting for approval', newestAt: 200, waitingOn: 'answer' as const }],
      ['pin-wait', { count: 2, reason: 'Needs review', newestAt: 300, waitingOn: 'review' as const }],
    ]);
    await act(async () => {
      tree = create(
        React.createElement(Drawer.ProjectLeftDrawer, {
          projectId: 'proj',
          ...handlers,
          needsYouBySession,
          open: true,
        })
      );
    });
    const pressableLabels = tree.root
      .findAll((node: any) => node.type === 'Pressable' && typeof node.props.accessibilityLabel === 'string')
      .map((node: any) => node.props.accessibilityLabel);
    // Zero Needs you section headers exist.
    expect(pressableLabels.some((label: string) => label.startsWith('Needs you'))).toBe(false);
    // Both waiting sessions remain visible in their normal sections (Pinned & Sessions).
    const s1Row = pressableLabels.find((label: string) => label.startsWith('s-1, '));
    const pinRow = pressableLabels.find((label: string) => label.startsWith('pin-wait, '));
    expect(s1Row).toContain('Waiting for approval');
    expect(pinRow).toContain('Needs review');
    // Both waiting sessions render the amber indicator dot and needs-you status mark.
    const dots = tree.root.findAll(
      (node: any) => node.type === 'View' && node.props?.testID === 'session-needs-you-dot'
    );
    expect(dots).toHaveLength(2);
    for (const dot of dots) expect(String(dot.props.className)).toContain('bg-kortix-orange');
    expect(markProps.filter((p) => p.status === 'needs-you')).toHaveLength(2);
  });

  test('Explore, workspace Agents, Goals, and Triggers are hidden in the sidebar', async () => {
    botsAvailable = true;
    goalsAvailable = true;
    await act(async () => {
      tree = create(
        React.createElement(Drawer.ProjectLeftDrawer, {
          projectId: 'proj',
          ...handlers,
          activeBotId: 'my-kortix',
          activeNavKey: 'review',
          open: true,
        })
      );
    });
    const labels = [...new Set(navPills.map((p) => p.label))];
    expect(labels).not.toContain('Explore');
    expect(labels).not.toContain('Goals');
    expect(labels).not.toContain('Triggers');
    expect(labels).toEqual(['Search', 'Files', 'library.title', 'Review']);
    expect(navPills.find((p) => p.label === 'Review')?.active).toBe(true);
    expect(botsRenders).toHaveLength(0);
  });

  test('already-loaded own rows stay visible while Shared and Automated fetch on first open', async () => {
    paged = {
      me: page([row('s-1'), row('s-2')]),
      pinned: page([]),
      others: { ...page([]), isPending: true },
      automated: { ...page([]), isPending: true },
    };
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, { projectId: 'proj', ...handlers, open: true }));
    });
    expect(tree.root.findAll((node: any) => node.type === 'Loader')).toHaveLength(0);
    expect(
      tree.root.findAll((node: any) => node.type === 'Pressable' && String(node.props.accessibilityLabel).startsWith('s-1, '))
    ).toHaveLength(1);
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

  test('unmounting before the queued navigation frame runs cancels navigation', async () => {
    await mount();
    await press('Files');
    expect(calls).toEqual(['close']);
    await act(async () => tree.unmount());
    tree = undefined;
    flushFrame();
    expect(calls).toEqual(['close']);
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

  test('the tapped page covers the old one as the drawer closes; the open session has nothing to cover', async () => {
    const { Platform } = await import('react-native');
    const os = Platform.OS;
    (Platform as { OS: string }).OS = 'android';
    const { useNextPage } = await import('@/lib/session/next-page');
    await mount();
    await press('Files');
    expect(useNextPage.getState().page).toEqual({ kind: 'page', title: 'Files' });
    useNextPage.setState({ page: null });
    await act(async () => tree.unmount());
    await act(async () => {
      tree = create(React.createElement(Drawer.ProjectLeftDrawer, { projectId: 'proj', ...handlers, open: true, activeProjectSessionId: 's-1' }));
    });
    await act(async () => sessionRow('s-1').props.onPress());
    expect(useNextPage.getState().page).toBeNull();
    (Platform as { OS: string }).OS = os;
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

describe('sidebar and accent locale parity', () => {
  const LOCALES = ['en', 'de', 'es', 'fr', 'it', 'ja', 'pt', 'zh'] as const;
  const SIDEBAR_KEYS = [
    'files',
    'review',
    'reviewPending',
    'goals',
    'explore',
    'triggers',
    'sessions',
    'shared',
    'automated',
    'closeMenu',
    'newSession',
    'search',
    'account',
    'accountPlan',
    'loadErrorTitle',
    'loadErrorSubtitle',
    'tryAgain',
    'noSessions',
    'showMore',
    'loading',
  ] as const;
  const ACCENT_KEYS = ['default', 'blue', 'cyan', 'green', 'yellow', 'orange', 'pink', 'purple'] as const;
  const placeholders = (text: string) => (text.match(/\{\{\w+\}\}/g) ?? []).sort();

  const readLocale = (locale: string) =>
    JSON.parse(readFileSync(`${import.meta.dir}/../../locales/${locale}.json`, 'utf8'));
  const en = readLocale('en');

  for (const locale of LOCALES) {
    test(`${locale} has every sidebar and theme.accent key with matching placeholders`, () => {
      const catalog = readLocale(locale);
      expect(Object.keys(catalog.sidebar).sort()).toEqual([...SIDEBAR_KEYS].sort());
      for (const key of SIDEBAR_KEYS) {
        expect(typeof catalog.sidebar[key]).toBe('string');
        expect(catalog.sidebar[key].length).toBeGreaterThan(0);
        expect(placeholders(catalog.sidebar[key])).toEqual(placeholders(en.sidebar[key]));
      }
      expect(typeof catalog.theme.accentTitle).toBe('string');
      expect(catalog.theme.accentTitle.length).toBeGreaterThan(0);
      expect(Object.keys(catalog.theme.accent).sort()).toEqual([...ACCENT_KEYS].sort());
      for (const key of ACCENT_KEYS) {
        expect(typeof catalog.theme.accent[key]).toBe('string');
        expect(catalog.theme.accent[key].length).toBeGreaterThan(0);
      }
    });
  }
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
