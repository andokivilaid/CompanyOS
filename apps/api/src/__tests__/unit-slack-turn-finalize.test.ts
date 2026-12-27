import { afterEach, describe, expect, mock, test } from 'bun:test';

// Capture every slack-api side effect so we can assert exactly what a turn
// finalization posts to Slack. finalizeTurn only talks to slack-api (never the
// DB), so mocking this module is enough to unit-test its behavior.
const calls: Array<{ fn: string; args: unknown[] }> = [];
let failFn: string | null = null; // set to a fn name to make that slack-api call reject
const overrides: Record<string, unknown> = {}; // force a specific resolved value per fn
const rec = (fn: string) => (...args: unknown[]) => {
  calls.push({ fn, args });
  if (fn === failFn) return Promise.reject(new Error(`${fn} boom`));
  if (fn in overrides) return Promise.resolve(overrides[fn]);
  // startStream/postMessage/postBlocks return a ts; updateBlocks returns a
  // success boolean; others return void.
  if (fn === 'startStream' || fn === 'postMessage' || fn === 'postBlocks') return Promise.resolve('ts.posted');
  if (fn === 'updateBlocks') return Promise.resolve(true);
  return Promise.resolve();
};

// The answer ladder writes through postBlocksResult / updateBlocksResult. They
// are recorded under the write's name ('postBlocks' = chat.postMessage with
// blocks, 'updateBlocks' = chat.update with blocks). A rejection answers with
// `rejectError`; `queued` sets the outcome of the next calls one by one.
type WriteResult = { ok: boolean; ts?: string | null; error?: string };
let rejectError = 'invalid_blocks';
const queued: Record<string, WriteResult[]> = {};
const writeResult = (fn: 'postBlocks' | 'updateBlocks') => async (...args: unknown[]) => {
  const value = await rec(fn)(...args);
  const next = queued[fn]?.shift();
  if (next) return { ts: next.ok ? 'ts.posted' : null, ...next };
  return value === true || typeof value === 'string'
    ? { ok: true, ts: typeof value === 'string' ? value : 'plan.ts' }
    : { ok: false, ts: null, error: rejectError };
};

// conversations.replies: the thread as Slack returns it before the answer lands.
// A read, kept apart from `calls`, which lists the writes in order.
let thread: unknown = [];
const threadReads: unknown[][] = [];

mock.module('../channels/slack-api', () => ({
  addReaction: rec('addReaction'),
  removeReaction: rec('removeReaction'),
  setAssistantStatus: async () => {},
  threadMessages: async (...args: unknown[]) => {
    threadReads.push(args);
    return thread;
  },
  joinChannel: rec('joinChannel'),
  postMessage: rec('postMessage'),
  postBlocks: rec('postBlocks'),
  postBlocksResult: writeResult('postBlocks'),
  deleteMessage: rec('deleteMessage'),
  startStream: rec('startStream'),
  appendStream: rec('appendStream'),
  stopStream: rec('stopStream'),
  updateBlocks: rec('updateBlocks'),
  updateBlocksResult: writeResult('updateBlocks'),
  // The step relay names people through the label module, which reads these.
  describeSlackConversation: async () => ({ name: null, type: null, unavailable: false }),
  getSlackUserDisplayName: async () => null,
}));

mock.module('../channels/slack/persona', () => ({ slackAgentPersona: async () => ({ username: 'Synthetic agent' }) }));
const { finalizeTurn } = await import('../channels/slack/turn');
import type { LiveTurn } from '../channels/slack/types';

function makeHandle(over: Partial<LiveTurn> = {}): LiveTurn {
  return {
    channel: 'C1',
    ts: '',
    token: 'xoxb-test',
    triggerTs: '100.1',
    steps: [],
    expiry: Date.now() + 60_000,
    finalized: false,
    projectId: 'p1',
    sessionId: 's1',
    teamId: 'T1',
    originatingEvent: { channel: 'C1', ts: '100.1', user: 'U1', thread_ts: '100.0' } as never,
    ...over,
  };
}

const fns = () => calls.map((c) => c.fn);
const blockTypes = (call: { args: unknown[] } | undefined, index: number) =>
  ((call?.args[index] ?? []) as Array<{ type: string }>).map((b) => b.type);
afterEach(() => {
  thread = [];
  threadReads.length = 0;
  calls.length = 0;
  failFn = null;
  rejectError = 'invalid_blocks';
  for (const k of Object.keys(overrides)) delete overrides[k];
  for (const k of Object.keys(queued)) delete queued[k];
});

describe('finalizeTurn — silent turn (the stuck "On it…" fix)', () => {
  test('bare handle + no content posts NOTHING to the thread', async () => {
    await finalizeTurn(makeHandle(), {});
    // No message, no blocks, no stream — only the working reaction is cleared.
    expect(fns()).not.toContain('postMessage');
    expect(fns()).not.toContain('postBlocks');
    expect(fns()).not.toContain('stopStream');
    expect(fns()).toContain('removeReaction');
  });

  test('bare handle + answer posts the reply + check reaction', async () => {
    await finalizeTurn(makeHandle(), { answer: 'here you go' });
    // A session's answer is a block post: the body, then the footer.
    const post = calls.find((c) => c.fn === 'postBlocks');
    expect(post).toBeDefined();
    expect(post!.args[2]).toBe('here you go');
    expect(fns()).toContain('removeReaction');
    // success reaction only on a real answer
    expect(calls.some((c) => c.fn === 'addReaction' && c.args[3] === 'white_check_mark')).toBe(true);
  });

  test('plan handle + no content closes the plan via chat.update, WITHOUT a filler message', async () => {
    const handle = makeHandle({
      ts: 'plan.ts',
      steps: [{ type: 'task_update', id: 'step-0', title: 'Working', status: 'in_progress' }],
    });
    await finalizeTurn(handle, {});
    expect(fns()).not.toContain('stopStream'); // no streaming anymore
    const upd = calls.find((c) => c.fn === 'updateBlocks')!;
    expect(upd).toBeDefined();
    expect(upd.args[3]).toBe('Task complete');
    const blocks = upd.args[4] as Array<{ type: string; tasks?: Array<{ status: string }> }>;
    // no "_Done._" filler section; 'actions' = the footer (Open in Kortix)
    expect(blocks.map((b) => b.type)).toEqual(['plan', 'actions']);
    expect(blocks[0]!.tasks![0]!.status).toBe('complete'); // last step closed
  });

  test('plan handle + error closes the plan via chat.update as Run failed with the message', async () => {
    const handle = makeHandle({
      ts: 'plan.ts',
      steps: [{ type: 'task_update', id: 'step-0', title: 'Working', status: 'in_progress' }],
    });
    await finalizeTurn(handle, { error: 'boom' });
    expect(fns()).not.toContain('stopStream');
    const upd = calls.find((c) => c.fn === 'updateBlocks')!;
    expect(upd.args[3]).toBe('Run failed');
    const blocks = upd.args[4] as Array<{ type: string; tasks?: Array<{ status: string }> }>;
    expect(blocks[0]!.tasks![0]!.status).toBe('error');
    // error rendered as a section; 'actions' = the footer (Open in Kortix)
    expect(blocks.map((b) => b.type)).toEqual(['plan', 'section', 'actions']);
    // an error is not a success — no check reaction
    expect(calls.some((c) => c.fn === 'addReaction' && c.args[3] === 'white_check_mark')).toBe(false);
  });

  test('plan handle + answer renders the answer INTO the plan message (not a new post) + ✅', async () => {
    const handle = makeHandle({
      ts: 'plan.ts',
      steps: [{ type: 'task_update', id: 'step-0', title: 'Working', status: 'in_progress' }],
    });
    await finalizeTurn(handle, { answer: 'done!' });
    expect(fns()).not.toContain('postMessage'); // answer goes into the plan via chat.update
    const upd = calls.find((c) => c.fn === 'updateBlocks')!;
    expect(upd.args[3]).toBe('done!');
    const blocks = upd.args[4] as Array<{ type: string }>;
    // the answer rendered as rich text + 'actions' = the footer (Open in Kortix)
    expect(blocks.map((b) => b.type)).toEqual(['plan', 'rich_text', 'actions']);
    expect(calls.some((c) => c.fn === 'addReaction' && c.args[3] === 'white_check_mark')).toBe(true);
  });

  test('already finalized is a no-op', async () => {
    await finalizeTurn(makeHandle({ finalized: true }), { answer: 'ignored' });
    expect(calls.length).toBe(0);
  });

  test('clears ⏳ even when the plan render throws — never strands the reaction', async () => {
    failFn = 'updateBlocks'; // simulate a Slack API hiccup mid-render
    const handle = makeHandle({
      ts: 'plan.ts',
      steps: [{ type: 'task_update', id: 'step-0', title: 'Working', status: 'in_progress' }],
    });
    // Must NOT reject — the row is already claimed-finalized, so throwing would
    // skip the caller's deleteTurn and (before the fix) leave the ⏳ forever,
    // unreachable by the GC (which only sweeps un-finalized rows).
    await finalizeTurn(handle, { answer: 'done!' });
    expect(calls.some((c) => c.fn === 'updateBlocks')).toBe(true); // render was attempted (and threw)
    expect(fns()).toContain('removeReaction'); // ⏳ cleared despite the failure
  });
});

describe('finalizeTurn — silent-loss guards (block render rejected / answer too long)', () => {
  const planHandle = () =>
    makeHandle({
      ts: 'plan.ts',
      steps: [{ type: 'task_update', id: 'step-0', title: 'Working', status: 'in_progress' }],
    });

  test('chat.update rejects every rung → falls back to a plain postMessage so the answer is not lost', async () => {
    overrides.updateBlocks = false; // e.g. invalid_blocks / msg_too_long, not a throw
    await finalizeTurn(planHandle(), { answer: 'the real answer text' });
    // The rendered body, then the legacy sections, then plain text.
    const updates = calls.filter((c) => c.fn === 'updateBlocks');
    expect(updates.map((u) => blockTypes(u, 4))).toEqual([
      ['plan', 'rich_text', 'actions'],
      ['plan', 'section', 'actions'],
    ]);
    const post = calls.find((c) => c.fn === 'postMessage');
    expect(post).toBeDefined();
    expect(String(post!.args[2])).toContain('the real answer text');
    // The fallback posted, so the ✅ is still earned.
    expect(calls.some((c) => c.fn === 'addReaction' && c.args[3] === 'white_check_mark')).toBe(true);
  });

  test('✅ is withheld when both the block render AND the plain fallback fail', async () => {
    overrides.updateBlocks = false;
    overrides.postMessage = null; // fallback post also fails
    await finalizeTurn(planHandle(), { answer: 'nothing reached the thread' });
    expect(calls.some((c) => c.fn === 'addReaction' && c.args[3] === 'white_check_mark')).toBe(false);
    expect(fns()).toContain('removeReaction'); // ⏳ still cleared
  });

  test('a rejected render falls to ≤3000-char sections with a truncation note (never one oversized section)', async () => {
    queued.updateBlocks = [{ ok: false, error: 'invalid_blocks' }]; // the rendered rung is refused
    const long = 'x'.repeat(12000); // > MAX_BODY (11000), forces truncation
    await finalizeTurn(planHandle(), { answer: long });
    const updates = calls.filter((c) => c.fn === 'updateBlocks');
    expect(updates).toHaveLength(2);
    const blocks = updates[1]!.args[4] as Array<{
      type: string;
      text?: { text: string };
      elements?: Array<{ text: string }>;
    }>;
    const sections = blocks.filter((b) => b.type === 'section');
    expect(sections.length).toBeGreaterThan(1); // chunked, not one giant section
    for (const s of sections) expect(s.text!.text.length).toBeLessThanOrEqual(3000);
    // A context block carries the truncation note (separate from the session footer).
    const noted = blocks.some(
      (b) => b.type === 'context' && (b.elements?.[0]?.text ?? '').toLowerCase().includes('truncated'),
    );
    expect(noted).toBe(true);
    expect(fns()).not.toContain('postMessage');
  });

  test('no-plan error with no plan message still posts (via postBlocks) and clears ⏳', async () => {
    await finalizeTurn(makeHandle(), { error: ':warning: out of credits', title: 'Out of credits' });
    expect(calls.some((c) => c.fn === 'postBlocks')).toBe(true);
    expect(fns()).toContain('removeReaction');
  });
});


// Each path posts its rungs best-first, then plain text. Both move to a simpler
// rung only after a definite rejection; a write that may have landed
// (`timeout`) stops the block rungs, and plain text still follows.
describe('finalizeTurn block-path characterization', () => {
  // Rungs per path: plan = rendered + sections; blocks = agent + rendered +
  // sections; error = sections (failure copy is mrkdwn).
  const rungs: Record<string, number> = { plan: 2, blocks: 3, error: 1 };
  for (const path of ['plan', 'blocks', 'error']) {
    for (const outcome of ['reject', 'ambiguous', 'throw']) {
      for (const fallback of ['success', 'null']) {
        test(`${path}: ${outcome}, fallback ${fallback}`, async () => {
          const render = path === 'plan' ? 'updateBlocks' : 'postBlocks';
          if (outcome === 'throw') failFn = render;
          else overrides[render] = render === 'updateBlocks' ? false : null;
          if (outcome === 'ambiguous') rejectError = 'timeout';
          overrides.postMessage = fallback === 'success' ? 'fallback.ts' : null;
          const handle = makeHandle(path === 'plan' ? {
            ts: 'plan.ts',
            steps: [{ type: 'task_update', id: 'step', title: 'Working', status: 'in_progress' }],
          } : {});
          await finalizeTurn(handle, path === 'error' ? { error: 'failure' } : {
            answer: 'answer', ...(path === 'blocks' ? { blocks: [{ type: 'divider' }] } : {}),
          });
          const tries = outcome === 'throw' || outcome === 'ambiguous' ? 1 : rungs[path]!;
          const fellBack = outcome !== 'throw';
          const expected: string[] = Array(tries).fill(render);
          if (fellBack) {
            expected.push('postMessage');
            if (fallback === 'success' && path !== 'error') expected.push('addReaction');
          }
          expected.push('removeReaction');
          expect(fns()).toEqual(expected);
          if (fellBack) {
            const post = calls.find((call) => call.fn === 'postMessage');
            expect(post?.args[0]).toBe(handle.token);
            expect(post?.args[1]).toBe(handle.channel);
            expect(post?.args[2]).toContain(path === 'error' ? 'failure' : 'answer');
            expect(post?.args[3]).toBe('100.0');
          }
        });
      }
    }
  }
});

describe('finalizeTurn — the answer renders as Block Kit', () => {
  const planHandle = () =>
    makeHandle({
      ts: 'plan.ts',
      steps: [{ type: 'task_update', id: 'step-0', title: 'Working', status: 'in_progress' }],
    });

  test('a Markdown heading, list and table render as header, rich_text and a native table inside the plan', async () => {
    const answer = '# Deploy report\n\nThe deploy is **green**.\n\n- api: ok\n- web: ok\n\n| Service | Status |\n|---|---|\n| api | ok |';
    await finalizeTurn(planHandle(), { answer });
    const upd = calls.find((c) => c.fn === 'updateBlocks')!;
    expect(upd.args[3]).toContain('Deploy report'); // the answer is the message text
    expect((upd.args[4] as Array<{ title?: string }>)[0]?.title).toBe('Task complete'); // the plan keeps its title
    expect(blockTypes(upd, 4)).toEqual(['plan', 'header', 'rich_text', 'rich_text', 'table', 'actions']);
    expect(fns().filter((fn) => fn === 'updateBlocks')).toHaveLength(1);
  });

  test('chat.update rejecting the rendered body falls to the sections rung, which lands', async () => {
    queued.updateBlocks = [{ ok: false, error: 'invalid_blocks' }];
    await finalizeTurn(planHandle(), { answer: '## Result\n\n| a | b |\n|---|---|\n| 1 | 2 |' });
    const updates = calls.filter((c) => c.fn === 'updateBlocks');
    expect(updates.map((u) => blockTypes(u, 4))).toEqual([
      ['plan', 'header', 'table', 'actions'],
      ['plan', 'section', 'actions'],
    ]);
    expect(fns()).not.toContain('postMessage');
    expect(calls.some((c) => c.fn === 'addReaction' && c.args[3] === 'white_check_mark')).toBe(true);
  });

  test('a post that timed out tries no second blocks rung, then posts plain text', async () => {
    queued.postBlocks = [{ ok: false, error: 'timeout' }];
    await finalizeTurn(makeHandle(), { answer: '# Title\n\nBody.' });
    expect(fns().filter((fn) => fn === 'postBlocks')).toHaveLength(1);
    expect(fns().filter((fn) => fn === 'postMessage')).toHaveLength(1);
    expect(fns()).toContain('removeReaction');
  });

  test('finalizeTurn reports whether the reply reached the thread', async () => {
    overrides.postBlocks = null;
    overrides.postMessage = null;
    expect(await finalizeTurn(makeHandle(), { answer: '# Title\n\nBody.' })).toBe(false);
    calls.length = 0;
    delete overrides.postBlocks;
    delete overrides.postMessage;
    expect(await finalizeTurn(makeHandle(), { answer: 'ok' })).toBe(true);
    expect(await finalizeTurn(makeHandle(), {})).toBe(true); // a silent close has nothing to deliver
  });

  test('a rejected blocks-only answer falls to sections that carry every block, not only the headline', async () => {
    queued.postBlocks = [{ ok: false, error: 'invalid_blocks' }];
    await finalizeTurn(makeHandle(), {
      answer: 'Done.',
      blocks: [
        { type: 'header', text: { type: 'plain_text', text: 'Preview ready' } },
        { type: 'section', text: { type: 'mrkdwn', text: 'All 42 checks passed.' } },
      ],
    });
    const posts = calls.filter((c) => c.fn === 'postBlocks');
    expect(posts).toHaveLength(2);
    expect(JSON.stringify(posts[1]!.args[3])).toContain('All 42 checks passed.');
    expect(posts[1]!.args[2]).toBe('Preview ready');
  });

  test('--text plus rejected agent blocks: the next rung carries the text AND what the blocks said', async () => {
    queued.postBlocks = [{ ok: false, error: 'invalid_blocks' }];
    await finalizeTurn(makeHandle(), {
      answer: 'Release v2.3 is green: 42 of 42 checks passed.',
      blocks: [
        { type: 'header', text: { type: 'plain_text', text: 'Release v2.3' } },
        { type: 'table', rows: [[{ type: 'raw_text', text: 'Suite' }, { type: 'raw_text', text: 'Result' }], [{ type: 'raw_text', text: 'api' }, { type: 'raw_text', text: 'passed' }]] },
      ],
    });
    const second = JSON.stringify(calls.filter((c) => c.fn === 'postBlocks')[1]!.args[3]);
    expect(second).toContain('42 of 42 checks passed');
    expect(second).toContain('api');
  });

  test('internal_error on a fresh post may have landed: no second blocks rung, plain text follows', async () => {
    queued.postBlocks = [{ ok: false, error: 'internal_error' }];
    await finalizeTurn(makeHandle(), { answer: '# Title\n\nBody.' });
    expect(fns().filter((fn) => fn === 'postBlocks')).toHaveLength(1);
    expect(fns().filter((fn) => fn === 'postMessage')).toHaveLength(1);
  });

  test('a definite rejection of a fresh post tries the next rung', async () => {
    queued.postBlocks = [{ ok: false, error: 'invalid_blocks' }];
    await finalizeTurn(makeHandle(), { answer: '# Title\n\nBody.' });
    const posts = calls.filter((c) => c.fn === 'postBlocks');
    expect(posts.map((p) => blockTypes(p, 3))).toEqual([
      ['header', 'rich_text', 'actions'],
      ['section', 'actions'],
    ]);
    // The top-level text stays the mrkdwn of the answer on every rung.
    expect(posts.map((p) => p.args[2])).toEqual(['*Title*\n\nBody.', '*Title*\n\nBody.']);
    expect(fns()).not.toContain('postMessage');
  });

  test('an image Slack cannot fetch: the answer is posted again with the image as a link', async () => {
    queued.postBlocks = [{ ok: false, error: 'invalid_blocks' }];
    await finalizeTurn(makeHandle(), { answer: 'Look:\n\n![chart](https://example.test/chart.png)' });
    const posts = calls.filter((c) => c.fn === 'postBlocks');
    expect(posts.map((p) => blockTypes(p, 3))).toEqual([
      ['rich_text', 'image', 'actions'],
      ['rich_text', 'actions'],
    ]);
  });

  test("agent blocks: a platform action_id is renamed before posting, and the text is the blocks' own", async () => {
    const blocks = [
      { type: 'section', text: { type: 'mrkdwn', text: 'Approve the rollout?' } },
      { type: 'actions', elements: [{ type: 'button', action_id: 'approval_approve_x', text: { type: 'plain_text', text: 'Yes' } }] },
    ];
    await finalizeTurn(makeHandle(), { answer: 'Done.', blocks });
    const post = calls.find((c) => c.fn === 'postBlocks')!;
    expect(post.args[2]).toBe('Approve the rollout?');
    const sent = post.args[3] as Array<{ type: string; block_id?: string; elements?: Array<{ action_id?: string }> }>;
    expect(sent.map((b) => b.type)).toEqual(['section', 'actions', 'actions']);
    expect(sent[1]!.elements![0]!.action_id).not.toBe('approval_approve_x');
    expect(sent[1]!.elements![0]!.action_id).toBe('agent_approval_approve_x');
    expect(sent[2]!.block_id).toBe('answer_controls'); // the footer stays the platform's
  });

  test('agent blocks with no text at all are still sanitized', async () => {
    const blocks = [
      { type: 'actions', elements: [{ type: 'button', action_id: 'stop_run', text: { type: 'plain_text', text: 'Stop' } }] },
    ];
    await finalizeTurn(makeHandle(), { blocks });
    const sent = calls.find((c) => c.fn === 'postBlocks')!.args[3] as Array<{ elements?: Array<{ action_id?: string }> }>;
    expect(sent[0]!.elements![0]!.action_id).not.toBe('stop_run');
  });

  test('platform blocks sent with an error pass through: the agent picker keeps its action_ids', async () => {
    const picker = [
      { type: 'actions', elements: [{ type: 'button', action_id: 'set_agent_default', text: { type: 'plain_text', text: 'Default' } }] },
    ];
    await finalizeTurn(makeHandle(), { error: 'Pick a current agent.', title: "Couldn't start", blocks: picker });
    const post = calls.find((c) => c.fn === 'postBlocks')!;
    expect(post.args[2]).toBe('Pick a current agent.');
    const sent = post.args[3] as Array<{ elements?: Array<{ action_id?: string }> }>;
    expect(sent[0]!.elements![0]!.action_id).toBe('set_agent_default');
  });

  test('a long answer is cut to fit and says so in a context note', async () => {
    const long = Array.from({ length: 80 }, (_, i) => `Paragraph ${i}: ${'word '.repeat(40)}`).join('\n\n');
    await finalizeTurn(planHandle(), { answer: long });
    const upd = calls.find((c) => c.fn === 'updateBlocks')!;
    const blocks = upd.args[4] as Array<{ type: string; elements?: Array<{ text?: string }> }>;
    expect(blocks.length).toBeLessThanOrEqual(50);
    const note = blocks[blocks.length - 2]!;
    expect(note.type).toBe('context');
    expect(note.elements![0]!.text).toBe('_… open the session for the full answer._');
    expect(blocks[blocks.length - 1]!.type).toBe('actions');
  });

  test('the top-level text of a fresh post is capped under chat.update\'s 4,000-character limit', async () => {
    await finalizeTurn(makeHandle(), { answer: 'y'.repeat(5000) });
    const post = calls.find((c) => c.fn === 'postBlocks')!;
    expect(String(post.args[2]).length).toBeLessThanOrEqual(3900);
  });
});

describe('plain posts do not acquire a block fallback', () => {
  for (const failure of ['reject', 'throw']) {
    test(`does not retry a plain post on ${failure}`, async () => {
      if (failure === 'throw') failFn = 'postMessage';
      else overrides.postMessage = null;
      // No session yet: nothing to open, so the answer is a plain post.
      await finalizeTurn(makeHandle({ sessionId: '' }), { answer: 'plain answer' });
      expect(fns().filter(fn => fn === 'postMessage')).toHaveLength(1);
      expect(fns()).not.toContain('addReaction');
      expect(fns()).toContain('removeReaction');
    });
  }
});

describe('finalizeTurn — one set of buttons per thread', () => {
  const controls = { type: 'actions', block_id: 'answer_controls', elements: [{ type: 'button', action_id: 'session_open' }] };
  const body = { type: 'rich_text', elements: [] };
  const olderAnswer = { ts: '100.5', text: 'the earlier answer', blocks: [body, controls] };

  test('a new answer takes the buttons: the older answer keeps its body and text, without them', async () => {
    thread = [{ ts: '100.0', text: 'the question', blocks: [] }, olderAnswer];
    await finalizeTurn(makeHandle(), { answer: 'here you go' });

    const post = calls.find((c) => c.fn === 'postBlocks')!;
    expect((post.args[3] as Array<{ block_id?: string }>).at(-1)!.block_id).toBe('answer_controls');
    const retire = calls.filter((c) => c.fn === 'updateBlocks');
    expect(retire.map((c) => [c.args[2], c.args[3], c.args[4]])).toEqual([['100.5', 'the earlier answer', [body]]]);
    expect(threadReads.map((args) => args.slice(1))).toEqual([['C1', '100.0']]);
  });

  test('a report-turn status post loses its buttons the same way', async () => {
    const status = { ts: '100.6', text: 'status', blocks: [body, { ...controls, block_id: 'follow_up_controls' }] };
    thread = [{ ts: '100.0', text: 'q', blocks: [] }, status];
    await finalizeTurn(makeHandle(), { answer: 'done' });
    expect(calls.filter((c) => c.fn === 'updateBlocks').map((c) => [c.args[2], c.args[4]])).toEqual([['100.6', [body]]]);
  });

  test('the plan message that takes the answer keeps the buttons; only the older answer loses them', async () => {
    thread = [{ ts: '100.0', text: 'q', blocks: [] }, olderAnswer, { ts: 'plan.ts', text: 'Working on it…', blocks: [] }];
    const handle = makeHandle({ ts: 'plan.ts', steps: [{ type: 'task_update', id: 'step-0', title: 'Reading', status: 'in_progress' }] });
    await finalizeTurn(handle, { answer: 'here you go' });

    const updates = calls.filter((c) => c.fn === 'updateBlocks');
    expect(updates.map((c) => c.args[2])).toEqual(['plan.ts', '100.5']);
    expect((updates[0]!.args[4] as Array<{ block_id?: string }>).at(-1)!.block_id).toBe('answer_controls');
    expect(updates[1]!.args[4]).toEqual([body]);
  });

  test('an answer Slack refused leaves the older buttons where they are', async () => {
    thread = [{ ts: '100.0', text: 'q', blocks: [] }, olderAnswer];
    overrides.postBlocks = undefined;
    await finalizeTurn(makeHandle(), { answer: 'here you go' });
    expect(calls.filter((c) => c.fn === 'updateBlocks')).toEqual([]);
  });

  test('a thread Slack does not let us read still gets its answer', async () => {
    thread = { error: 'missing_scope' };
    await finalizeTurn(makeHandle(), { answer: 'here you go' });
    expect(fns()).toContain('postBlocks');
    expect(calls.filter((c) => c.fn === 'updateBlocks')).toEqual([]);
  });
});
