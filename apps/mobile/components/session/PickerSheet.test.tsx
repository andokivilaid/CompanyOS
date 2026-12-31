import { expect, mock, test } from 'bun:test';
import React from 'react';
import { type ReactTestRenderer, act, create } from 'react-test-renderer';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
type Props = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => {
  function Host({ children, ...props }: Props) {
    return React.createElement(name, props, children);
  }
  Host.displayName = name;
  return Host;
};
mock.module('react-native', () => ({
  Pressable: host('pressable'),
  Platform: { OS: 'ios' },
  StyleSheet: { hairlineWidth: 1 },
  View: host('view'),
  useWindowDimensions: () => ({ height: 800 }),
}));
mock.module('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 44, bottom: 34 }),
}));
mock.module('@/components/kortix/fade-edges', () => ({ FadeEdges: host('fade-edges') }));
mock.module('@/components/kortix/sheet', () => ({
  KortixBottomSheetModal: host('modal'),
  useSheetHandle: () => ({ current: { dismiss: mock() } }),
  useSheetBackground: () => 'background',
  useCloseThen: () => ({ deferAfterClose: mock(), takeAfterClose: () => undefined }),
}));
mock.module('@/components/kortix/sheet-parts', () => ({ SheetScrollView: host('scroll') }));
mock.module('@/components/kortix/SheetInput', () => ({ SheetTextInput: host('input') }));
mock.module('@/components/kortix/pinned-bar', () => ({
  PinnedBar: host('bar'),
  usePinnedBarInset: () => 126,
}));
mock.module('@/components/navigation/FloatingTabBar', () => ({ FloatingTabCapsule: host('tabs') }));
mock.module('@/components/ui/button', () => ({ Button: host('button') }));
mock.module('@/components/ui/icon', () => ({ Icon: host('icon') }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/lib/icons', () => ({ CheckIcon: 'check-icon' }));
mock.module('@/lib/haptics', () => ({ haptics: { selection: mock(), tap: mock() } }));
const { PickerSheet } = await import('./PickerSheet');

test('the tabbed picker opens at 54% floating detent, snaps to 100%, fades scrolling top edge, and selects the final row', async () => {
  const onSelect = mock();
  const onTab = mock();
  const options = Array.from({ length: 40 }, (_, i) => ({
    key: `model-${i}`,
    label: `Model ${i}`,
    ...(i === 0 ? { description: 'Fastest everyday model' } : null),
  }));
  const rendered: { tree?: ReactTestRenderer } = {};
  await act(async () => {
    rendered.tree = create(
      <PickerSheet
        title="Model"
        options={options}
        activeKey="model-0"
        onSelect={onSelect}
        searchLabel="Search models"
        emptyLabel="No matching models"
        closeOnSelect={false}
        tabs={{ items: [], activeIndex: 1, onSelect: onTab }}
      />,
    );
  });
  const { tree } = rendered;
  if (!tree) throw new Error('PickerSheet did not render');
  const modal = tree.root.find((node: { type: unknown }) => node.type === 'modal');
  expect(modal.props.snapPoints).toEqual(['54%', '100%']);
  expect(modal.props.enableDynamicSizing).toBe(false);
  const fade = tree.root.find((node: { type: unknown }) => node.type === 'fade-edges');
  expect(fade.props.top).toBe(16);
  const scroll = tree.root.find((node: { type: unknown }) => node.type === 'scroll');
  expect(scroll.props.style).toEqual({ flex: 1 });
  expect(scroll.props.contentContainerStyle.paddingBottom).toBe(126);
  const rows = tree.root.findAll((node: { type: unknown; props?: Record<string, unknown> }) => node.type === 'pressable' && node.props?.accessibilityRole === 'radio');
  expect(rows).toHaveLength(40);
  // Active row carries the ring-accent-blue checkmark and optional muted description.
  const activeCheck = rows[0].find((node: { type: unknown }) => node.type === 'icon');
  expect(activeCheck.props.className).toContain('text-kortix-base');
  const texts = rows[0].findAll((node: { type: unknown }) => node.type === 'text').map((n) => n.props.children);
  expect(texts).toEqual(['Model 0', 'Fastest everyday model']);
  await act(async () => rows[39].props.onPress());
  expect(onSelect).toHaveBeenCalledWith('model-39');
  await act(async () =>
    tree.root.find((node: { type: unknown }) => node.type === 'tabs').props.onSelect(0),
  );
  expect(onTab).toHaveBeenCalledWith(0);
  await act(async () => tree.unmount());
});

test('a searchable model-only picker uses 54% -> 100% detents and bounds the scrolling list', async () => {
  const rendered: { tree?: ReactTestRenderer } = {};
  await act(async () => {
    rendered.tree = create(
      <PickerSheet
        title="Model"
        options={Array.from({ length: 20 }, (_, i) => ({ key: `${i}`, label: `Model ${i}` }))}
        activeKey="0"
        onSelect={mock()}
        searchLabel="Search models"
        emptyLabel="No matching models"
      />,
    );
  });
  const { tree } = rendered;
  if (!tree) throw new Error('PickerSheet did not render');
  const modal = tree.root.find((node: { type: unknown }) => node.type === 'modal');
  expect(modal.props.snapPoints).toEqual(['54%', '100%']);
  expect(modal.props.enableDynamicSizing).toBe(false);
  const scroll = tree.root.find((node: { type: unknown }) => node.type === 'scroll');
  expect(scroll.props.style).toEqual({ flex: 1 });
  expect(tree.root.findAll((node: { type: unknown }) => node.type === 'fade-edges')).toHaveLength(1);
  await act(async () => tree.unmount());
});
