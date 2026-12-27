import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { sessionLogOfV1Rows, sessionLogTurns, sessionLogTurnSegments, type SessionLogTurn } from '@kortix/sdk';

import { TranscriptTurnRow } from '../index';
import { turnErrorSegmentIndex } from './transcript';

/**
 * KRTX-5238: a turn's error sits where the turn failed. A turn whose first reply failed and that
 * went on with another reply shows the failure between the two, not under the later work.
 */
type V1MessageRow = Parameters<typeof sessionLogOfV1Rows>[2][number];

const FAILED = { name: 'APIError', data: { message: 'Synthetic provider refused the request.', statusCode: 400, isRetryable: false } };
const assistant = (id: string, created: number, extra: Record<string, unknown> = {}) => ({
  id, sessionID: 'ep', role: 'assistant' as const, agent: 'build', modelID: 'test', providerID: 'test', mode: 'build',
  path: { cwd: '/', root: '/' }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  parentID: 'ask', time: { created, completed: created + 1_000 }, ...extra,
});

const rows: V1MessageRow[] = [
  {
    info: { id: 'ask', sessionID: 'ep', role: 'user', agent: 'build', model: { providerID: 'test', modelID: 'test' }, time: { created: 1_000 } },
    parts: [{ id: 'ask-text', sessionID: 'ep', messageID: 'ask', type: 'text', text: 'Check the synthetic build.' }],
  },
  {
    info: assistant('first', 2_000, { error: FAILED }),
    parts: [
      { id: 'first-bash', sessionID: 'ep', messageID: 'first', type: 'tool', callID: 'call-first', tool: 'bash', state: { status: 'completed', input: { command: 'echo first' }, output: 'first', title: 'First attempt', metadata: {}, time: { start: 2_100, end: 2_500 } } },
    ],
  },
  {
    info: assistant('second', 4_000),
    parts: [
      { id: 'second-bash', sessionID: 'ep', messageID: 'second', type: 'tool', callID: 'call-second', tool: 'bash', state: { status: 'completed', input: { command: 'echo second' }, output: 'second', title: 'Second attempt', metadata: {}, time: { start: 4_100, end: 4_500 } } },
      { id: 'second-text', sessionID: 'ep', messageID: 'second', type: 'text', text: 'The second attempt passed.' },
    ],
  },
];

const turn: SessionLogTurn = sessionLogTurns(sessionLogOfV1Rows('p', 'ep', rows).threads[0]!)[0]!;
/** The same turn when the failed reply is the last one. */
const endedOnFailure: SessionLogTurn = sessionLogTurns(sessionLogOfV1Rows('p', 'ep', rows.slice(0, 2)).threads[0]!)[0]!;

function render(t: SessionLogTurn): string {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client: new QueryClient() },
      createElement(TranscriptTurnRow, {
        turnId: t.id, viewportClassName: '', suppressed: false, showBusyRow: false, turn: t, turnOutcome: {},
        isLast: true, ownsPlan: false, sessionId: 's', sessionStatus: undefined, permissions: [], questions: [],
        sessionWorking: false, isWorkingTurn: false, suppressBusyIndicator: false, awaitingUser: false, pending: false,
        isFirstTurn: false, onPermissionReply: () => Promise.resolve(), onRewind: () => undefined, rewindDisabled: false,
        fullTextState: 'idle', onLoadFullText: () => undefined, modelOptions: 2,
      }),
    ),
  );
}

describe('a turn error sits where the turn failed', () => {
  test('a failed reply followed by another: the error goes after the run of steps both attempts share, before the later words', () => {
    const segments = sessionLogTurnSegments(turn.blocks, {});
    // Both attempts' commands read as one run of steps; the later reply's words follow it.
    expect(segments.map((segment) => segment.kind)).toEqual(['burst', 'text']);
    expect(turnErrorSegmentIndex(turn, segments)).toBe(1);
  });

  test('the failed reply is the last one: the error goes after the steps and the answer', () => {
    expect(turnErrorSegmentIndex(endedOnFailure, sessionLogTurnSegments(endedOnFailure.blocks, {}))).toBeNull();
  });

  test('rendered: the error reads between the failed attempt and the later answer, once', () => {
    const html = render(turn);
    const error = html.indexOf('Synthetic provider refused the request.');
    expect(error).toBeGreaterThan(-1);
    expect(error).toBeGreaterThan(html.indexOf('echo second'));
    expect(error).toBeLessThan(html.indexOf('The second attempt passed.'));
  });

  test('rendered: a turn that ended on its failure shows the error after its steps', () => {
    const html = render(endedOnFailure);
    expect(html).toContain('Synthetic provider refused the request.');
    expect(html.indexOf('Synthetic provider refused the request.')).toBeGreaterThan(html.indexOf('echo first'));
  });
});
