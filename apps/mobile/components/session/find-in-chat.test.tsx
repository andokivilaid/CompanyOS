/**
 * Find in chat answers while a reply streams: the session's turns change
 * faster than typing rests, and that must not keep cancelling the count.
 */
import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => ({ children, ...props }: HostProps) => React.createElement(name, props, children);
const noop = () => {};

mock.module('react-native', () => ({
  BackHandler: { addEventListener: () => ({ remove: noop }) },
  Dimensions: { get: () => ({ width: 400, height: 800 }) },
  Keyboard: { dismiss: noop, metrics: () => null },
  Pressable: host('pressable'),
  View: host('view'),
}));
mock.module('react-native-reanimated', () => ({
  default: { View: host('animated-view') },
  FadeIn: { duration: () => ({}) },
  FadeOut: { duration: () => ({}) },
  useReducedMotion: () => false,
}));
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module('@/components/kortix/liquid-glass', () => ({ LiquidGlass: host('glass'), useLiquidGlassAvailable: () => false }));
mock.module('@/components/markdown/marked-text', () => ({
  FindReporterContext: React.createContext(null),
  FindScopeContext: React.createContext(null),
}));
mock.module('@/components/markdown/markdown-parse', () => ({ eachMarkdownText: (text: string) => [text] }));
mock.module('@/components/ui/icon', () => ({ Icon: () => null }));
mock.module('@/components/ui/input', () => ({ Input: React.forwardRef((props: HostProps, _ref) => React.createElement('input', props)) }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/lib/haptics', () => ({ haptics: { selection: noop } }));
mock.module('@/lib/icons', () => ({ CaretDownIcon: noop, CaretUpIcon: noop, MagnifyingGlassIcon: noop, XIcon: noop }));

let FindInChatBar: typeof import('./find-in-chat').FindInChatBar;
let useFindInChat: typeof import('@/lib/session/find-in-chat').useFindInChat;
let turnsOf: typeof import('@/lib/testing/session-log').turnsOf;
let tree: ReactTestRenderer | undefined;

beforeAll(async () => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
  ({ FindInChatBar } = await import('./find-in-chat'));
  ({ useFindInChat } = await import('@/lib/session/find-in-chat'));
  ({ turnsOf } = await import('@/lib/testing/session-log'));
});
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
});

const sessionWith = (answer: string) =>
  turnsOf([
    { info: { id: 'u1', role: 'user', sessionID: 's', time: { created: 1 } }, parts: [{ id: 'p1', type: 'text', text: 'Where is the budget?' }] },
    { info: { id: 'a1', role: 'assistant', parentID: 'u1', sessionID: 's', time: { created: 2 } }, parts: [{ id: 'p2', type: 'text', text: answer }] },
  ]);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('a query is answered while the reply streams a new token every 40 ms', async () => {
  useFindInChat.getState().open('s');
  let answer = 'The budget';
  act(() => {
    tree = create(<FindInChatBar turns={sessionWith(answer)} foldsStartedWork={() => false} />);
  });
  const input = tree!.root.find((node) => node.type === 'input');
  act(() => input.props.onChangeText('budget'));
  for (let tick = 0; tick < 20; tick++) {
    answer += ' budget';
    // A new fold function each render, as the page's is while it streams.
    act(() => tree!.update(<FindInChatBar turns={sessionWith(answer)} foldsStartedWork={() => false} />));
    await act(async () => {
      await wait(40);
    });
  }
  expect(useFindInChat.getState().query).toBe('budget');
  // It counted again after the stream moved on, without the reader typing.
  await act(async () => {
    await wait(400);
  });
  const total = useFindInChat.getState().groups.reduce((sum, group) => sum + group.count, 0);
  expect(total).toBe(1 + 21);
});
