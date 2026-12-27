import { beforeEach, describe, expect, test } from 'bun:test';

import {
  shouldBeginSessionSwitch,
  shouldShowSessionSwitchLoading,
  useSessionSwitchStore,
  useSessionSwitchTarget,
} from './session-switch-store';

describe('shouldBeginSessionSwitch', () => {
  test('starts a switch for an unmodified primary click on another session', () => {
    expect(
      shouldBeginSessionSwitch(
        { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false },
        'session-b',
        'session-a',
      ),
    ).toBe(true);
  });

  test('does not hijack same-session, modified, or middle-button navigation', () => {
    expect(
      shouldBeginSessionSwitch(
        { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false },
        'session-a',
        'session-a',
      ),
    ).toBe(false);
    expect(
      shouldBeginSessionSwitch(
        { button: 0, metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
        'session-b',
        'session-a',
      ),
    ).toBe(false);
    expect(
      shouldBeginSessionSwitch(
        { button: 1, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false },
        'session-b',
        'session-a',
      ),
    ).toBe(false);
  });
});

describe('session switch state', () => {
  beforeEach(() => useSessionSwitchStore.setState({ targetSessionId: null }));

  test('keeps the newest target when an older rapid switch finishes later', () => {
    const state = useSessionSwitchStore.getState();
    state.beginSwitch('session-b');
    useSessionSwitchStore.getState().beginSwitch('session-c');

    useSessionSwitchStore.getState().completeSwitch('session-b');
    expect(useSessionSwitchStore.getState().targetSessionId).toBe('session-c');

    useSessionSwitchStore.getState().completeSwitch('session-c');
    expect(useSessionSwitchStore.getState().targetSessionId).toBeNull();
  });
});

describe('shouldShowSessionSwitchLoading', () => {
  test('keeps the committed route visible until the target route renders', () => {
    expect(shouldShowSessionSwitchLoading('session-b', 'session-a', false)).toBe(false);
    expect(shouldShowSessionSwitchLoading('session-b', 'session-b', false)).toBe(true);
    expect(shouldShowSessionSwitchLoading('session-b', 'session-b', true)).toBe(false);
  });

  test('does not affect ordinary session boot when no click switch is pending', () => {
    expect(shouldShowSessionSwitchLoading(null, 'session-b', false)).toBe(false);
  });
});

describe('useSessionSwitchTarget', () => {
  beforeEach(() => useSessionSwitchStore.setState({ targetSessionId: null }));

  test('the page being left does not re-render for a switch to another session (KRTX-5779)', async () => {
    const { createElement, Fragment } = await import('react');
    const { act, create } = await import('react-test-renderer');
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const seen: Record<string, (string | null)[]> = { 'session-a': [], 'session-b': [] };
    function SessionPage({ id }: { id: string }) {
      seen[id]!.push(useSessionSwitchTarget(id));
      return null;
    }
    let tree: ReturnType<typeof create> | undefined;
    await act(async () => {
      tree = create(
        createElement(Fragment, null, createElement(SessionPage, { id: 'session-a' }), createElement(SessionPage, { id: 'session-b' })),
      );
    });
    await act(async () => useSessionSwitchStore.getState().beginSwitch('session-b'));
    await act(async () => useSessionSwitchStore.getState().completeSwitch('session-b'));
    expect(seen['session-a']).toEqual([null]);
    expect(seen['session-b']).toEqual([null, 'session-b', null]);
    await act(async () => tree?.unmount());
  });
});
