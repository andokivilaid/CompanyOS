import { Window } from 'happy-dom';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { sessionLogOfV1Rows, sessionLogTurns } from '@kortix/sdk';

import { UnifiedMarkdown } from '../../markdown/index';

import { TurnAssistantBlock } from '../index';
import { ThrottledMarkdown } from '../turn/throttled-markdown';
import { SessionTurn } from './transcript';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
// The streaming cadence paces on animation frames; Bun has none. Scoped to this file, so no other test sees them.
const hadFrames = typeof globalThis.requestAnimationFrame === 'function';
beforeAll(() => {
  if (hadFrames) return;
  globalThis.requestAnimationFrame = ((fn: FrameRequestCallback) => setTimeout(() => fn(performance.now()), 16)) as never;
  globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as never;
});
afterAll(() => {
  if (hadFrames) return;
  delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
  delete (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;
});

const RESPONSE = 'Here are the options.\n\n- One\n- Two\n\n<kortix_system type="note">internal</kortix_system>';
const t = Object.assign((key: string) => key, { raw: (key: string) => key }) as never;

/** A text-only turn (no steps), streaming or settled; `inline` uses the text-and-questions flow. */
const BLOCK = { type: 'text', id: 'p1', text: RESPONSE };
function turn(working: boolean, inline: boolean) {
  const parts = [{ type: 'text', id: 'p1', block: BLOCK }];
  // While working, the response's one text block is the open one (`useTurnModelState`).
  const openText = working ? { block: BLOCK, messageId: 'm1' } : null;
  return (
    <TurnAssistantBlock
      turn={sessionLogTurns(sessionLogOfV1Rows('project', 'session', [
        { info: { id: 'u1', sessionID: 'session', agent: 'build', model: { providerID: 'test', modelID: 'test' }, role: 'user', time: { created: 1 } }, parts: [] },
      ]).threads[0])[0]}
      model={{ working, openText, hasSteps: false, hasReasoning: false, response: RESPONSE } as never}
      answered={{ shouldUseInlineContent: inline, inlineContentParts: inline ? parts : null, answeredQuestionCalls: [] } as never}
      userContent={{ commandOutput: null } as never}
      tHardcodedUi={t}
    />
  );
}

let mounted: ReactTestRenderer | null = null;
afterEach(async () => {
  await act(async () => mounted?.unmount());
  mounted = null;
});

/** `UnifiedMarkdown` is a memo: its fiber carries the inner component as `type`. */
const markdownOf = (renderer: ReactTestRenderer) => renderer.root.find((node) => node.type === (UnifiedMarkdown as unknown as { type: unknown }).type);
/** The markdown's root element: a host node, as its DOM node would be. */
const rootOf = (renderer: ReactTestRenderer) =>
  renderer.root.find((node) => node.type === 'div' && String(node.props.className).includes('kortix-markdown'));
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 1500)));

describe('the turn response keeps one component tree across the turn end', () => {
  for (const inline of [false, true]) {
    test(`${inline ? 'inline text flow' : 'settled response'}: the markdown instance survives streaming → settled`, async () => {
      await act(async () => {
        mounted = create(turn(true, inline));
      });
      await settle();
      const streaming = markdownOf(mounted!);
      const root = rootOf(mounted!);
      expect(streaming.props.isStreaming).toBe(true);

      await act(async () => mounted!.update(turn(false, inline)));
      await settle();
      const settled = markdownOf(mounted!);
      // The same fibers: React kept the subtree, so a generative UI block inside it does not remount.
      expect(settled).toBe(streaming);
      expect(rootOf(mounted!)).toBe(root);
      expect(settled.props.isStreaming).toBe(false);
      // Settled, the text renders as SandboxUrlDetector did: system tags stripped.
      expect(JSON.stringify(mounted!.toJSON())).not.toContain('internal');
    });
  }
});

type V1Row = Parameters<typeof sessionLogOfV1Rows>[2][number];
const text = (id: string, words: string) => ({ id, sessionID: 'session', messageID: 'a1', type: 'text' as const, text: words });
const FIRST = text('p1', 'First synthetic words.');
const SECOND = text('p2', 'Second synthetic words.');
const CALL = { id: 'c1', sessionID: 'session', messageID: 'a1', type: 'tool' as const, callID: 'call-1', tool: 'bash', state: { status: 'running' as const, input: { command: 'echo synthetic' }, time: { start: 3 } } };

/** The real turn, with the reply's parts as they stand; `completed` settles it. */
function sessionTurn(parts: V1Row['parts'], completed?: number) {
  const rows: V1Row[] = [
    { info: { id: 'u1', sessionID: 'session', agent: 'build', model: { providerID: 'test', modelID: 'test' }, role: 'user', time: { created: 1 } }, parts: [] },
    { info: { id: 'a1', sessionID: 'session', role: 'assistant', agent: 'build', modelID: 'test', providerID: 'test', mode: 'build', path: { cwd: '/', root: '/' }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, parentID: 'u1', time: { created: 2, completed } }, parts },
  ];
  const working = completed === undefined;
  return (
    <QueryClientProvider client={client}>
      <SessionTurn
        turn={sessionLogTurns(sessionLogOfV1Rows('project', 'session', rows).threads[0])[0]}
        turnOutcome={{}} isLast ownsPlan={false} sessionId="session" sessionStatus={undefined} permissions={[]} questions={[]}
        sessionWorking={working} isWorkingTurn={working} workingRowTurnId={working ? 'u1' : undefined} suppressBusyIndicator={false} awaitingUser={false}
        pending={false} isFirstTurn={false} rewindDisabled={false} onPermissionReply={async () => {}} onRewind={() => {}}
      />
    </QueryClientProvider>
  );
}
const client = new QueryClient();

test('the first words keep their markdown instance when more words, a tool and the end of the turn arrive', async () => {
  const browser = new Window();
  Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: browser.document, configurable: true });
  const markdowns = () => mounted!.root.findAll((node) => node.type === (ThrottledMarkdown as unknown as { type: unknown }).type);
  await act(async () => {
    mounted = create(sessionTurn([FIRST]));
  });
  const [first] = markdowns();
  expect(first.props.content).toBe(FIRST.text);

  for (const [parts, completed, words] of [
    [[FIRST, SECOND], undefined, [FIRST.text, SECOND.text]],
    [[FIRST, SECOND, CALL], undefined, [FIRST.text, SECOND.text]],
    [[FIRST, SECOND], 4, [FIRST.text, SECOND.text]],
  ] as const) {
    await act(async () => mounted!.update(sessionTurn([...parts], completed)));
    expect(markdowns()[0] === first).toBe(true);
    expect(markdowns().map((node) => node.props.content)).toEqual([...words]);
  }
});

test('a thought with no words leaves no gap above the answer', async () => {
  await act(async () => {
    mounted = create(sessionTurn([{ id: 'r1', sessionID: 'session', messageID: 'a1', type: 'reasoning', text: '', time: { start: 2, end: 3 } }, FIRST], 4));
  });
  const [answer] = mounted!.root.findAll((node) => node.type === (ThrottledMarkdown as unknown as { type: unknown }).type);
  let column = answer.parent;
  while (column && !(column.type === 'div' && /gap-3/.test(String(column.props.className)))) column = column.parent;
  const cells = column!.findAll((node) => node.type === 'div' && /(^| )min-w-0/.test(String(node.props.className)) && !node.findAll((child) => child !== node && typeof child.type === 'string').length);
  // The empty cell is hidden, so the column's gap skips it.
  expect(cells.map((cell) => /(^| )empty:hidden( |$)/.test(String(cell.props.className)))).toEqual([true]);
});

const thought = (id: string, words: string, end?: number) => ({ id, sessionID: 'session', messageID: 'a1', type: 'reasoning' as const, text: words, time: { start: 2, end } });
const RECALL = { ...CALL, id: 'c2', callID: 'call-2', tool: 'memory_search' };
test.each([
  ['a closed thought', [thought('r1', 'Synthetic plan.', 3)], 1],
  ['a closed thought, then a call with no row', [thought('r1', 'Synthetic plan.', 3), RECALL], 1],
  ['a closed thought, then one before its first word', [thought('r1', 'Synthetic plan.', 3), thought('r2', '')], 1],
  ['a call with no row', [RECALL], 1],
  ['an open thought', [thought('r1', 'Synthetic plan.')], 0],
  ['a thought before its first word', [thought('r1', '')], 0],
  ['a running tool', [thought('r1', 'Synthetic plan.', 3), CALL], 0],
] as const)('a working turn shows Working unless its last row already shows progress: %s', (_name, parts, rows) => {
  expect(renderToStaticMarkup(sessionTurn([...parts])).split('data-testid="session-working-row"')).toHaveLength(rows + 1);
});
