/** The busy indicator: a shimmering status, a still retry line, no dot matrix. */

import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => ({ children, ...props }: HostProps) => React.createElement(name, props, children);

mock.module('react-native', () => ({ View: host('view') }));
mock.module('@/components/kortix/text-shimmer', () => ({ TextShimmer: host('text-shimmer') }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/components/session/dot-matrix/session-dot-matrix', () => ({ SessionDotMatrix: host('dot-matrix') }));
mock.module('@/components/session/tool/shared/styles', () => ({
  FONT_MEDIUM: 'Roobert-Medium',
  monoFont: 'RoobertMono-Regular',
  TURN_TYPE: { sm: { lineHeight: 20 }, xs: { lineHeight: 16 } },
  useTurnPalette: () => ({ mutedForeground: 'gray', muted70: 'gray', muted50: 'lightgray' }),
}));

let SessionBusyIndicator: typeof import('./session-busy-indicator').SessionBusyIndicator;
let SessionStartingRow: typeof import('./session-busy-indicator').SessionStartingRow;
let useTurnBusyStatus: typeof import('./session-busy-indicator').useTurnBusyStatus;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ SessionBusyIndicator, SessionStartingRow, useTurnBusyStatus } = await import('./session-busy-indicator'));
});

let tree: ReactTestRenderer | undefined;
afterEach(() => {
  if (tree) act(() => tree?.unmount());
  tree = undefined;
});

describe('SessionBusyIndicator', () => {
  test('draws nothing without an honest status — never the old Thinking fallback', () => {
    act(() => {
      tree = create(React.createElement(SessionBusyIndicator, {}));
    });
    expect(tree!.toJSON()).toBeNull();
  });

  test('the live status shimmers, with no dot matrix', () => {
    act(() => {
      tree = create(React.createElement(SessionBusyIndicator, { statusText: 'Reading files' }));
    });
    const types = tree!.root.findAll(() => true).map((node: { type: unknown }) => String(node.type));
    expect(types).not.toContain('dot-matrix');
    expect(tree!.root.findByType('text-shimmer' as never).props.children).toBe('Reading files');
  });

  test('the starting row shimmers, so the wait before the first status looks live', () => {
    act(() => {
      tree = create(React.createElement(SessionStartingRow, { label: 'Starting…' }));
    });
    expect(tree!.root.findByType('text-shimmer' as never).props.children).toBe('Starting…');
  });

  test('a waiting retry is still text', () => {
    act(() => {
      tree = create(React.createElement(SessionBusyIndicator, { retryLabel: 'Retrying (2)…' }));
    });
    expect(tree!.root.findAllByType('text' as never).some((node) => node.props.children === 'Retrying (2)…')).toBe(true);
    expect(tree!.root.findAllByType('text-shimmer' as never)).toHaveLength(0);
  });
});


test('real reasoning gives the native busy row its Thinking label on the first frame', () => {
  function Probe({ reasoning }: { reasoning: boolean }) {
    const status = useTurnBusyStatus({
      working: true,
      hasAssistantContent: reasoning,
      blocks: reasoning ? [{ type: 'reasoning', id: 'real-reasoning', text: 'Synthetic reasoning' }] : [],
    });
    return <SessionBusyIndicator {...status} />;
  }
  const label = () => tree!.root.findByProps({ testID: 'session-busy-indicator' }).props.accessibilityLabel;
  act(() => { tree = create(<Probe reasoning={false} />); });
  expect(label()).not.toContain('Thinking');
  act(() => tree?.update(<Probe reasoning />));
  expect(label()).toContain('Thinking');
});
