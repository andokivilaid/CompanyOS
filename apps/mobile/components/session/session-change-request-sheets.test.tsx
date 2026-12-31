import { beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { type ReactTestRenderer, act, create } from 'react-test-renderer';

import type { ChangeItem } from '@/lib/session/session-change-requests';

// The header's change request button and the sheets it opens (Jay, 2026-12-24).
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const host = (tag: string) => (props: React.PropsWithChildren<Record<string, unknown>>) =>
  React.createElement(tag, props, props.children);

/** What happened to the sheets, in order. */
let log: string[] = [];
let list: { onDismiss?: () => void } = {};
let review: { item?: ChangeItem | null; onBack?: () => void; onDismiss?: () => void } = {};

mock.module('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { count?: number }) => (values?.count ? `${key}:${values.count}` : key),
  }),
}));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('react-native', () => ({ View: host('view'), Keyboard: { dismiss: () => {} } }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
mock.module('@/components/kortix/header-button', () => ({ HEADER_BUTTON_SIZE: 'icon', HEADER_ICON_SIZE: 20 }));
mock.module('@/components/kortix/count-badge', () => ({ CountBadge: host('badge') }));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: host('spinner') }));
mock.module('@/components/kortix/sheet-parts', () => ({ SheetScrollView: host('scroll') }));
mock.module('@/components/kortix/sheet', () => ({
  KortixBottomSheetModal: ({ children, onDismiss }: React.PropsWithChildren<{ onDismiss?: () => void }>) => {
    list = { onDismiss };
    return React.createElement('list-sheet', null, children);
  },
  useCloseThen: () => {
    const next = React.useRef<(() => void) | null>(null);
    return React.useMemo(
      () => ({
        deferAfterClose: (run: () => void) => (next.current = run),
        takeAfterClose: () => {
          const run = next.current;
          next.current = null;
          return run;
        },
        clearAfterClose: () => (next.current = null),
      }),
      [],
    );
  },
  useSheetHandle: (ref: React.Ref<unknown>) => {
    React.useImperativeHandle(ref, () => ({ open: () => log.push('list open') }));
    return React.useRef({ dismiss: () => log.push('list close') });
  },
}));
mock.module('@/components/review/ReviewDetailSheet', () => ({
  ReviewDetailSheet: React.forwardRef<unknown, typeof review>((props, ref) => {
    review = props;
    React.useImperativeHandle(ref, () => ({
      open: () => log.push('review open'),
      close: () => log.push('review close'),
    }));
    return null;
  }),
}));
mock.module('./SessionChangeRequests', () => ({ SessionChangeRequests: host('rows') }));
mock.module('@/components/ui/button', () => ({ Button: host('button') }));
mock.module('@/components/ui/icon', () => ({ Icon: host('icon') }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/lib/haptics', () => ({ haptics: { tap: () => {} } }));
mock.module('@/lib/icons', () => ({ GitPullRequestIcon: 'pull-request' }));
mock.module('@/lib/utils/theme', () => ({
  THEME: { light: { mutedForeground: 'muted' }, accent: { light: { blue: 'blue', orange: 'orange', green: 'green' } } },
}));

const { SessionChangeRequestsButton } = await import('./SessionChangeRequestsButton');
const { SessionChangeRequestSheets } = await import('./SessionChangeRequestSheets');
const { SessionChangeRequestsContext } = await import('./session-change-requests-context');
type Handle = import('./SessionChangeRequestSheets').SessionChangeRequestSheetsRef;

const item = (id: string, status: ChangeItem['status'] = 'needs_you') =>
  ({ id: `cr:${id}`, kind: 'change', title: id, status, sessionId: 's1', detail: { crId: id } }) as ChangeItem;

function context(checking: string[] = [], requestRevert = (_cr: unknown) => {}) {
  return {
    recordOf: (id: string) => (checking.includes(id) ? { auto_merge: { status: 'checking' } } : undefined),
    canMerge: true,
    requestRevert,
  } as unknown as React.ContextType<typeof SessionChangeRequestsContext>;
}
const byTag = (tree: ReactTestRenderer, tag: string) => tree.root.findAll((node) => String(node.type) === tag);

function button(items: ChangeItem[], checking?: string[]) {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = create(
      <SessionChangeRequestsContext.Provider value={context(checking)}>
        <SessionChangeRequestsButton items={items} onPress={() => log.push('pressed')} />
      </SessionChangeRequestsContext.Provider>,
    );
  });
  return {
    tree,
    label: byTag(tree, 'button')[0]?.props.accessibilityLabel,
    color: byTag(tree, 'icon')[0]?.props.color,
    count: byTag(tree, 'badge')[0]?.props.count,
  };
}

function sheets(items: ChangeItem[], value = context()) {
  const ref = React.createRef<Handle>();
  let tree!: ReactTestRenderer;
  act(() => {
    tree = create(
      <SessionChangeRequestsContext.Provider value={value}>
        <SessionChangeRequestSheets ref={ref} projectId="p1" items={items} />
      </SessionChangeRequestsContext.Provider>,
    );
  });
  return { tree, open: () => act(() => ref.current!.open()), openRequest: (id: string) => act(() => ref.current!.openRequest(id)) };
}

beforeEach(() => {
  log = [];
});

test('the button shows how many requests wait on the viewer', () => {
  const { tree, label, color, count } = button([item('a'), item('b'), item('done', 'approved')]);
  expect({ label, color, count }).toEqual({ label: 'review.session.button.needs_you:2', color: 'blue', count: 2 });
  act(() => byTag(tree, 'button')[0].props.onPress());
  expect(log).toEqual(['pressed']);
});

test('the button names the state when nothing waits, and hides without a request', () => {
  expect(button([item('a', 'approved')])).toMatchObject({ label: 'review.session.button.applied', color: 'green', count: 0 });
  expect(button([item('a', 'changes_requested')]).color).toBe('orange');
  expect(button([item('a', 'rejected')]).color).toBe('muted');
  const checking = button([item('a')], ['a']);
  expect(checking.label).toBe('review.session.button.checking');
  expect(byTag(checking.tree, 'spinner')).toHaveLength(1);
  expect(button([]).tree.toJSON()).toBeNull();
});

test('one request opens its review at once, without Back', () => {
  sheets([item('only')]).open();
  expect(log).toEqual(['review open']);
  expect(review.item?.id).toBe('cr:only');
  expect(review.onBack).toBeUndefined();
});

test('several open the list; a row closes it, then opens the review; Back returns', () => {
  const { tree, open } = sheets([item('a'), item('merged', 'approved')]);
  open();
  const rows = byTag(tree, 'rows');
  expect(rows.map((row) => row.props.items.map((entry: ChangeItem) => entry.id))).toEqual([['cr:a'], ['cr:merged']]);
  act(() => rows[0].props.onOpen('cr:a'));
  // Never two overlays: the review waits for the list to close.
  expect(log).toEqual(['list open', 'list close']);
  act(() => list.onDismiss?.());
  expect(log.at(-1)).toBe('review open');
  expect(review.item?.id).toBe('cr:a');

  act(() => review.onBack?.());
  act(() => review.onDismiss?.());
  expect(log.slice(3)).toEqual(['review close', 'list open']);
});

test('closing the review does not bring the list back', () => {
  const { tree, open } = sheets([item('a'), item('b')]);
  open();
  act(() => byTag(tree, 'rows')[0].props.onOpen('cr:a'));
  act(() => list.onDismiss?.());
  act(() => review.onDismiss?.());
  expect(log).toEqual(['list open', 'list close', 'review open']);
});

test('a card in the thread opens the review without Back', () => {
  sheets([item('a'), item('b')]).openRequest('cr:b');
  expect(review.item?.id).toBe('cr:b');
  expect(review.onBack).toBeUndefined();
});
