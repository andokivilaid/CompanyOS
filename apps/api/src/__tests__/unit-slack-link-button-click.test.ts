import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';

/**
 * A link button an agent posts ("View PR", "Open preview") opens its `url` in
 * the browser. Slack still sends a block_actions payload for the click; it
 * must not reach the agent-click catch-all, which answers "On it" and starts a
 * turn. A button without a `url` still does. Slack and the dispatcher are
 * faked at their modules.
 */

const responded: unknown[] = [];
const realUtil = await import('../channels/slack/util');
mock.module('../channels/slack/util', () => ({
  ...realUtil,
  respondViaUrl: async (_url: unknown, body: unknown) => {
    responded.push(body);
  },
}));
const realInbound = await import('../channels/slack/inbound');
mock.module('../channels/slack/inbound', () => ({
  ...realInbound,
  findSlackThread: async () => ({ projectId: 'proj-1' }),
}));
const spawned: Array<{ projectId: string; text: string }> = [];
const realDispatch = await import('../channels/slack/dispatch');
mock.module('../channels/slack/dispatch', () => ({
  ...realDispatch,
  spawnAgentTurn: async (projectId: string, _envelope: unknown, event: { text: string }) => {
    spawned.push({ projectId, text: event.text });
  },
}));

const { handleBlockAction } = await import('../channels/slack/interactivity');
afterAll(() => mock.restore());

beforeEach(() => {
  responded.length = 0;
  spawned.length = 0;
});

const click = (action: Record<string, unknown>) =>
  handleBlockAction({
    type: 'block_actions',
    team: { id: 'T1' },
    user: { id: 'U1' },
    channel: { id: 'C0CHAN0001' },
    message: { ts: '1700000000.000100', thread_ts: '1700000000.000001' },
    response_url: 'https://hooks.slack.com/actions/T1/1/x',
    actions: [action],
  } as any);

describe('agent button clicks', () => {
  test('a link button opens its url and starts no agent turn', async () => {
    await click({ action_id: 'view_pr', url: 'https://github.com/example/repo/pull/1', text: { type: 'plain_text', text: 'View PR' } });
    expect(responded).toEqual([]);
    expect(spawned).toEqual([]);
  });

  test('a link button whose callback omits the url is found in the message blocks', async () => {
    await handleBlockAction({
      type: 'block_actions',
      team: { id: 'T1' },
      user: { id: 'U1' },
      channel: { id: 'C0CHAN0001' },
      message: {
        ts: '1700000000.000100',
        thread_ts: '1700000000.000001',
        blocks: [
          {
            type: 'carousel',
            block_id: 'deploys',
            elements: [
              {
                type: 'card',
                actions: [{ type: 'button', action_id: 'open_preview', url: 'https://example.com/preview', text: { type: 'plain_text', text: 'Open preview' } }],
              },
            ],
          },
        ],
      },
      response_url: 'https://hooks.slack.com/actions/T1/1/x',
      actions: [{ action_id: 'open_preview', block_id: 'deploys', text: { type: 'plain_text', text: 'Open preview' } }],
    } as any);
    expect(responded).toEqual([]);
    expect(spawned).toEqual([]);
  });

  test('a button without a url still routes the click to the agent', async () => {
    await click({ action_id: 'pick_option', value: 'b', text: { type: 'plain_text', text: 'Option B' } });
    expect(responded).toHaveLength(1);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.projectId).toBe('proj-1');
    expect(spawned[0]!.text).toContain('Option B');
  });
});
