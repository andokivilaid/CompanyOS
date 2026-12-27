import { describe, expect, test } from 'bun:test';
import { SESSION_LOG_EVENTS, SessionLogMessageSchema } from '@kortix/api-contract/session-log';
import { parseSse, sseFrame, StreamTranslator, toSessionLogMessage, type MpMessage, type RuntimeFrame } from './translate';

const T = 'ses_test';
const at = '2026-12-11T10:00:00.000Z';

const user = (seq: number, rev: number, text = 'hi'): MpMessage => ({
  id: `msg_${rev}`, seq, role: 'user', status: 'complete', blocks: [{ type: 'text', text }], created_at: at, updated_at: at, rev,
});
const reply = (seq: number, rev: number, over: Partial<MpMessage> = {}): MpMessage => ({
  id: `msg_a${seq}`, seq, role: 'assistant', status: 'streaming', blocks: [{ type: 'text', text: 'hello' }], created_at: at, updated_at: at, rev, ...over,
});

/** Every frame a translator writes must parse under the contract's own schema for its type. */
function valid(frames: RuntimeFrame[]) {
  for (const f of frames) {
    const schema = (SESSION_LOG_EVENTS as Record<string, { parse: (x: unknown) => unknown }>)[f.type];
    if (schema) schema.parse(f.payload);
  }
  return frames;
}

describe('toSessionLogMessage', () => {
  test('a user message: kortix.session/2, the Kortix id the prompt carried, a text block', () => {
    const m = toSessionLogMessage(user(1, 3, 'what is 2+2'), T, new Map([['msg_3', 'msg_kortix_1']]));
    SessionLogMessageSchema.parse(m);
    expect(m).toMatchObject({ message_id: 'msg_kortix_1', thread_id: T, seq: 1, role: 'user', status: 'complete', finish: null });
    expect(m.blocks).toEqual([{ id: 'msg_kortix_1:0', type: 'text', text: 'what is 2+2' }]);
  });

  test('a finished response with a tool call: kinds, statuses, results and usage', () => {
    const m = toSessionLogMessage(
      reply(2, 9, {
        status: 'complete',
        model: 'deepseek-v4.1-flash',
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 },
        blocks: [
          { type: 'reasoning', text: 'think' },
          { type: 'tool_call', id: 'call_1', name: 'bash', input: { command: 'ls' }, custom: false, permission: 'allow', status: 'completed', result: [{ type: 'text', text: 'a.txt' }] },
          { type: 'tool_call', id: 'call_2', name: 'write', input: {}, custom: false, permission: 'ask', status: 'denied', deny_message: 'no' },
        ],
      }),
      T,
    );
    SessionLogMessageSchema.parse(m);
    expect(m.finish).toBe('tool_calls');
    expect(m.usage).toEqual({ input: 10, output: 5, cache_read: 2, cache_write: 1 });
    expect(m.model).toEqual({ provider: 'kortix', model: 'deepseek-v4.1-flash', api: 'openai-chat' });
    expect(m.blocks.map((b) => b.type)).toEqual(['reasoning', 'tool_call', 'tool_call']);
    expect(m.blocks[1]).toMatchObject({ call_id: 'call_1', kind: 'shell', status: 'complete', result: { content: [{ type: 'text', text: 'a.txt' }], is_error: false } });
    expect(m.blocks[2]).toMatchObject({ kind: 'write', status: 'error', result: { is_error: true, error: { code: 'denied', message: 'no' } } });
  });

  test('an interrupted response with an error is aborted, and the error is the message error', () => {
    const m = toSessionLogMessage(reply(2, 5, { status: 'interrupted', blocks: [{ type: 'error', text: 'stopped' }] }), T);
    SessionLogMessageSchema.parse(m);
    expect(m).toMatchObject({ status: 'interrupted', finish: 'aborted', error: { code: 'interrupted', message: 'stopped' }, blocks: [] });
  });
});

describe('StreamTranslator', () => {
  test('history before the hello starts and ends no turn', () => {
    const t = new StreamTranslator(T, 10, new Map(), () => at);
    const frames = valid([...t.message(user(1, 4)), ...t.message(reply(2, 10, { status: 'complete' }))]);
    expect(frames.map((f) => f.type)).toEqual(['log.message', 'log.message']);
  });

  test('a live turn: busy, streamed text in a live message, the real message replaces it, then idle and kortix.turn', () => {
    const t = new StreamTranslator(T, 10, new Map(), () => at);
    const start = valid(t.message(user(3, 11)));
    expect(start.map((f) => f.type)).toEqual(['log.message', 'log.status']);
    expect(start[1]!.payload).toEqual({ thread_id: T, status: 'busy' });

    const d1 = valid(t.delta('Hel'));
    const d2 = valid(t.delta('lo'));
    expect(d1.map((f) => f.type)).toEqual(['log.message', 'log.block.delta']);
    expect(d2.map((f) => f.type)).toEqual(['log.block.delta']);
    const liveId = (d1[1]!.payload as { message_id: string }).message_id;
    expect(d2[0]!.payload).toEqual({ thread_id: T, message_id: liveId, block_id: `${liveId}:0`, delta: 'lo' });

    const end = valid(t.message(reply(4, 13, { status: 'complete', blocks: [{ type: 'text', text: 'Hello' }] })));
    expect(end.map((f) => f.type)).toEqual(['log.message', 'log.message', 'log.status', 'kortix.turn']);
    expect(end[0]!.payload).toEqual({ message_id: liveId, rev: 12 });
    expect(end[2]!.payload).toEqual({ thread_id: T, status: 'idle' });
    expect(end[3]).toMatchObject({ seq: 13, payload: { runtime_session_id: T, verdict: 'completed' } });
  });

  test('a response a newer one supersedes is sent complete; one whose tool still waits is not', () => {
    const t = new StreamTranslator(T, 0, new Map(), () => at);
    const puts = (frames: RuntimeFrame[]) =>
      valid(frames).filter((f) => f.type === 'log.message').map((f) => (f.payload as { message: { message_id: string; status: string } }).message);
    t.message(reply(2, 5, { id: 'a', blocks: [{ type: 'text', text: 'x' }] }));
    // 'b' closes 'a': 'a' is sent again, complete, at b's revision.
    expect(puts(t.message(reply(3, 6, { id: 'b', blocks: [{ type: 'tool_call', id: 'c', name: 'bash', input: {}, custom: true, permission: 'allow', status: 'pending' }] }))))
      .toEqual([expect.objectContaining({ message_id: 'a', status: 'complete' }), expect.objectContaining({ message_id: 'b', status: 'streaming' })]);
    // 'b' waits on its tool: a newer message does not complete it.
    expect(puts(t.message(reply(4, 7, { id: 'c2' })))).toEqual([expect.objectContaining({ message_id: 'c2', status: 'streaming' })]);
  });

  test('frames are written as kortixd writes them and read back', () => {
    const t = new StreamTranslator(T, 7, new Map(), () => at);
    const text = [sseFrame(t.hello('ep1', 3)), ...t.message(user(1, 8)).map(sseFrame)].join('');
    const parsed = [...parseSse({ text })];
    expect(parsed[0]).toEqual({ event: 'kortix.hello', data: JSON.stringify({ type: 'kortix.hello', at, epoch: 'ep1', head_seq: 7, first_seq: 0, since: 3 }) });
    expect(JSON.parse(parsed[1]!.data)).toMatchObject({ type: 'log.message', seq: 8, session: T, payload: { rev: 8 } });
  });
});
