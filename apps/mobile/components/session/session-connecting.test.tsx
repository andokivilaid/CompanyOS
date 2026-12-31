import { afterEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { threadOf } from '@/lib/testing/session-log';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const Pass = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
const Empty = () => null;
let endScrolls = 0;
const List = React.forwardRef(function List(_: Record<string, unknown>, ref: React.Ref<unknown>) {
  // `scrollToEnd` of the list itself stops short of the bottom padding: only the scroll view's own counts.
  React.useImperativeHandle(ref, () => ({ scrollToEnd: () => {}, getScrollResponder: () => ({ scrollToEnd: () => { endScrolls += 1; } }) }));
  return null;
});
mock.module('@/contexts/AuthContext', () => ({ useAuthContext: () => ({ user: null }) }));
mock.module('react-native', () => ({ Platform: { OS: 'ios' }, View: Pass, ScrollView: Pass, FlatList: List, useWindowDimensions: () => ({ fontScale: 1 }) }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module('@kortix/sdk/react', () => ({
  useNow: () => 0,
  useSessionNeedsYou: () => ({ asks: [] }),
  useSessionLogOlder: () => ({ hasOlder: false, olderFailed: false, isLoadingOlder: false, loadOlder: async () => {} }),
  useAnswerSessionAsk: () => ({ mutateAsync: async () => {} }),
}));
mock.module('@/lib/icons', () => ({ ArrowCounterClockwiseIcon: Empty }));
mock.module('@/components/ui/text', () => ({ Text: Pass }));
mock.module('@/components/ui/button', () => ({ Button: Pass }));
mock.module('@/components/ui/icon', () => ({ Icon: Empty }));
mock.module('@/components/kortix/composer', () => ({ COMPOSER_CARD_CLASS: 'composer', Composer: Empty }));
const Loader = () => null;
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: Loader }));
mock.module('@/components/session/FloatingMenuButton', () => ({ FLOATING_MENU_CLEARANCE: 0 }));
mock.module('@/components/session/composer-bottom-fade', () => ({ ComposerBottomFade: Empty, composerSafeAreaPadding: () => 0 }));
mock.module('@/components/session/attachment-tile', () => ({ AttachmentTile: Empty }));
mock.module('@/components/session/turn/user-message', () => ({ MessageBody: ({ text }: { text: string }) => <>{text}</>, UserMessageBubble: Pass }));
mock.module('./session-busy-indicator', () => ({ SessionStartingRow: ({ label }: { label: string }) => <>{label}</> }));
mock.module('@/components/session/SessionTurn', () => ({ SessionTurn: Empty }));
mock.module('@/components/session/PermissionPromptCard', () => ({ PermissionPromptCard: Empty }));
mock.module('@/components/session/SessionAccessPrompt', () => ({ SessionAccessPrompt: Empty }));
mock.module('@/components/session/older-messages-button', () => ({ OlderMessagesButton: Empty }));
mock.module('@/components/session/dot-matrix/session-dot-matrix', () => ({ SessionDotMatrix: Empty }));
mock.module('@/components/session/tool/shared/navigation', () => ({ ToolFilePreviewHost: Empty, useToolFilePreviewStore: { getState: () => ({ openPreview() {} }) } }));
mock.module('@/components/session/turn/activity-sheet', () => ({ ActivitySheetHost: Empty }));
mock.module('@/lib/utils/theme', () => ({ THEME: { light: { background: 'white', primaryForeground: 'white' }, dark: { background: 'black' }, accent: { light: { yellow: 'yellow' }, dark: { yellow: 'yellow' } } } }));
mock.module('@/lib/projects/hooks', () => ({ useSessionParticipants: () => ({}), useSessionMessageAuthors: () => ({}) }));

mock.module('@/lib/haptics', () => ({ haptics: { tap() {} } }));
mock.module('./SessionFileScope', () => ({ SessionFileScope: Pass, useOpenSessionFile: () => () => {} }));

const { SessionConnecting, shouldShowImageStatus } = await import('./SessionConnecting');
let tree: ReactTestRenderer | undefined;
const cancel = () => {};
afterEach(async () => { await act(async () => tree?.unmount()); tree = undefined; });

async function render(props: React.ComponentProps<typeof SessionConnecting>) {
  await act(async () => { tree = create(<SessionConnecting {...props} />); });
  return tree;
}

test('a known empty conversation starts without an infrastructure notice', async () => {
  const openingSession = { empty: true, onCancel: cancel, statusLabel: "Waking this session’s computer" };
  const result = await render(openingSession);
  expect(JSON.stringify(result?.toJSON())).not.toContain('Waking');
  // A status card is extra chrome over the disabled composer.
  expect(result?.root.findAll((node) => node.props.accessibilityLiveRegion === 'polite')).toHaveLength(0);
});

test('a start failure says it in plain words, hides the raw cause, and Try again restarts', async () => {
  let restarts = 0;
  const result = await render({ onCancel: cancel, onRestart: () => restarts++, error: { issue: 'start', detail: 'Image build failed.' } });
  const text = JSON.stringify(result?.toJSON());
  expect(text).not.toContain('Image build failed.');
  expect(text).toContain('sessionIssue.start.title');
  const primary = result?.root.findAll((node) => node.type === Pass && typeof node.props.onPress === 'function')[0];
  await act(async () => primary?.props.onPress());
  expect(restarts).toBe(1);
});

test('a lost connection opens the session again, without a restart, for every reader', async () => {
  let restarts = 0;
  let retries = 0;
  const result = await render({
    onCancel: cancel,
    onRestart: () => restarts++,
    onRetry: () => retries++,
    canManageLifecycle: false,
    error: { issue: 'offline' },
  });
  const primary = result?.root.findAll((node) => node.type === Pass && typeof node.props.onPress === 'function')[0];
  await act(async () => primary?.props.onPress());
  expect([retries, restarts]).toEqual([1, 0]);
});

test('a fresh prompt stays visible without a central boot loader', async () => {
  const result = await render({ firstMessage: 'Synthetic first prompt', onCancel: cancel });
  expect(JSON.stringify(result?.toJSON())).toContain('Synthetic first prompt');
  expect(result?.root.findAllByType(Loader)).toHaveLength(0);
});


test('a fresh send acknowledges startup but a reopen or failure does not', async () => {
  const result = await render({ firstMessage: 'Synthetic first prompt', onCancel: cancel });
  const text = () => JSON.stringify(result?.toJSON());
  expect(text()).toContain('bots.chat.starting');
  expect(text().match(/bots\.chat\.starting/g)).toHaveLength(1);
  await act(async () => tree?.update(<SessionConnecting onCancel={cancel} />));
  expect(text()).not.toContain('bots.chat.starting');
  await act(async () => tree?.update(<SessionConnecting firstMessage="Synthetic first prompt" onCancel={cancel} error={{ issue: 'start' }} />));
  expect(text()).not.toContain('bots.chat.starting');
});

test('opening the drawer hides the inline status, not the optimistic prompt', async () => {
  const result = await render({ firstMessage: 'Synthetic first prompt', onCancel: cancel, showStatus: false });
  expect(JSON.stringify(result?.toJSON())).toContain('Synthetic first prompt');
  expect(result?.root.findAll((node) => node.props.accessibilityLiveRegion === 'polite')).toHaveLength(0);
});

test('shouldShowImageStatus suppresses brief normal boot states under 6s and shows slow build states immediately', () => {
  const since = '2026-12-23T10:00:00.000Z';
  const t0 = Date.parse(since);
  expect(shouldShowImageStatus(null, t0)).toBe(false);
  expect(shouldShowImageStatus({ state: 'resolving', since, image: 'base' }, t0 + 3_000)).toBe(false);
  expect(shouldShowImageStatus({ state: 'serving_last_ready', since, image: 'base' }, t0 + 5_999)).toBe(false);
  expect(shouldShowImageStatus({ state: 'resolving', since, image: 'base' }, t0 + 6_000)).toBe(true);
  expect(shouldShowImageStatus({ state: 'building', since, image: 'base' }, t0)).toBe(true);
  expect(shouldShowImageStatus({ state: 'waiting_for_build', since, image: 'base' }, t0)).toBe(true);
  expect(shouldShowImageStatus({ state: 'copying_to_region', since, image: 'base' }, t0)).toBe(true);
});

test('a saved thread goes to its end again on the next frame, and not after the reader drags', async () => {
  // Android clamps a scroll sent before the new height is laid out: one scroll leaves the thread part way up.
  const frames: Array<() => void> = [];
  const { requestAnimationFrame: raf, cancelAnimationFrame: caf } = globalThis;
  globalThis.requestAnimationFrame = ((run: () => void) => frames.push(run)) as unknown as typeof raf;
  globalThis.cancelAnimationFrame = (() => {}) as typeof caf;
  try {
    const result = await render({ thread: threadOf([{ info: { id: 'msg_1', sessionID: 's1', role: 'user', time: { created: 1 } }, parts: [{ id: 'prt_1', type: 'text', text: 'Hello' }] }]), onCancel: cancel });
    const list = result!.root.findByType(List);
    endScrolls = 0;
    list.props.onContentSizeChange(320, 900);
    expect(endScrolls).toBe(1);
    frames.splice(0).forEach((run) => run());
    expect(endScrolls).toBe(2);

    list.props.onContentSizeChange(320, 1200);
    list.props.onScrollBeginDrag();
    frames.splice(0).forEach((run) => run());
    expect(endScrolls).toBe(3);
  } finally {
    globalThis.requestAnimationFrame = raf;
    globalThis.cancelAnimationFrame = caf;
  }
});
