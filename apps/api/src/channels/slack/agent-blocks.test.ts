import { describe, expect, test } from 'bun:test';
import { fallbackTextFromBlocks, isGeneratedFallbackText, isPlatformActionId, isSlackBlockRejection, plainTextOfBlocks, sanitizeAgentBlocks } from './agent-blocks';
import { SLACK_LIMITS } from './answer-blocks';

type Json = Record<string, unknown>;

const sanitize = (blocks: unknown[], maxBlocks?: number) => sanitizeAgentBlocks(blocks, maxBlocks ? { maxBlocks } : {});
const button = (action_id: string, text = 'Go') => ({ type: 'button', action_id, text: { type: 'plain_text', text } });

describe('council round 3', () => {
  test("isGeneratedFallbackText mirrors the CLI: first header/section WITH text, trimmed, cut to 200", () => {
    const long = 'a'.repeat(366);
    expect(isGeneratedFallbackText(long.slice(0, 200), [{ type: 'section', text: { type: 'mrkdwn', text: long } }])).toBe(true);
    const fieldsFirst = [{ type: 'section', fields: [{ type: 'mrkdwn', text: '*Env*\nprod' }] }, { type: 'section', text: { type: 'mrkdwn', text: 'Deployed.' } }];
    expect(isGeneratedFallbackText('Deployed.', fieldsFirst)).toBe(true);
    expect(isGeneratedFallbackText('Shipped v2 to prod.', fieldsFirst)).toBe(false);
  });

  test('a markdown block cut to fit carries a truncation note and a warning', () => {
    const md = Array.from({ length: 60 }, (_, i) => `## Heading ${i}`).join('\n\n');
    const { blocks, warnings } = sanitizeAgentBlocks([{ type: 'markdown', text: md }]);
    expect(blocks.length).toBeLessThanOrEqual(SLACK_LIMITS.messageBlocks);
    expect(JSON.stringify(blocks.at(-1))).toContain('truncated');
    expect(warnings.join(' ')).toContain('markdown');
  });

  test('a container\'s children reach the plain-text fallback', () => {
    const text = plainTextOfBlocks([{ type: 'container', title: { type: 'plain_text', text: 'Full report' }, child_blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'Finding one.' } }] }], 1000);
    expect(text).toContain('Full report');
    expect(text).toContain('Finding one.');
  });

  test('posting_to_channel_denied is a rejection only for a payload with an image', () => {
    expect(isSlackBlockRejection('posting_to_channel_denied', [{ type: 'image', image_url: 'https://example.com/a.png', alt_text: 'a' }])).toBe(true);
    expect(isSlackBlockRejection('posting_to_channel_denied', [{ type: 'divider' }])).toBe(false);
  });

  test('a 150-row table reports every row it left out', () => {
    const rows = Array.from({ length: 150 }, (_, i) => [{ type: 'raw_text', text: `r${i}` }]);
    const { blocks } = sanitizeAgentBlocks([{ type: 'table', rows }]);
    expect((blocks[0] as { rows: unknown[] }).rows).toHaveLength(100);
    expect(JSON.stringify(blocks[1])).toContain('50 more rows');
  });
});

describe('council round 2: agent tables', () => {
  test('a table past 10,000 characters keeps the rows that fit and says how many were cut', () => {
    const row = (i: number) => [{ type: 'raw_text', text: `r${i}` }, { type: 'raw_text', text: 'x'.repeat(600) }];
    const { blocks, warnings } = sanitizeAgentBlocks([{ type: 'table', rows: Array.from({ length: 20 }, (_, i) => row(i)) }]);
    const table = blocks[0] as { rows: unknown[][] };
    expect(table.rows.length).toBeLessThan(20);
    expect(JSON.stringify(blocks[1])).toContain('more rows not shown');
    expect(warnings.join(' ')).toContain('10,000');
  });

  test('plainTextOfBlocks keeps card bodies and table rows', () => {
    const text = plainTextOfBlocks([
      { type: 'card', title: { type: 'mrkdwn', text: 'Preview ready' }, body: { type: 'mrkdwn', text: 'Checks passed in 4m.' } },
      { type: 'table', rows: [[{ type: 'raw_text', text: 'Item' }, { type: 'raw_text', text: 'Cost' }], [{ type: 'raw_text', text: 'Hosting' }, { type: 'raw_text', text: '$40' }]] },
    ], 1000);
    expect(text).toContain('Checks passed in 4m.');
    expect(text).toContain('Hosting · $40');
  });
});

describe('lengths and counts', () => {
  test('a header is plain text clamped to 150 characters', () => {
    const { blocks } = sanitize([{ type: 'header', text: '**Big** ' + 'x'.repeat(200) }]);
    const text = blocks[0]!.text as Json;
    expect(text.type).toBe('plain_text');
    expect(text.text as string).toStartWith('Big x');
    expect((text.text as string).length).toBe(SLACK_LIMITS.headerText);
    expect((text.text as string).endsWith('…')).toBe(true);
  });

  test('section text is clamped to 3,000 and fields to 10 × 2,000', () => {
    const { blocks } = sanitize([
      {
        type: 'section',
        text: { type: 'mrkdwn', text: 'a'.repeat(4000) },
        fields: Array.from({ length: 12 }, () => ({ type: 'mrkdwn', text: 'f'.repeat(2500) })),
      },
    ]);
    expect(((blocks[0]!.text as Json).text as string).length).toBe(SLACK_LIMITS.sectionText);
    const fields = blocks[0]!.fields as Json[];
    expect(fields).toHaveLength(SLACK_LIMITS.sectionFields);
    for (const f of fields) expect((f.text as string).length).toBe(SLACK_LIMITS.fieldText);
  });

  test('context keeps 10 elements; images pass, text is converted', () => {
    const { blocks } = sanitize([
      {
        type: 'context',
        elements: [
          { type: 'image', image_url: 'https://x.com/i.png', alt_text: 'i' },
          ...Array.from({ length: 12 }, (_, i) => ({ type: 'mrkdwn', text: `**c${i}**` })),
        ],
      },
    ]);
    const els = blocks[0]!.elements as Json[];
    expect(els).toHaveLength(SLACK_LIMITS.contextElements);
    expect(els[0]).toEqual({ type: 'image', image_url: 'https://x.com/i.png', alt_text: 'i' });
    expect(els[1]).toEqual({ type: 'mrkdwn', text: '*c0*' });
  });

  test('actions keep 25 elements and button labels 75 characters', () => {
    const { blocks, warnings } = sanitize([
      { type: 'actions', elements: Array.from({ length: 30 }, (_, i) => button(`b${i}`, 'L'.repeat(100))) },
    ]);
    const els = blocks[0]!.elements as Json[];
    expect(els).toHaveLength(SLACK_LIMITS.actionsElements);
    expect(((els[0]!.text as Json).text as string).length).toBe(SLACK_LIMITS.buttonText);
    expect(warnings).toContain('kept 25 of 30 actions');
  });

  test('a button label written as a string becomes plain_text without Markdown', () => {
    const { blocks } = sanitize([{ type: 'actions', elements: [{ type: 'button', action_id: 'b', text: '**Open**' }] }]);
    expect((blocks[0]!.elements as Json[])[0]!.text).toEqual({ type: 'plain_text', text: 'Open' });
  });

  test('block_id and action_id are clamped to 255', () => {
    const { blocks } = sanitize([{ type: 'actions', block_id: 'b'.repeat(300), elements: [button('a'.repeat(300))] }]);
    expect((blocks[0]!.block_id as string).length).toBeLessThanOrEqual(SLACK_LIMITS.blockId);
    expect(((blocks[0]!.elements as Json[])[0]!.action_id as string).length).toBe(SLACK_LIMITS.actionId);
  });
});

describe('mrkdwn written as Markdown', () => {
  test('**bold** and [label](url) are converted in a section', () => {
    const { blocks } = sanitize([{ type: 'section', text: { type: 'mrkdwn', text: '**bold** [l](https://x.com)' } }]);
    expect(blocks[0]!.text).toEqual({ type: 'mrkdwn', text: '*bold* <https://x.com|l>' });
  });

  test('a string section text becomes mrkdwn', () => {
    const { blocks } = sanitize([{ type: 'section', text: '**hi**' }]);
    expect(blocks[0]!.text).toEqual({ type: 'mrkdwn', text: '*hi*' });
  });

  test('fields and context are converted too', () => {
    const { blocks } = sanitize([
      { type: 'section', fields: [{ type: 'mrkdwn', text: '**A**' }, '**B**'] },
      { type: 'context', elements: [{ type: 'mrkdwn', text: '**C**' }] },
    ]);
    expect(blocks[0]!.fields).toEqual([
      { type: 'mrkdwn', text: '*A*' },
      { type: 'mrkdwn', text: '*B*' },
    ]);
    expect(blocks[1]!.elements).toEqual([{ type: 'mrkdwn', text: '*C*' }]);
  });

  test('plain_text keeps its type and loses ** markers', () => {
    const { blocks } = sanitize([{ type: 'section', text: { type: 'plain_text', text: '**x** y', emoji: true } }]);
    expect(blocks[0]!.text).toEqual({ type: 'plain_text', text: 'x y', emoji: true });
  });

  test('emoji is dropped from mrkdwn and verbatim from plain_text (Slack rejects both)', () => {
    const { blocks } = sanitize([
      { type: 'section', text: { type: 'mrkdwn', text: 'x', emoji: true, verbatim: true } },
      { type: 'section', text: { type: 'plain_text', text: 'y', emoji: false, verbatim: true } },
    ]);
    expect(blocks[0]!.text).toEqual({ type: 'mrkdwn', text: 'x', verbatim: true });
    expect(blocks[1]!.text).toEqual({ type: 'plain_text', text: 'y', emoji: false });
  });
});

describe('empty blocks', () => {
  test('a section with only whitespace text is dropped with a warning', () => {
    const { blocks, warnings } = sanitize([{ type: 'section', text: { type: 'mrkdwn', text: '   ' } }]);
    expect(blocks).toEqual([]);
    expect(warnings).toContain('dropped a section with no text');
  });

  test('a section with empty text but fields keeps the fields', () => {
    const { blocks } = sanitize([{ type: 'section', text: { type: 'mrkdwn', text: '' }, fields: ['a'] }]);
    expect(blocks).toEqual([{ type: 'section', fields: [{ type: 'mrkdwn', text: 'a' }] }]);
  });

  test('an empty header, context or actions block is dropped', () => {
    expect(
      sanitize([
        { type: 'header', text: ' ' },
        { type: 'context', elements: [] },
        { type: 'actions', elements: 'nope' },
      ]).blocks,
    ).toEqual([]);
  });
});

describe('markdown blocks', () => {
  test('a markdown block expands through the answer renderer', () => {
    const { blocks } = sanitize([{ type: 'markdown', text: '# Title\n\n- a\n- b' }]);
    expect(blocks.map((b) => b.type)).toEqual(['header', 'rich_text']);
    expect(((blocks[1]!.elements as Json[])[0] as Json).type).toBe('rich_text_list');
  });

  test('markdown past 12,000 characters across blocks is dropped', () => {
    const { blocks, warnings } = sanitize([
      { type: 'markdown', text: 'a '.repeat(6000) },
      { type: 'markdown', text: 'second' },
    ]);
    expect(JSON.stringify(blocks)).not.toContain('second');
    expect(warnings).toContain('dropped markdown past 12,000 characters');
  });

  test('a table in a markdown block counts as the message table', () => {
    const table = '| a | b |\n|---|---|\n| 1 | 2 |';
    const { blocks } = sanitize([
      { type: 'markdown', text: table },
      { type: 'markdown', text: table },
    ]);
    expect(blocks.map((b) => b.type)).toEqual(['table', 'rich_text']);
  });

  test('a markdown table after an agent table renders as text', () => {
    const { blocks } = sanitize([
      { type: 'table', rows: [[{ type: 'raw_text', text: 'x' }]] },
      { type: 'markdown', text: '| a | b |\n|---|---|\n| 1 | 2 |' },
    ]);
    expect(blocks.map((b) => b.type)).toEqual(['table', 'rich_text']);
  });
});

describe('blocks a message cannot hold', () => {
  test('an alert becomes a section with its level icon', () => {
    const { blocks, warnings } = sanitize([{ type: 'alert', level: 'warning', text: '**Heads up**' }]);
    expect(blocks).toEqual([{ type: 'section', text: { type: 'mrkdwn', text: ':warning: *Heads up*' } }]);
    expect(warnings).toContain('converted an alert (modals only) to a section');
  });

  test('an alert with an unknown level gets a speech balloon; an empty alert is dropped', () => {
    expect(sanitize([{ type: 'alert', text: { type: 'mrkdwn', text: 'x' } }]).blocks).toEqual([
      { type: 'section', text: { type: 'mrkdwn', text: ':speech_balloon: x' } },
    ]);
    expect(sanitize([{ type: 'alert', text: '' }]).blocks).toEqual([]);
  });

  test('a second table becomes monospace text', () => {
    const rows = [
      [
        { type: 'raw_text', text: 'a' },
        { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'b' }] }] },
      ],
      [
        { type: 'raw_text', text: '1' },
        { type: 'raw_number', value: 2 },
      ],
    ];
    const { blocks, warnings } = sanitize([
      { type: 'table', rows },
      { type: 'table', rows },
    ]);
    expect(blocks[0]!.type).toBe('table');
    expect(blocks[1]).toEqual({
      type: 'rich_text',
      elements: [{ type: 'rich_text_preformatted', elements: [{ type: 'text', text: 'a  ·  b\n1  ·  2' }] }],
    });
    expect(warnings).toContain('rendered a second table as text (one table per message)');
  });

  test('a table is clamped to 100 rows × 20 cells, null column settings and empty cells are fixed', () => {
    const row = Array.from({ length: 25 }, () => ({ type: 'raw_text', text: '' }));
    const { blocks } = sanitize([{ type: 'table', column_settings: [null, { align: 'right' }], rows: Array.from({ length: 120 }, () => row) }]);
    const rows = blocks[0]!.rows as Json[][];
    expect(rows).toHaveLength(SLACK_LIMITS.tableRows);
    expect(rows[0]).toHaveLength(SLACK_LIMITS.tableColumns);
    expect(rows[0]![0]).toEqual({ type: 'raw_text', text: ' ' });
    expect(blocks[0]!.column_settings).toEqual([{ align: 'left' }, { align: 'right' }]);
  });

  test('a table with no rows is dropped', () => {
    expect(sanitize([{ type: 'table', rows: [] }]).blocks).toEqual([]);
  });

  test('a third data_visualization is dropped', () => {
    const chart = { type: 'data_visualization', chart: { type: 'bar' } };
    const { blocks, warnings } = sanitize([chart, chart, chart]);
    expect(blocks).toHaveLength(2);
    expect(warnings).toContain('dropped a third data_visualization (two per message)');
  });

  test('file, auth_provider, plan and context_actions are dropped', () => {
    const { blocks, warnings } = sanitize([
      { type: 'file', source: 'remote' },
      { type: 'auth_provider' },
      { type: 'plan', title: 'x' },
      { type: 'context_actions', elements: [] },
    ]);
    expect(blocks).toEqual([]);
    expect(warnings).toEqual([
      'dropped a "file" block',
      'dropped a "auth_provider" block',
      'dropped a "plan" block',
      'dropped a "context_actions" block',
    ]);
  });
});

describe('cards and carousels', () => {
  test('a card clamps title to 150, body to 200, and keeps 3 buttons only', () => {
    const { blocks } = sanitize([
      {
        type: 'card',
        title: 'T'.repeat(200),
        subtitle: '**sub**',
        body: { type: 'mrkdwn', text: 'B'.repeat(300) },
        actions: [{ type: 'static_select', action_id: 's' }, button('a'), button('b'), button('c'), button('d')],
      },
    ]);
    const card = blocks[0]!;
    expect(((card.title as Json).text as string).length).toBe(SLACK_LIMITS.cardTitle);
    expect(card.subtitle).toEqual({ type: 'mrkdwn', text: '*sub*' });
    expect(((card.body as Json).text as string).length).toBe(SLACK_LIMITS.cardBody);
    expect((card.actions as Json[]).map((a) => a.action_id)).toEqual(['a', 'b', 'c']);
  });

  test('a card with no buttons loses its actions; an empty card is dropped', () => {
    const { blocks } = sanitize([
      { type: 'card', title: 'x', actions: [{ type: 'overflow', action_id: 'o' }] },
      { type: 'card', title: ' ', body: '' },
    ]);
    expect(blocks).toEqual([{ type: 'card', title: { type: 'mrkdwn', text: 'x' } }]);
  });

  test('a carousel keeps 10 cards and drops non-card elements', () => {
    const cards = Array.from({ length: 12 }, (_, i) => ({ type: 'card', title: `c${i}` }));
    const { blocks, warnings } = sanitize([{ type: 'carousel', elements: [{ type: 'section', text: 'no' }, ...cards] }]);
    const els = blocks[0]!.elements as Json[];
    expect(els).toHaveLength(SLACK_LIMITS.carouselCards);
    expect(els[0]!.title).toEqual({ type: 'mrkdwn', text: 'c0' });
    expect(warnings).toContain('kept 10 of 12 cards');
  });

  test('a carousel with no usable card is dropped', () => {
    expect(sanitize([{ type: 'carousel', elements: [{ type: 'card' }] }]).blocks).toEqual([]);
  });
});

describe('platform controls', () => {
  test('isPlatformActionId knows the platform prefixes and ids', () => {
    for (const id of ['approval_approve_1', 'stop_run', 'qa_x', 'answer_switch_agent', 'session_open', 'set_model']) {
      expect(isPlatformActionId(id)).toBe(true);
    }
    for (const id of ['open_docs', 'my_approval', 'stop', '']) expect(isPlatformActionId(id)).toBe(false);
  });

  test('platform action_ids are renamed anywhere in a block, once each', () => {
    const { blocks, warnings } = sanitize([
      { type: 'actions', elements: [button('approval_approve_1'), button('stop_run'), button('ok')] },
      { type: 'section', text: 'x', accessory: button('qa_x') },
      { type: 'card', title: 't', actions: [button('approval_deny_2')] },
    ]);
    expect((blocks[0]!.elements as Json[]).map((e) => e.action_id)).toEqual(['agent_approval_approve_1', 'agent_stop_run', 'ok']);
    expect((blocks[1]!.accessory as Json).action_id).toBe('agent_qa_x');
    expect((blocks[2]!.actions as Json[])[0]!.action_id).toBe('agent_approval_deny_2');
    expect(warnings.filter((w) => w.startsWith('renamed'))).toHaveLength(4);
  });

  test('reserved block_ids are renamed and duplicates are made unique', () => {
    const { blocks } = sanitize([
      { type: 'section', block_id: 'answer_controls', text: 'a' },
      { type: 'section', block_id: 'live_run_controls', text: 'b' },
      { type: 'section', block_id: 'mine', text: 'c' },
      { type: 'section', block_id: 'mine', text: 'd' },
      { type: 'divider', block_id: 'mine' },
      { type: 'section', block_id: 'agent_answer_controls', text: 'e' },
    ]);
    expect(blocks.map((b) => b.block_id)).toEqual([
      'agent_answer_controls',
      'agent_live_run_controls',
      'mine',
      'mine_2',
      'mine_3',
      'agent_answer_controls_2',
    ]);
  });
});

describe('caps and passthrough', () => {
  test('maxBlocks caps the output with a warning', () => {
    const { blocks, warnings } = sanitize(
      Array.from({ length: 8 }, () => ({ type: 'divider' })),
      5,
    );
    expect(blocks).toHaveLength(5);
    expect(warnings).toContain('kept 5 of 8 blocks');
  });

  test('blocks past 90,000 characters of JSON are dropped with a warning', () => {
    const big = Array.from({ length: 50 }, (_, i) => ({ type: 'section', text: { type: 'mrkdwn', text: `${i} ${'x'.repeat(2990)}` } }));
    const { blocks, warnings } = sanitize(big);
    expect(blocks.length).toBeLessThan(50);
    expect(JSON.stringify(blocks).length).toBeLessThanOrEqual(SLACK_LIMITS.blocksJson - 10_000);
    expect(warnings.some((w) => w.includes('characters of JSON'))).toBe(true);
  });

  test('the default cap is 50 blocks', () => {
    expect(sanitize(Array.from({ length: 60 }, () => ({ type: 'divider' }))).blocks).toHaveLength(SLACK_LIMITS.messageBlocks);
  });

  test('an unknown block type passes through unchanged', () => {
    const block = { type: 'future_block', payload: { a: [1, 2, { b: 'c' }] } };
    expect(sanitize([block]).blocks).toEqual([block]);
  });

  test('a container sanitizes its child blocks', () => {
    const { blocks } = sanitize([{ type: 'container', child_blocks: [{ type: 'markdown', text: 'hi' }, { type: 'file' }] }]);
    expect(blocks[0]!.child_blocks).toEqual([
      { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'hi' }] }] },
    ]);
  });
});

describe('garbage never throws', () => {
  test('non-array inputs are empty', () => {
    for (const input of [null, undefined, 5, 'blocks', { type: 'section' }]) {
      expect(sanitizeAgentBlocks(input as unknown as unknown[])).toEqual({ blocks: [], warnings: [] });
    }
  });

  test('blocks that are not typed objects are dropped', () => {
    const { blocks, warnings } = sanitize([null, 7, 'x', [], { text: 'no type' }, { type: 5 }]);
    expect(blocks).toEqual([]);
    expect(warnings).toHaveLength(6);
  });

  test('nested junk in known blocks is tolerated', () => {
    const { blocks } = sanitize([
      { type: 'section', text: { type: 'mrkdwn', text: 12 }, fields: [null, 3, { text: null }, { type: 'mrkdwn', text: 'ok' }] },
      { type: 'actions', elements: [null, 'x', { type: 'button', text: null }] },
      { type: 'card', title: { nope: true }, actions: 'none' },
      { type: 'carousel', elements: 'none' },
      { type: 'table', rows: [null, 'x', [null, 1]] , column_settings: 'x' },
      { type: 'context', elements: [null, { type: 'image' }, 4] },
      { type: 'header', text: { type: 'plain_text' } },
      { type: 'markdown', text: null },
      { type: 'alert', text: [] },
    ]);
    expect(blocks.map((b) => b.type)).toEqual(['section', 'actions', 'table', 'context']);
  });

  test('100,000 levels of nesting are cut at 32', () => {
    const deep: Json = {};
    let cur = deep;
    for (let i = 0; i < 100_000; i++) {
      cur.a = {};
      cur = cur.a as Json;
    }
    const { blocks, warnings } = sanitize([{ type: 'future_block', deep }]);
    expect(blocks).toHaveLength(1);
    expect(warnings).toContain('cut nesting deeper than 32 levels');
    expect(() => JSON.stringify(blocks)).not.toThrow();
  });

  test('a cyclic block is cut instead of recursing forever', () => {
    const cyc: Json = { type: 'future_block' };
    cyc.self = cyc;
    const { blocks } = sanitize([cyc]);
    expect(() => JSON.stringify(blocks)).not.toThrow();
  });
});

describe('fallbackTextFromBlocks', () => {
  test('a header text', () => {
    expect(fallbackTextFromBlocks([{ type: 'divider' }, { type: 'header', text: { type: 'plain_text', text: ' Title ' } }])).toBe('Title');
  });

  test('a section text, and a string text as mrkdwn', () => {
    expect(fallbackTextFromBlocks([{ type: 'section', text: { type: 'mrkdwn', text: '*hi*' } }])).toBe('*hi*');
    expect(fallbackTextFromBlocks([{ type: 'section', text: '**hi**' }])).toBe('*hi*');
  });

  test('rich text reads its leaves; list items sit on their own lines', () => {
    expect(
      fallbackTextFromBlocks([
        {
          type: 'rich_text',
          elements: [
            {
              type: 'rich_text_section',
              elements: [
                { type: 'text', text: 'Hi ' },
                { type: 'user', user_id: 'U123' },
                { type: 'text', text: ' see ' },
                { type: 'link', url: 'https://x.com', text: 'docs' },
                { type: 'emoji', name: 'tada' },
              ],
            },
            {
              type: 'rich_text_list',
              style: 'bullet',
              elements: [
                { type: 'rich_text_section', elements: [{ type: 'text', text: 'one' }] },
                { type: 'rich_text_section', elements: [{ type: 'text', text: 'two' }] },
              ],
            },
          ],
        },
      ]),
    ).toBe('Hi <@U123> see docs:tada:\n• one\n• two');
  });

  test('a card title, and the first card of a carousel', () => {
    expect(fallbackTextFromBlocks([{ type: 'card', title: { type: 'mrkdwn', text: 'Card' } }])).toBe('Card');
    expect(
      fallbackTextFromBlocks([{ type: 'carousel', elements: [{ type: 'card', title: { type: 'mrkdwn', text: 'First' } }] }]),
    ).toBe('First');
  });

  test('clips to max, and garbage reads as empty', () => {
    expect(fallbackTextFromBlocks([{ type: 'section', text: { type: 'mrkdwn', text: 'x'.repeat(50) } }], 10)).toBe(`${'x'.repeat(9)}…`);
    expect(fallbackTextFromBlocks([])).toBe('');
    expect(fallbackTextFromBlocks(null as unknown as unknown[])).toBe('');
    expect(fallbackTextFromBlocks([null, 3, { type: 'divider' }])).toBe('');
  });
});
