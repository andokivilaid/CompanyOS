/**
 * KRTX-5806: a settled turn renders its body once when it mounts.
 *
 * A session switch mounts every turn of the destination transcript. Each
 * turn's elapsed-status clock ran its first tick in a mount effect and stored a
 * new state object even for a settled turn, so React rendered every turn body
 * a second time, inside the switch's commit, before the switch could paint. A
 * settled turn's clock never moves, so its mount must not render it again.
 *
 * `SessionTurnMeta` is a child the turn body renders with fresh props, so it
 * renders exactly when the turn body does: it counts the body's renders.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, createElement, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { sessionLogOfV1Rows, sessionLogTurns, type SessionLogTurn } from '@kortix/sdk';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const win = new Window({ width: 1440, height: 900 });
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
globals.getComputedStyle = win.getComputedStyle.bind(win);
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}

let bodyRenders = 0;
// Held before the mock: bun swaps the module's exports in place.
const { SessionTurnMeta: RealMeta } = await import('./session-turn-meta');
mock.module('./session-turn-meta', () => ({
  SessionTurnMeta: (props: ComponentProps<typeof RealMeta>) => {
    bodyRenders++;
    return createElement(RealMeta, props);
  },
}));
// The line under the person's message: `UserMessage` renders it, so it counts the message's renders.
let messageRenders = 0;
const { MessageTimeLabel: RealTime } = await import('../turn/message-time-label');
mock.module('../turn/message-time-label', () => ({
  MessageTimeLabel: (props: ComponentProps<typeof RealTime>) => {
    messageRenders++;
    return createElement(RealTime, props);
  },
}));
const { SessionTurn } = await import('./transcript');

type V1MessageRow = Parameters<typeof sessionLogOfV1Rows>[2][number];

const rows: V1MessageRow[] = [
  {
    info: { id: 'u0', sessionID: 'rs', role: 'user', agent: 'build', model: { providerID: 'test', modelID: 'test' }, time: { created: 1_000 } },
    parts: [{ id: 't0', sessionID: 'rs', messageID: 'u0', type: 'text', text: 'Explain the plan.' }],
  },
  {
    info: { id: 'a0', sessionID: 'rs', role: 'assistant', agent: 'build', modelID: 'test', providerID: 'test', mode: 'build', path: { cwd: '/', root: '/' }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, parentID: 'u0', time: { created: 2_000, completed: 3_000 }, finish: 'stop' },
    parts: [{ id: 't1', sessionID: 'rs', messageID: 'a0', type: 'text', text: '## Plan\n\n- first\n- second\n\n```ts\nconst x = 1;\n```' }],
  },
];

function settledTurn(): SessionLogTurn {
  const thread = sessionLogOfV1Rows('s', 'rs', rows).threads[0];
  const turn = thread ? sessionLogTurns(thread)[0] : undefined;
  if (!turn) throw new Error('the fixture rows form no turn');
  return turn;
}

const NONE: never[] = [];
const NO_OUTCOME = {};
const noReply = () => Promise.resolve();
const noop = () => undefined;
const client = new QueryClient();
const turnTree = (turn: SessionLogTurn, working = false) => (
  <QueryClientProvider client={client}>
    <SessionTurn
      turn={turn}
      turnOutcome={NO_OUTCOME}
      isLast
      ownsPlan={false}
      sessionId="s"
      sessionStatus={undefined}
      permissions={NONE}
      questions={NONE}
      sessionWorking={working}
      isWorkingTurn={working}
      suppressBusyIndicator={false}
      awaitingUser={false}
      pending={false}
      isFirstTurn
      onPermissionReply={noReply}
      onRewind={noop}
      rewindDisabled={false}
    />
  </QueryClientProvider>
);

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

describe('a settled turn (KRTX-5806)', () => {
  test('renders its body once on mount: its status clock schedules no second render', () => {
    bodyRenders = 0;
    const container = document.createElement('div');
    act(() => {
      root = createRoot(container);
      root.render(turnTree(settledTurn()));
    });
    expect(container.textContent).toContain('Plan');
    expect(bodyRenders).toBe(1);
  });
});

describe('the prompt of a turn that streams (KRTX-6049)', () => {
  test('does not render again while its reply grows: only the reply does', () => {
    const container = document.createElement('div');
    const turn = settledTurn();
    const replyOf = (text: string): SessionLogTurn => ({
      ...turn,
      blocks: turn.blocks.map((block) => (block.type === 'text' ? { ...block, text } : block)),
    });
    act(() => {
      root = createRoot(container);
      root.render(turnTree(replyOf('first'), true));
    });
    messageRenders = 0;
    for (const text of ['first words', 'first words of', 'first words of the reply']) {
      act(() => root?.render(turnTree(replyOf(text), true)));
    }
    expect(messageRenders).toBe(0);
    expect(container.textContent).toContain('Explain the plan.');
  });
});
