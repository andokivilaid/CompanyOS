/**
 * SettingsSelectRow on a binary without `ExpoUI` (no native dropdown): the
 * choices are rows, the chosen one checked, and a tap picks THAT row. It used
 * to step to the next value on each tap: one tap on Member granted Manager.
 */
import { afterEach, expect, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { mockGraph } from '@/lib/testing/mock-graph';

const host =
  (name: string) =>
  ({ children, ...props }: { children?: React.ReactNode }) =>
    React.createElement(name, props, children);

await mockGraph(['@/components/kortix/settings-list'], [], {
  'react-native': {
    View: host('view'),
    Pressable: host('pressable'),
    ScrollView: host('scroll'),
    StyleSheet: { hairlineWidth: 0.5 },
    useWindowDimensions: () => ({ width: 400 }),
  },
  'components/kortix/native-select': { NATIVE_SELECT_AVAILABLE: false, NativeSelect: host('native-select'), VALUE_TRIGGER_HEIGHT: 44 },
  // The iOS card with hairlines; Android's tiles have their own test (`row-tiles.test.ts`).
  'components/kortix/row-tiles': { TILES: false, tileStyle: () => ({}) },
  'components/ui/text': { Text: host('text') },
  'components/ui/icon': { Icon: host('icon') },
  'lib/haptics': { haptics: { selection() {}, tap() {} } },
  'lib/utils/index': { cn: (...c: unknown[]) => c.filter(Boolean).join(' ') },
  'components/kortix/surface-context': {
    SurfaceContext: React.createContext('page'),
    rowSurface: () => 'bg-card',
    SHEET_ROW_SURFACE: 'bg-secondary',
  },
});
const { SettingsGroup, SettingsRow, SettingsSelectRow } = await import('./settings-list');

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
let tree: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
});

const OPTIONS = [
  { value: 'member', label: 'Member' },
  { value: 'manager', label: 'Manager' },
] as const;

test('without the native dropdown, each choice is a row and a tap picks that row, never the next value', () => {
  const picked: string[] = [];
  act(() => {
    tree = create(
      <SettingsSelectRow label="Workspace role" value="member" options={OPTIONS} onChange={(v) => picked.push(v)} />
    );
  });
  expect(tree!.root.findAll((n: any) => n.type === 'native-select')).toHaveLength(0);
  const rows = tree!.root.findAll((n: any) => n.type === 'pressable');
  const labelOf = (row: any) => row.findAll((n: any) => n.type === 'text').map((n: any) => n.props.children)[0];
  // The setting's label, then one row per choice.
  expect(rows.map(labelOf)).toEqual(['Workspace role', 'Member', 'Manager']);
  // Each choice is a radio of the radiogroup; the chosen one is checked.
  expect(rows.slice(1).map((row: any) => row.props.accessibilityRole)).toEqual(['radio', 'radio']);
  expect(rows[1].props.accessibilityState).toEqual({ disabled: false, checked: true });
  expect(rows[2].props.accessibilityState).toEqual({ disabled: false, checked: false });

  // Tapping the chosen row changes nothing; it does not cycle to Manager.
  act(() => rows[1].props.onPress());
  expect(picked).toEqual([]);
  act(() => rows[2].props.onPress());
  expect(picked).toEqual(['manager']);
});

test('disabled shows the chosen value only, with no choice rows', () => {
  act(() => {
    tree = create(
      <SettingsSelectRow label="Workspace role" value="member" options={OPTIONS} onChange={() => {}} disabled />
    );
  });
  const rows = tree!.root.findAll((n: any) => n.type === 'pressable');
  expect(rows).toHaveLength(1);
  expect(rows[0].props.onPress).toBeUndefined();
});

test('in a group, the label and each choice are rows of one card, split by inset hairlines', () => {
  act(() => {
    tree = create(
      <SettingsGroup>
        <SettingsSelectRow label="Workspace role" value="member" options={OPTIONS} onChange={() => {}} />
      </SettingsGroup>
    );
  });
  // One card: no tile per row.
  const cards = tree!.root.findAll((n: any) => n.type === 'view' && /bg-card/.test(n.props.className ?? ''));
  expect(cards).toHaveLength(1);
  const isHairline = (n: any) => n.type === 'view' && n.props.style?.height === 0.5;
  const rows = tree!.root.findAll((n: any) => n.type === 'pressable');
  // The first row of the card has no line above it; each choice has one.
  expect(rows.map((row: any) => row.findAll(isHairline).length)).toEqual([0, 1, 1]);
  // A choice row has no leading icon: its line starts at the row's 22pt inset.
  expect(rows[1].find(isHairline).props.style.left).toBe(22);
});

test('an icon row draws its hairline at the label edge (61pt), never the group fallback under the icon', () => {
  const Icon = () => null;
  act(() => {
    tree = create(
      <SettingsGroup>
        <SettingsRow icon={Icon as any} label="Docs" onPress={() => {}} external />
        <SettingsRow icon={Icon as any} label="Support" onPress={() => {}} external />
      </SettingsGroup>
    );
  });
  const isHairline = (n: any) => n.type === 'view' && n.props.style?.height === 0.5;
  const lines = tree!.root.findAll(isHairline);
  expect(lines).toHaveLength(1);
  expect(lines[0].props.style.left).toBe(61);
});
