import { SESSION_LOG_MINOR, SESSION_LOG_SCHEMA, sessionLogTurns, toolCallBlock, type SessionLogMessage, type SessionLogTurn, type ToolPart } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { TooltipProvider } from '../../primitives/tooltip';
import { IntlTestProvider } from '../../test-utils/intl';
import '../tool/tools/register';
import { messageWorkerIds } from './show-work';
import { messageOnlySegments, SessionTurn, TranscriptTurnRow } from './transcript';
import { TranscriptRowsContext, type TranscriptRows } from './transcript-rows';

// A space thread with `chat` on (`TranscriptRows.messagesOnly`): the thread shows
// the person's messages and the agent's words and deliverables, never its work.

function message(id: string, role: 'user' | 'assistant', blocks: SessionLogMessage['blocks'], extra: Partial<SessionLogMessage> = {}): SessionLogMessage {
  return {
    schema: SESSION_LOG_SCHEMA, v: SESSION_LOG_MINOR, message_id: id, thread_id: 'synthetic', seq: 1,
    role, kind: 'turn', status: 'complete', in_context: true, model: null, usage: null,
    finish: null, error: null, created_at: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:00:30Z',
    producer: { harness: 'pi', harness_version: '1', adapter_version: '1' }, blocks, ...extra,
  };
}

function call(id: string, name: string, input: Record<string, unknown>, output: string): SessionLogMessage['blocks'][number] {
  return {
    type: 'tool_call', id, call_id: id, name, kind: 'other', input, status: 'complete',
    result: { content: [{ type: 'text', text: output }], is_error: false },
    started_at: '2026-01-01T00:00:01Z', ended_at: '2026-01-01T00:00:20Z',
  };
}

function turnOf(messages: SessionLogMessage[]): SessionLogTurn {
  const [turn] = sessionLogTurns({
    schema: SESSION_LOG_SCHEMA, v: SESSION_LOG_MINOR, thread_id: 'synthetic', parent_thread_id: null, spawned_by: null,
    agent: null, title: null, created_at: '', messages,
  });
  if (!turn) throw new Error('Missing synthetic turn');
  return turn;
}

const ROWS: TranscriptRows = {
  agent: 'Kortix',
  owner: { name: 'Thread Owner', email: 'owner@example.test', avatarUrl: null },
  unknownAuthor: 'Someone',
};

function render(turn: SessionLogTurn, rows: TranscriptRows, working = false, pendingDelivery = false): string {
  return renderToStaticMarkup(
    <IntlTestProvider locale="en" onError={() => {}}>
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          <TranscriptRowsContext.Provider value={rows}>
            <SessionTurn
              turn={turn} turnOutcome={{}} sessionId="synthetic" sessionStatus={undefined} isLast ownsPlan={false}
              permissions={[]} questions={[]} sessionWorking={working} isWorkingTurn={working}
              suppressBusyIndicator={false} awaitingUser={false} pendingDelivery={pendingDelivery} pending={false} isFirstTurn
              onPermissionReply={async () => {}} onRewind={() => {}} rewindDisabled
            />
          </TranscriptRowsContext.Provider>
        </TooltipProvider>
      </QueryClientProvider>
    </IntlTestProvider>,
  );
}

const rowCount = (html: string) => html.match(/data-slot="message-row"/g)?.length ?? 0;

describe('messages-only thread rows', () => {
  const worked = turnOf([
    message('prompt', 'user', [{ type: 'text', id: 'q', text: 'Summarize the synthetic report' }]),
    message('reply', 'assistant', [
      { type: 'reasoning', id: 'think', text: 'Synthetic private reasoning' },
      call('sh-1', 'bash', { command: 'cat synthetic-notes.txt' }, 'synthetic notes'),
      { type: 'text', id: 'interim', text: 'Synthetic interim narration' },
      call('show-1', 'show', { items: [{ type: 'file', path: '/workspace/synthetic-report.pdf', title: 'synthetic-report.pdf' }] }, ''),
      { type: 'text', id: 'answer', text: 'Synthetic final answer' },
    ], { reply_to: 'prompt' }),
  ]);

  test('a settled turn shows the prompt, the agent\'s words in order (its interim sentences too), the deliverable and the final answer, and no work', () => {
    const html = render(worked, { ...ROWS, messagesOnly: true });
    expect(html).toContain('Summarize the synthetic report');
    expect(html).toContain('Synthetic final answer');
    expect(html).toContain('synthetic-report.pdf');
    expect(html).not.toContain('group/work');
    expect(html).not.toContain('Worked');
    expect(html).not.toContain('cat synthetic-notes.txt');
    // Its words stay after it finished, where it said them: before the deliverable and the final answer.
    expect(html).toContain('Synthetic interim narration');
    expect(html.indexOf('Synthetic interim narration')).toBeLessThan(html.indexOf('Synthetic final answer'));
    expect(html).not.toContain('Synthetic private reasoning');
    expect(rowCount(html)).toBe(2);
  });

  test('without the mode the same turn reads in call order: its steps, its words, the final answer, nothing folded (KRTX-5238)', () => {
    const html = render(worked, ROWS);
    expect(html).not.toContain('Worked for');
    const steps = html.indexOf('group/burst');
    const interim = html.indexOf('Synthetic interim narration');
    const final = html.indexOf('Synthetic final answer');
    expect(steps).toBeGreaterThan(-1);
    expect(interim).toBeGreaterThan(steps);
    expect(final).toBeGreaterThan(interim);
  });

  test('a settled turn that said nothing draws no agent row', () => {
    const silent = turnOf([
      message('prompt', 'user', [{ type: 'text', id: 'q', text: 'Tidy the synthetic folder' }]),
      message('reply', 'assistant', [call('sh-1', 'bash', { command: 'rm synthetic.tmp' }, '')], { reply_to: 'prompt' }),
    ]);
    const html = render(silent, { ...ROWS, messagesOnly: true });
    expect(html).toContain('Tidy the synthetic folder');
    expect(html).not.toContain('rm synthetic.tmp');
    expect(rowCount(html)).toBe(1);
    expect(rowCount(render(silent, ROWS))).toBe(2);
  });

  test('a turn with no reply yet: the dots in messages only, nothing in a full thread (KRTX-6060)', () => {
    const sent = turnOf([message('prompt', 'user', [{ type: 'text', id: 'q', text: 'Check the synthetic build' }])]);
    const dots = render(sent, { ...ROWS, messagesOnly: true }, true);
    expect(dots).toContain('data-testid="typing-indicator"');
    expect(rowCount(dots)).toBe(2);
    // No "Thinking" and no empty agent row standing where a thought may come.
    const full = render(sent, ROWS, true);
    expect(full).toContain('Check the synthetic build');
    expect(full).not.toContain('Thinking');
    expect(rowCount(full)).toBe(1);
  });

  test('a working turn shows one busy row and no tool rows', () => {
    const live = turnOf([
      message('prompt', 'user', [{ type: 'text', id: 'q', text: 'Check the synthetic build' }]),
      message('reply', 'assistant', [
        { ...call('sh-1', 'bash', { command: 'make synthetic' }, ''), status: 'running', result: undefined, ended_at: undefined } as SessionLogMessage['blocks'][number],
      ], { reply_to: 'prompt', status: 'streaming', completed_at: null }),
    ]);
    const html = render(live, { ...ROWS, messagesOnly: true }, true);
    expect(html).toContain('Check the synthetic build');
    expect(html).not.toContain('make synthetic');
    expect(rowCount(html)).toBe(2);
    // The busy row reads like a person typing, never "Thinking" or a tool phrase.
    expect(html).toContain('data-testid="typing-indicator"');
    expect(html).toContain('Kortix is typing…');
    expect(html).not.toContain('Thinking');
    expect(html).not.toContain('session-busy-indicator');
      // The control: without the mode the running call is a row.
    expect(render(live, ROWS, true)).toContain('make synthetic');
    expect(render(live, ROWS, true)).not.toContain('typing-indicator');
  });

  test('a prompt still on its way holds the orb still and never reads as typing (KRTX-6061)', () => {
    const waiting = turnOf([message('prompt', 'user', [{ type: 'text', id: 'q', text: 'Check the synthetic build' }])]);
    const html = render(waiting, { ...ROWS, messagesOnly: true }, true, true);
    expect(html).toContain('data-testid="typing-indicator"');
    expect(html).toContain('aria-label="Starting…"');
    expect(html).not.toContain('Kortix is typing…');
    expect(render(waiting, { ...ROWS, messagesOnly: true }, true)).toContain('aria-label="Kortix is typing…"');
  });

  test('a finished answer above a prompt on its way does not type', () => {
    const html = render(worked, { ...ROWS, messagesOnly: true }, true, true);
    expect(html).toContain('aria-label="Starting…"');
    expect(html).not.toContain('Kortix is typing…');
  });

  test('a turn with an open reply works, although its acceptance never arrived', () => {
    const replied = turnOf([
      message('prompt', 'user', [{ type: 'text', id: 'q', text: 'Check the synthetic build' }]),
      message('reply', 'assistant', [
        { ...call('sh-1', 'bash', { command: 'make synthetic' }, ''), status: 'running', result: undefined, ended_at: undefined } as SessionLogMessage['blocks'][number],
      ], { reply_to: 'prompt', status: 'streaming', completed_at: null }),
    ]);
    expect(render(replied, { ...ROWS, messagesOnly: true }, true, true)).toContain('aria-label="Kortix is typing…"');
  });

  test("the session's own row under a turn says it starts, then that the agent types", () => {
    const row = (pendingDelivery: boolean) =>
      renderToStaticMarkup(
        <IntlTestProvider locale="en" onError={() => {}}>
          <QueryClientProvider client={new QueryClient()}>
            <TooltipProvider>
              <TranscriptRowsContext.Provider value={{ ...ROWS, messagesOnly: true }}>
                <TranscriptTurnRow
                  turn={worked} turnId={worked.id} turnOutcome={{}} sessionId="synthetic" sessionStatus={undefined} isLast ownsPlan={false}
                  permissions={[]} questions={[]} sessionWorking={false} isWorkingTurn={false} pendingDelivery={pendingDelivery}
                  suppressBusyIndicator={false} awaitingUser={false} pending={false} isFirstTurn viewportClassName="" suppressed={false}
                  showBusyRow fullTextState="idle" onLoadFullText={() => {}}
                  onPermissionReply={async () => {}} onRewind={() => {}} rewindDisabled
                />
              </TranscriptRowsContext.Provider>
            </TooltipProvider>
          </QueryClientProvider>
        </IntlTestProvider>,
      );
    expect(row(true)).toContain('aria-label="Starting…"');
    expect(row(false)).toContain('aria-label="Kortix is typing…"');
  });

  test('a settled message never offers "Show work": the work stays out of the chat', () => {
    const html = render(worked, { ...ROWS, messagesOnly: true });
    expect(html).not.toContain('data-slot="show-work"');
    expect(html).not.toContain('Show work');
    expect(html).not.toContain('cat synthetic-notes.txt');
  });

  test("a talk-only answer to a worker's report is one row; the report itself is no row", () => {
    const report = turnOf([
      message('prompt', 'user', [{
        type: 'text', id: 'q', synthetic: true,
        text: '<kortix_system type="session-report"><session-report><session-id>ses_synthworker1</session-id><status>COMPLETE</status><project>p</project><prompt>Find a synthetic flight</prompt><result><task_result>Synthetic flight found</task_result></result></session-report></kortix_system>',
      }]),
      message('reply', 'assistant', [{ type: 'text', id: 'answer', text: 'Found one for you.' }], { reply_to: 'prompt' }),
    ]);
    const html = render(report, { ...ROWS, messagesOnly: true, front: true });
    expect(html).toContain('Found one for you.');
    expect(html).not.toContain('Synthetic flight found');
    expect(rowCount(html)).toBe(1);
    expect(html).not.toContain('data-slot="show-work"');
  });
});

function agentCall(id: string, child: string): SessionLogMessage['blocks'][number] {
  return toolCallBlock({
    type: 'tool', id, tool: 'agent', callID: id,
    state: {
      status: 'completed', input: { subagent_type: 'mykortix', name: 'flight-search', description: 'Find a flight', prompt: 'Find a synthetic flight' },
      output: 'started', title: 'Find a flight', metadata: { sessionId: child, background: true }, time: { start: 1, end: 2 },
    },
  } as unknown as ToolPart);
}

describe('worker ids and talk-only rows', () => {
  test('a talk-only message opens every worker its turn started or answers, each once', () => {
    const blocks = [
      agentCall('ag-1', 'ses_synthworker1'),
      agentCall('ag-2', 'ses_synthworker2'),
      agentCall('ag-3', 'ses_synthworker1'),
      { type: 'text', id: 't', text: 'On it.' } as SessionLogMessage['blocks'][number],
    ];
    expect(messageWorkerIds(blocks, [])).toEqual(['ses_synthworker1', 'ses_synthworker2']);
    // A worker's run-end report names its session: the answer to it opens that worker.
    expect(messageWorkerIds([], ['ses_synthworker3', null, undefined, 'ses_synthworker3'])).toEqual(['ses_synthworker3']);
    expect(messageWorkerIds([{ type: 'text', id: 't', text: 'Hi.' } as SessionLogMessage['blocks'][number]], [])).toEqual([]);
  });

  test("another session's message is no row; the agent's answer to it is", () => {
    const peer = turnOf([
      message('prompt', 'user', [{
        type: 'text', id: 'q', synthetic: true,
        text: '[message from reviewer · session 3f2a1b9c · #m_synth]\n\nSynthetic peer text\n\n---\nfooter',
      }]),
      message('reply', 'assistant', [{ type: 'text', id: 'answer', text: 'Synthetic reply to the person' }], { reply_to: 'prompt' }),
    ]);
    const html = render(peer, { ...ROWS, messagesOnly: true });
    expect(html).not.toContain('Synthetic peer text');
    expect(html).not.toContain('reviewer');
    expect(html).toContain('Synthetic reply to the person');
    expect(rowCount(html)).toBe(1);
    expect(render(peer, ROWS)).toContain('reviewer');
  });

  test("an agent's post into the space thread (`kortix spaces post --thread`) is a row in a messages-only thread", () => {
    const post = turnOf([
      message('prompt', 'user', [{
        type: 'text', id: 'q', synthetic: true,
        text: '[message from launch-weather · session 3f2a1b9c · #m_synth · post in this space]\n\nTomorrow looks dry too.\n\n---\nfooter',
      }]),
    ]);
    const html = render(post, { ...ROWS, messagesOnly: true });
    expect(html).toContain('Tomorrow looks dry too.');
    expect(html).toContain('launch-weather');
    expect(html).not.toContain('footer');
    expect(rowCount(html)).toBe(1);
  });
});

describe('messages only: a blank text segment', () => {
  // The router writes an empty text before a hand-off. Drawn, it was an empty
  // element first in the message column, and the words after it took the gap.
  test('is not drawn; the words are', () => {
    const text = (id: string, value: string) => ({ kind: 'text' as const, block: { type: 'text', id, text: value } }) as never;
    for (const working of [false, true]) {
      const kept = messageOnlySegments([text('t1', '\n\n'), text('t2', 'On it.')], { working, permissions: [] });
      expect(kept.map((segment) => (segment as { block: { text: string } }).block.text)).toEqual(['On it.']);
    }
  });
});

describe('messages only: a connector sign-in', () => {
  // The Connect card draws under the call that started the sign-in. A space
  // thread with `chat` on hides the work, never the card the person must click.
  test('the call that started it stays, working or settled; a failed one does not', () => {
    const connect = call('c1', 'bash', { command: 'kortix connectors connect gmail' }, 'Open the sign-in link.');
    const failed = { ...call('c2', 'bash', { command: 'kortix connectors connect notion' }, 'Connector not found'), result: { content: [], is_error: false, exit_code: 1 } };
    const standalone = (block: unknown) => ({ kind: 'standalone' as const, block }) as never;
    const text = { kind: 'text' as const, block: { type: 'text', id: 't1', text: 'Click Connect on the card.' } } as never;
    for (const working of [false, true]) {
      const kept = messageOnlySegments([standalone(connect), standalone(failed), text], { working, permissions: [] });
      expect(kept.map((segment) => (segment as { block: { id: string } }).block.id)).toEqual(['c1', 't1']);
    }
  });
});

describe('messages only: a schedules list that names a held follow-up', () => {
  // "Why didn't you remind me?": the list call carries the paused card, so it stays in view.
  const listed = (id: string, scheduling: unknown) =>
    call(id, 'kortix_schedules', { action: 'list' }, JSON.stringify({
      ok: true, tool: 'kortix_schedules', action: 'list', card: { title: '1 follow-up', status: 'done' },
      data: { ...(scheduling ? { scheduling } : {}), follow_ups: [{ id: 'reminder.0123456789ab', text: 'Remind me', state: 'active' }], wake_ons: [], schedules: [] },
    }));
  test('a list taken while paused, or an older list (no scheduling), stays only while the project pauses now', () => {
    const standalone = (block: unknown) => ({ kind: 'standalone' as const, block }) as never;
    const old = listed('c1', null);
    const paused = listed('c2', { paused: true, account_paused: true, project_paused: false });
    const running = listed('c3', { paused: false, account_paused: false, project_paused: false });
    for (const working of [false, true]) {
      const ids = (schedulingPaused: boolean) =>
        messageOnlySegments([standalone(old), standalone(paused), standalone(running)], { working, permissions: [], schedulingPaused }).map(
          (segment) => (segment as { block: { id: string } }).block.id,
        );
      expect(ids(true)).toEqual(['c1', 'c2']);
      expect(ids(false)).toEqual([]);
    }
  });
});

describe('fold finished work: a call whose paused alert may show stays open', () => {
  // Settled, "Worked for" folds the steps; the alert's Resume and "Run just this one" must stay reachable.
  test('the standalone schedules call leaves the fold; the burst stays folded; nothing left folds to null', async () => {
    const { keepPauseCardsOpen } = await import('../tool/scheduling-pause-notice');
    const remind = call('c1', 'kortix_schedules', { action: 'follow_up' }, JSON.stringify({
      ok: true, tool: 'kortix_schedules', action: 'follow_up', card: { title: 'Follow-up set: in 30s', status: 'done' },
      data: { id: 'reminder.0123456789ab' },
    }));
    const read = call('c2', 'read', { path: 'a.txt' }, 'hi');
    const standalone = { kind: 'standalone' as const, block: remind } as never;
    const burst = { kind: 'burst' as const, blocks: [read] } as never;
    const final = { kind: 'text' as const, block: { type: 'text', id: 't1', text: 'Reminder set.' } } as never;
    const split = keepPauseCardsOpen({ work: [burst, standalone], hoisted: [], final: [final] });
    expect(split?.work).toEqual([burst]);
    expect(split?.hoisted).toEqual([standalone]);
    expect(keepPauseCardsOpen({ work: [standalone], hoisted: [], final: [final] })).toBeNull();
    expect(keepPauseCardsOpen({ work: [burst], hoisted: [], final: [final] })?.work).toEqual([burst]);
  });
});
