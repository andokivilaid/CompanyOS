import { Window } from 'happy-dom';
import { afterEach, describe, expect, test } from 'bun:test';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { sessionLogOfV1Rows, sessionLogTurns, type SessionLogTurn } from '@kortix/sdk';

import { TranscriptTurnRow } from '../index';
import { useUserPreferencesStore } from '../../internal/stores/user-preferences-store';

/**
 * "Fold finished work" (Appearance, KRTX-5238). Off by default: every step of a reply stays in
 * view. On: a settled turn's steps and interim words fold under one "Worked for" line, and its
 * final words stay open. A turn still working never folds.
 */
type V1MessageRow = Parameters<typeof sessionLogOfV1Rows>[2][number];

const rows: V1MessageRow[] = [
  {
    info: { id: 'ask', sessionID: 'ws', role: 'user', agent: 'build', model: { providerID: 'test', modelID: 'test' }, time: { created: 1_000 } },
    parts: [{ id: 'ask-text', sessionID: 'ws', messageID: 'ask', type: 'text', text: 'Check the synthetic build.' }],
  },
  {
    info: { id: 'answer', sessionID: 'ws', role: 'assistant', agent: 'build', modelID: 'test', providerID: 'test', mode: 'build', path: { cwd: '/', root: '/' }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, parentID: 'ask', time: { created: 2_000, completed: 75_000 } },
    parts: [
      { id: 'interim', sessionID: 'ws', messageID: 'answer', type: 'text', text: 'Running the synthetic check first.' },
      { id: 'bash', sessionID: 'ws', messageID: 'answer', type: 'tool', callID: 'call-bash', tool: 'bash', state: { status: 'completed', input: { command: 'echo synthetic' }, output: 'synthetic', title: 'Run the synthetic check', metadata: {}, time: { start: 3_000, end: 9_000 } } },
      { id: 'final', sessionID: 'ws', messageID: 'answer', type: 'text', text: 'The synthetic build passes.' },
    ],
  },
];

const turn: SessionLogTurn = sessionLogTurns(sessionLogOfV1Rows('p', 'ws', rows).threads[0]!)[0]!;

const browser = new Window();
Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
Object.defineProperty(globalThis, 'document', { value: browser.document, configurable: true });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
let mounted: ReactTestRenderer | undefined;

function render(working = false, shown = turn): ReactTestInstance {
  act(() => {
    mounted = create(
    createElement(QueryClientProvider, { client: new QueryClient() },
      createElement(TranscriptTurnRow, {
        turnId: shown.id,
        viewportClassName: '',
        suppressed: false,
        showBusyRow: false,
        turn: shown,
        turnOutcome: {},
        isLast: true,
        ownsPlan: false,
        sessionId: 's',
        sessionStatus: undefined,
        permissions: [],
        questions: [],
        sessionWorking: working,
        isWorkingTurn: working,
        suppressBusyIndicator: false,
        awaitingUser: false,
        pending: false,
        isFirstTurn: false,
        onPermissionReply: () => Promise.resolve(),
        onRewind: () => undefined,
        rewindDisabled: false,
        fullTextState: 'idle',
        onLoadFullText: () => undefined,
        modelOptions: 2,
      }),
    ),
    );
  });
  return mounted!.root;
}

const setFold = (fold: boolean) =>
  useUserPreferencesStore.setState((s) => ({ preferences: { ...s.preferences, foldFinishedWork: fold } }));

afterEach(() => {
  act(() => mounted?.unmount());
  setFold(false);
});

const folds = (root: ReactTestInstance) => root.findAll((node) => node.type === 'button' && node.props['data-testid'] === 'turn-work-fold');
const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');
/** Is the segment that holds `text` hidden? Its wrapper carries `hidden`. */
const hiddenText = (root: ReactTestInstance, text: string) =>
  root.findAll((node) => node.type === 'div' && typeof node.props.className === 'string' && /(^| )hidden( |$)/.test(node.props.className))
    .some((node) => textOf(node).includes(text));

describe('Fold finished work', () => {
  test('off by default: no "Worked for" line, every step in view', () => {
    const root = render();
    expect(folds(root)).toHaveLength(0);
    expect(hiddenText(root, 'Running the synthetic check first.')).toBe(false);
  });

  test('on: one closed "Worked for" line over the steps and interim words; the answer stays open', () => {
    setFold(true);
    const root = render();
    const [fold] = folds(root);
    expect(folds(root)).toHaveLength(1);
    expect(textOf(fold!)).toBe('Worked for 1m 14s');
    expect(fold!.props['aria-expanded']).toBe(false);
    expect(hiddenText(root, 'Running the synthetic check first.')).toBe(true);
    expect(hiddenText(root, 'The synthetic build passes.')).toBe(false);
    // Opening the line shows the work.
    act(() => fold!.props.onClick());
    expect(folds(root)[0]!.props['aria-expanded']).toBe(true);
    expect(hiddenText(root, 'Running the synthetic check first.')).toBe(false);
    // `aria-controls` names the folded segments, and each id is in the tree.
    const controls = String(folds(root)[0]!.props['aria-controls'] ?? '').split(' ').filter(Boolean);
    expect(controls.length).toBeGreaterThan(0);
    for (const id of controls) expect(root.findAll((node) => node.props.id === id)).toHaveLength(1);
  });

  test('on, an answer with no steps keeps all its words in view', () => {
    setFold(true);
    const [ask, answer] = rows;
    const words = answer!.parts.filter((part) => part.type === 'text');
    const root = render(false, sessionLogTurns(sessionLogOfV1Rows('p', 'ws', [ask!, { ...answer!, parts: words }]).threads[0]!)[0]!);
    expect(folds(root)).toHaveLength(0);
    expect(textOf(root)).toContain('Running the synthetic check first.');
    expect(hiddenText(root, 'Running the synthetic check first.')).toBe(false);
  });

  test('on, while the turn works: nothing folds', () => {
    setFold(true);
    expect(folds(render(true))).toHaveLength(0);
  });
});
