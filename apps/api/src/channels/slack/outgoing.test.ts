import { describe, expect, test } from 'bun:test';
import { shapeSlackPostArgs, withSlackFooter, withoutSlackBlocks } from './outgoing';

type Block = Record<string, unknown>;
const blocksOf = (args: Record<string, unknown>) => args.blocks as Block[];

describe('shapeSlackPostArgs', () => {
  test('a structured Markdown answer gets rendered blocks and mrkdwn text', () => {
    const md = '## Release status\n\n- **API** deployed\n- Web pending';
    const out = shapeSlackPostArgs('send_message', { channel: 'C123', thread_ts: '1.2', text: md });
    expect(out.channel).toBe('C123');
    expect(out.thread_ts).toBe('1.2');
    expect(out.text).toBe('*Release status*\n\n• *API* deployed\n• Web pending');
    const types = blocksOf(out).map((b) => b.type);
    expect(types[0]).toBe('header');
    expect(types).toContain('rich_text');
    expect(JSON.stringify(out.blocks)).toContain('Release status');
  });

  test('plain one-line text keeps its shape: only Markdown bold becomes mrkdwn bold', () => {
    const out = shapeSlackPostArgs('send_message', { channel: 'C1', text: 'Deployed **v2** to dev.' });
    expect(out).toEqual({ channel: 'C1', text: 'Deployed *v2* to dev.' });
  });

  test('mrkdwn: false leaves the text alone', () => {
    const args = { channel: 'C1', text: '# not a heading', mrkdwn: false };
    expect(shapeSlackPostArgs('send_message', args)).toBe(args);
  });

  test('a long answer carries its body in blocks; only the fallback text is capped at 3,900', () => {
    const out = shapeSlackPostArgs('send_message', { channel: 'C1', text: 'x'.repeat(5000) });
    expect((out.text as string).length).toBe(3900);
    expect((out.text as string).endsWith('…')).toBe(true);
    expect(blocksOf(out).length).toBeGreaterThan(0);
  });

  test('a ### heading over a reference link still gets its rendered blocks', () => {
    const out = shapeSlackPostArgs('send_message', { channel: 'C1', text: '### Docs\nSee [the spec][s].\n\n[s]: https://example.com/spec' });
    const json = JSON.stringify(blocksOf(out));
    expect(json).toContain('https://example.com/spec');
    expect(json).not.toContain('[s]');
  });

  test('a GFM table without outer pipes renders as a native table', () => {
    const out = shapeSlackPostArgs('send_message', { channel: 'C1', text: 'a | b\n--|--\n1 | 2' });
    expect(blocksOf(out).map((b) => b.type)).toEqual(['table']);
  });

  test('an edit with text only is sent as written', () => {
    const args = { channel: 'C1', ts: '9.9', text: '## Heading\n\n- a' };
    expect(shapeSlackPostArgs('update_message', args)).toBe(args);
  });

  test('withoutSlackBlocks keeps every argument but the blocks', () => {
    expect(withoutSlackBlocks({ channel: 'C1', text: 't', thread_ts: '1.1', blocks: [] }, {})).toEqual({ channel: 'C1', text: 't', thread_ts: '1.1' });
    // The retry carries the whole message, not the capped notification line.
    const long = `## Report\n\n${'word '.repeat(1200)}`;
    const shaped = shapeSlackPostArgs('send_message', { channel: 'C1', text: long });
    expect((shaped.text as string).length).toBe(3900);
    expect((withoutSlackBlocks(shaped, { channel: 'C1', text: long }).text as string).length).toBeGreaterThan(5000);
    // With mrkdwn off, the retry restores the original text as written.
    const raw = `**x** ${'y'.repeat(6000)}`;
    const blocked = shapeSlackPostArgs('send_message', { channel: 'C1', text: raw, mrkdwn: false, blocks: [{ type: 'divider' }] });
    expect(withoutSlackBlocks(blocked, { channel: 'C1', text: raw, mrkdwn: false }).text).toBe(raw);
  });

  test('a carriage return counts as a line break: the post carries blocks', () => {
    expect(blocksOf(shapeSlackPostArgs('send_message', { channel: 'C1', text: 'First\rSecond' })).length).toBeGreaterThan(0);
  });

  test('a long structured answer that does not fit is marked truncated', () => {
    const md = Array.from({ length: 80 }, (_, i) => `## Section ${i}\n\nBody ${i}`).join('\n\n');
    const blocks = blocksOf(shapeSlackPostArgs('send_message', { channel: 'C1', text: md }));
    expect(blocks.length).toBeLessThanOrEqual(50);
    expect(blocks.at(-1)).toEqual({ type: 'context', elements: [{ type: 'mrkdwn', text: '_… truncated._' }] });
  });

  test("an agent's blocks are sanitized and its text becomes the mrkdwn fallback", () => {
    const out = shapeSlackPostArgs('send_message', {
      channel: 'C1',
      text: '**Done**',
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: '**bold** [docs](https://example.com)' } }],
    });
    expect(out.text).toBe('*Done*');
    expect(blocksOf(out)[0]).toMatchObject({ type: 'section', text: { type: 'mrkdwn', text: '*bold* <https://example.com|docs>' } });
  });

  test("blocks with no text get a fallback from the blocks' first line", () => {
    const out = shapeSlackPostArgs('send_message', {
      channel: 'C1',
      thread_ts: '9.9',
      blocks: [{ type: 'header', text: { type: 'plain_text', text: 'Weekly report' } }],
    });
    expect(out.thread_ts).toBe('9.9');
    expect(out.text).toBe('Weekly report');
  });

  test('a platform action_id on an agent button is renamed', () => {
    const out = shapeSlackPostArgs('send_message', {
      channel: 'C1',
      blocks: [{ type: 'actions', elements: [{ type: 'button', action_id: 'stop_run', text: { type: 'plain_text', text: 'Stop' } }] }],
    });
    const button = (blocksOf(out)[0]!.elements as Block[])[0]!;
    expect(button.action_id).not.toBe('stop_run');
  });

  test('other actions and empty text pass through unchanged', () => {
    const read = { channel: 'C1', text: '## heading' };
    expect(shapeSlackPostArgs('get_thread', read)).toBe(read);
    const empty = { channel: 'C1', text: '' };
    expect(shapeSlackPostArgs('send_message', empty)).toBe(empty);
    const noText = { channel: 'C1', ts: '1.1' };
    expect(shapeSlackPostArgs('update_message', noText)).toBe(noText);
  });

  test("the CLI's 'New message' placeholder is replaced by the blocks' own text, also on retry", () => {
    const blocks = [{ type: 'header', text: { type: 'plain_text', text: 'Weekly report' } }, { type: 'section', text: { type: 'mrkdwn', text: 'Spend is up 4%.' } }];
    const original = { channel: 'C1', text: 'New message', blocks };
    const shaped = shapeSlackPostArgs('send_message', original);
    expect(shaped.text).toBe('Weekly report');
    expect(withoutSlackBlocks(shaped, original).text).toBe('Weekly report\nSpend is up 4%.');
  });

  test('mrkdwn: false with blocks keeps the text literal', () => {
    const out = shapeSlackPostArgs('send_message', { channel: 'C1', text: '**literal**', mrkdwn: false, blocks: [{ type: 'divider' }] });
    expect(out.text).toBe('**literal**');
  });

  test('an edit keeps its text but its blocks are sanitized: no platform action_id survives', () => {
    const out = shapeSlackPostArgs('update_message', {
      channel: 'C1',
      ts: '9.9',
      text: '**as written**',
      blocks: [{ type: 'actions', elements: [{ type: 'button', action_id: 'approval_approve_x', text: { type: 'plain_text', text: 'Approve' } }] }],
    });
    expect(out.text).toBe('**as written**');
    expect(JSON.stringify(out.blocks)).not.toContain('"action_id":"approval_approve_x"');
  });

  test("the CLI's generated header text is not taken as the agent's text: the retry keeps every block", () => {
    const blocks = [{ type: 'header', text: { type: 'plain_text', text: 'Weekly report' } }, { type: 'section', text: { type: 'mrkdwn', text: 'Spend is up 4%.' } }];
    const original = { channel: 'C1', text: 'Weekly report', blocks };
    const shaped = shapeSlackPostArgs('send_message', original);
    expect(withoutSlackBlocks(shaped, original).text).toBe('Weekly report\nSpend is up 4%.');
  });

  test('a refused post with its own text keeps what the agent blocks said', () => {
    const original = { channel: 'C1', text: 'Budget for March', blocks: [{ type: 'table', rows: [[{ type: 'raw_text', text: 'Hosting' }, { type: 'raw_text', text: '$40' }]] }] };
    const retry = withoutSlackBlocks(shapeSlackPostArgs('send_message', original), original);
    expect(retry.text).toContain('Budget for March');
    expect(retry.text).toContain('Hosting · $40');
  });

  test('never throws on hostile input', () => {
    const args = { channel: 'C1', blocks: [null, 42, 'x', { type: 'section', text: { text: 7 } }] };
    expect(() => shapeSlackPostArgs('send_message', args as Record<string, unknown>)).not.toThrow();
  });
});

describe('withSlackFooter', () => {
  const buttons = { type: 'actions', block_id: 'answer_controls', elements: [] };

  test('a one-line reply, sent as text only, is rendered to blocks so it can carry the buttons', () => {
    const unshaped = { channel: 'C1', thread_ts: '1.2', text: 'two' };
    const out = withSlackFooter(shapeSlackPostArgs('send_message', unshaped), unshaped, [buttons]);
    expect(blocksOf(out).map((b) => b.type)).toEqual(['rich_text', 'actions']);
    expect(out.text).toBe('two');
  });

  test('a rendered reply gets the buttons at its end', () => {
    const unshaped = { channel: 'C1', text: '## Done\n\n- one\n- two' };
    const shaped = shapeSlackPostArgs('send_message', unshaped);
    const out = withSlackFooter(shaped, unshaped, [buttons]);
    expect(blocksOf(out)).toEqual([...blocksOf(shaped), buttons]);
  });

  test('literal text and a full message stay as they are', () => {
    const literal = { channel: 'C1', text: '*x*', mrkdwn: false };
    expect(withSlackFooter(literal, literal, [buttons])).toEqual(literal);
    const full = { channel: 'C1', text: 'x', blocks: Array.from({ length: 50 }, () => ({ type: 'divider' })) };
    expect(withSlackFooter(full, full, [buttons])).toEqual(full);
  });
});
