/**
 * FallbackSelect (used when neither iOS ExpoUI nor Android Select is available):
 * empty options must no-op instead of throwing TypeError on press (C3).
 */
import { afterEach, expect, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

const host =
  (name: string) =>
  ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement(name, props, children);

mock.module('react-native', () => ({
  Platform: { OS: 'web' },
  ScrollView: host('scroll'),
  View: host('view'),
}));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('@/components/kortix/header-button', () => ({ HEADER_BUTTON_PT: 44 }));
mock.module('@/components/kortix/surface-context', () => ({ useControlFill: () => 'bg-secondary' }));
mock.module('@/lib/ui/swatch-png', () => ({ circleSwatchPng: () => null }));

const { NativeSelect } = await import('./native-select');

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
let tree: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
});

test('FallbackSelect ignores press when options is empty and cycles when non-empty (C3)', () => {
  const changes: string[] = [];
  let triggerOpen: (() => void) | undefined;

  act(() => {
    tree = create(
      <NativeSelect
        value=""
        options={[]}
        onChange={(v) => changes.push(v)}
        accessibilityLabel="Empty select"
        ios={{ kind: 'value' }}
        renderTrigger={(open) => {
          triggerOpen = open;
          return React.createElement('trigger');
        }}
      />,
    );
  });

  expect(() => triggerOpen?.()).not.toThrow();
  expect(changes).toEqual([]);

  act(() => {
    tree!.update(
      <NativeSelect
        value="a"
        options={[
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B' },
        ]}
        onChange={(v) => changes.push(v)}
        accessibilityLabel="Non-empty select"
        ios={{ kind: 'value' }}
        renderTrigger={(open) => {
          triggerOpen = open;
          return React.createElement('trigger');
        }}
      />,
    );
  });

  triggerOpen?.();
  expect(changes).toEqual(['b']);
});
