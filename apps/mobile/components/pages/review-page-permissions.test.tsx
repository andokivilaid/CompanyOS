import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create } from 'react-test-renderer';
import { readFileSync } from 'node:fs';

// The Review page's + ("Open a change request", KRTX-1720): it shows only for
// a viewer who holds project.write + project.gitops.push, the leaves
// `POST /change-requests` asserts. A built-in member used to see it, and the
// API refused the request. The sheet's verdicts are covered by
// `review/review-detail-sheet-permissions.test.tsx`.
// Real: the page, the SDK leaf catalog, the review rules. Every other import is
// a stub.

const source = readFileSync(`${import.meta.dir}/ReviewPage.tsx`, 'utf8');
const host = (name: string) => ({ children, ...props }: any) => React.createElement(name, props, children);
const Empty = () => null;

type Can = { allowed: boolean; reason: string | null; isLoading: boolean; isError: boolean };
const can = (allowed: boolean, isLoading = false): Can => ({ allowed, reason: null, isLoading, isError: false });
let cans: Record<string, Can> = {};
const probes: Array<{ target: unknown; actions: readonly string[] }> = [];
let header: any;
const empty = { data: [], isLoading: false, isPending: false, isError: false, error: null, refetch: async () => {} };
// The Done rows the list shows.
let reviewItems: unknown[] | undefined = [];
let reviewPending = false;
let reviewFocused = true;
let lastReviewOptions: Record<string, unknown> | undefined;
let branchesState: Record<string, unknown> = { ...empty, data: { branches: [] } };
let rowLabels: string[] = [];

const flatListFake = ({ data = [], renderItem, keyExtractor, ListHeaderComponent, ListEmptyComponent, ListFooterComponent }: any) =>
  React.createElement(
    'FlatList',
    null,
    ListHeaderComponent,
    data.length > 0
      ? data.map((item: any, index: number) =>
          React.createElement(
            React.Fragment,
            { key: keyExtractor ? keyExtractor(item, index) : index },
            renderItem({ item, index }),
          ),
        )
      : ListEmptyComponent,
    ListFooterComponent,
  );

const fakes: Record<string, Record<string, unknown>> = {
  'react-native': {
    View: host('View'),
    ScrollView: host('ScrollView'),
    FlatList: flatListFake,
    RefreshControl: Empty,
    useWindowDimensions: () => ({ width: 400, height: 800 }),
  },
  'expo-router/react-navigation': { useIsFocused: () => reviewFocused },
  '@/components/kortix/sheet-parts': { SheetScrollView: host('Scroll'), SheetFlatList: flatListFake },
  '@/components/kortix/sheet': {
    KortixBottomSheetModal: React.forwardRef(({ children }: any, ref: any) => {
      React.useImperativeHandle(ref, () => ({ present() {}, dismiss() {} }));
      return React.createElement('Modal', null, children);
    }),
  },
  '@/components/ui/skeleton': { Skeleton: host('Skeleton') },
  nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
  'react-i18next': { useTranslation: () => ({ t: (key: string) => key }) },
  'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) },
  '@tanstack/react-query': { useQueryClient: () => ({ invalidateQueries() {} }) },
  '@kortix/sdk/react': {
    useCans: (target: unknown, actions: readonly string[]) => {
      probes.push({ target, actions });
      return Object.fromEntries(actions.map((action) => [action, cans[action] ?? can(false, true)]));
    },
    // `review_swipe` off: Needs you stays the list this file renders.
    useFeatureFlag: () => ({ enabled: false }),
  },
  '@/components/kortix/page-header': {
    PageHeader: (props: any) => {
      header = props;
      return null;
    },
  },
  '@/components/kortix/pinned-bar': { PinnedBar: Empty, usePinnedBarInset: () => 0 },
  '@/components/kortix/toast-provider': { useToast: () => ({ error() {}, success() {} }) },
  '@/lib/projects/hooks': { useProjectBranches: () => branchesState, useProjectSessions: () => empty },
  '@/lib/review/use-review': {
    reviewKeys: { list: () => ['review'] },
    useReviewItems: (_projectId: string, options: Record<string, unknown>) => {
      lastReviewOptions = options;
      return { ...empty, data: reviewItems, isPending: reviewPending };
    },
  },
  '@/components/kortix/page-content': { PageContent: host('PageContent') },
  '@/lib/haptics': { haptics: { tap() {}, selection() {}, success() {}, warning() {} } },
  '@/components/ui/button': { Button: host('Button') },
  '@/components/ui/text': { Text: host('Text') },
  '@/components/kortix/settings-list': {
    SettingsGroup: host('Group'),
    SettingsGroupItem: host('GroupItem'),
    // A host node, so a test reads the rows on screen: a memoized row does
    // not render again when only its siblings change.
    SettingsRow: (props: any) => {
      rowLabels.push(props.label);
      return React.createElement('Row', { label: props.label });
    },
  },
  '@/lib/utils/theme': { THEME: { light: { background: 'b' }, dark: { background: 'b' }, accent: { light: {}, dark: {} } } },
};
const real = new Set(['react', '@kortix/sdk', '@/lib/review/review-verdict', '@/lib/review/review-meta', '@/lib/review/review-v2']);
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

let ReviewPage: typeof import('./ReviewPage').ReviewPage;
beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  ReviewPage = (await import('./ReviewPage')).ReviewPage;
});

let tree: any;
function renderAs(next: Record<string, Can>) {
  cans = next;
  header = undefined;
  act(() => {
    tree = create(<ReviewPage page={{ id: 'page:review', label: 'Review' } as never} projectId="proj-1" onOpenSession={() => {}} />);
  });
}
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  probes.length = 0;
  reviewItems = [];
  reviewPending = false;
  reviewFocused = true;
  lastReviewOptions = undefined;
  branchesState = { ...empty, data: { branches: [] } };
  rowLabels = [];
});

const allow = (...leaves: string[]) => Object.fromEntries(leaves.map((leaf) => [leaf, can(true)]));

describe('the Review page +', () => {
  test('probes the review leaves on this project', () => {
    renderAs({});
    expect(probes[0]).toEqual({
      target: { projectId: 'proj-1' },
      actions: ['project.write', 'project.gitops.push', 'project.gitops.merge', 'project.review.act'],
    });
  });

  test('a manager gets +', () => {
    renderAs(allow('project.write', 'project.gitops.push', 'project.gitops.merge', 'project.review.act'));
    expect(typeof header.onAdd).toBe('function');
    expect(header.addLabel).toBe('Open a change request');
  });

  test('a built-in member gets no +', () => {
    renderAs({ 'project.write': can(false), 'project.gitops.push': can(false) });
    expect(header.onAdd).toBeUndefined();
  });

  test('a custom role with review.act but without gitops.push gets no +', () => {
    renderAs(allow('project.write', 'project.review.act'));
    expect(header.onAdd).toBeUndefined();
  });

  test('while the probe is unresolved there is no + (fail closed)', () => {
    renderAs({});
    expect(header.onAdd).toBeUndefined();
  });

  test('offline paused first load shows skeletons instead of "Nothing needs you"', () => {
    reviewItems = undefined;
    reviewPending = true;
    renderAs({});
    expect(tree.root.findAllByType('Skeleton').length).toBeGreaterThanOrEqual(3);
    const texts = tree.root.findAllByType('Text').map((n: any) => String(n.props.children));
    expect(texts).not.toContain('Nothing needs you');
  });

  test('pauses review polling while blurred without clearing the project id', () => {
    reviewFocused = false;
    renderAs({});
    expect(lastReviewOptions?.poll).toBe(false);
  });

  test('Versions sheet error state offers a Try again button that refetches branches', () => {
    let refetched = 0;
    branchesState = {
      ...empty,
      data: undefined,
      isError: true,
      refetch: async () => {
        refetched += 1;
      },
    };
    renderAs({});
    const texts = tree.root.findAllByType('Text').map((n: any) => String(n.props.children));
    expect(texts).toContain('The versions did not load.');
    const retry = tree.root.findAllByType('Button').find((b: any) =>
      String(b.props.children?.props?.children ?? '') === 'Try again',
    );
    expect(retry).toBeDefined();
    act(() => retry.props.onPress());
    expect(refetched).toBe(1);
  });
});
