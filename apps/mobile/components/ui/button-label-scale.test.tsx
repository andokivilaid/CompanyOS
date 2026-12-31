import { expect, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create } from 'react-test-renderer';

const host = (name: string) => ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
  React.createElement(name, props, children);
mock.module('react-native', () => ({
  Platform: { OS: 'ios', select: (map: Record<string, unknown>) => map.ios ?? map.default },
  Pressable: host('pressable'),
  StyleSheet: { flatten: (style: unknown) => style },
  Text: host('rn-text'),
}));
mock.module('@rn-primitives/slot', () => ({ Slot: host('slot') }));

test('a label stops growing before its button cuts it; text outside keeps the system size', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const { Button } = await import('./button');
  const { Text } = await import('./text');
  let tree: any;
  await act(async () => {
    tree = create(
      <>
        <Button size="lg">
          <Text>Resume</Text>
          <Text maxFontSizeMultiplier={1.1}>Own cap</Text>
        </Button>
        <Text>Body</Text>
      </>
    );
  });
  const caps = tree.root.findAllByType('rn-text').map((node: any) => node.props.maxFontSizeMultiplier);
  expect(caps).toEqual([1.5, 1.1, undefined]);
  await act(async () => tree.unmount());
});
