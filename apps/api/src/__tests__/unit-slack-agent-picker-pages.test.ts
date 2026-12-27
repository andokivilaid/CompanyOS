import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { chatIdentityStub } from './helpers/chat-identity-stub';
import type { SlackInteractionPayload } from '../channels/slack/types';

let allowed = true;
const writes: Array<{ channel: unknown; agent: string | null }> = [];
const loads: unknown[] = [];
const selections: unknown[] = [];
let foreignRow = false;
let catalog: Array<{ name: string; description: string | null }> = [];
const replies: unknown[] = [];
const realIdentity = await import('../channels/core/identity');
mock.module('../channels/core/identity', () => ({ ...realIdentity, ...chatIdentityStub({
  resolveProjectChatActor: async () => allowed ? { userId: 'synthetic-user' } : { reason: 'not_member' },
}) }));
const realSelection = await import('../channels/slack/selection');
mock.module('../channels/slack/selection', () => ({ ...realSelection,
  currentChannelSelection: async (input: unknown) => { selections.push(input); return { projectId: 'synthetic-project', agentName: 'agent-100', sessionModel: null, conversationPolicy: null, foreignRow }; },
  setChannelAgent: async (channel: unknown, agent: string | null) => { writes.push({ channel, agent }); return { ok: true }; },
}));
const realScoped = await import('../channels/scoped-agents');
mock.module('../channels/scoped-agents', () => ({ ...realScoped, userMayLaunchProjectAgent: async () => true }));
const realPicker = await import('../channels/slack/agent-picker');
mock.module('../channels/slack/agent-picker', () => ({ ...realPicker,
  loadScopedChannelAgents: async (input: unknown) => { loads.push(input); return catalog; },
}));
const realUtil = await import('../channels/slack/util');
mock.module('../channels/slack/util', () => ({ ...realUtil,
  respondViaUrl: async (_url: unknown, body: unknown) => { replies.push(body); },
}));
const realApi = await import('../channels/slack-api');
mock.module('../channels/slack-api', () => ({ ...realApi,
  updateModal: async (_token: string, _id: string, view: unknown) => { replies.push(view); return true; },
}));
const realInstalls = await import('../channels/install-store');
mock.module('../channels/install-store', () => ({ ...realInstalls, loadSlackTokenForProject: async () => 'synthetic-token' }));
const realLink = await import('../channels/slack/link');
mock.module('../channels/slack/link', () => ({ ...realLink, linkedSlackProject: async () => 'synthetic-project', recordSlackChannel: async () => {} }));
mock.module('../channels/slack-oauth-mode', () => ({
  slackOauthMode: () => ({ available: true, signingSecret: 'synthetic-signing-secret' }),
}));
const { handleBlockAction } = await import('../channels/slack/interactivity');
(await import('../channels/slack/routes')).registerSlackWebhookRoutes();
const { slackWebhookApp } = await import('../channels/slack/app');
const { buildAgentPickerBlocks, buildAgentUnavailablePickerBlocks } = realPicker;

afterAll(() => mock.restore());
beforeEach(() => { allowed = true; writes.length = 0; loads.length = 0; replies.length = 0; selections.length = 0; foreignRow = false; });

function click(action: { action_id: string; value: string }, modal = false) {
  const payload: SlackInteractionPayload = {
    type: 'block_actions', team: { id: 'T-SYNTHETIC' }, user: { id: 'U-SYNTHETIC' },
    ...(modal ? { view: { id: 'V-SYNTHETIC', private_metadata: 'C-SYNTHETIC' } } : { channel: { id: 'C-SYNTHETIC' } }),
    actions: [action],
  };
  return handleBlockAction(payload);
}
function buttons(value: unknown): Array<{ action_id: string; value: string }> {
  const result: Array<{ action_id: string; value: string }> = [];
  function visit(item: unknown) {
    if (!item || typeof item !== 'object') return;
    if ('action_id' in item && typeof item.action_id === 'string' && 'value' in item && typeof item.value === 'string') {
      result.push({ action_id: item.action_id, value: item.value });
    }
    for (const child of Object.values(item)) {
      if (Array.isArray(child)) child.forEach(visit); else visit(child);
    }
  }
  visit(value);
  return result;
}

describe('public picker → real block-action and settings handlers', () => {
  for (const count of [48, 49, 101]) for (const recovery of [false, true]) {
    test(`${recovery ? 'recovery' : 'normal'} ${count}: every agent reachable, selection and reset keep channel`, async () => {
      catalog = Array.from({ length: count }, (_, i) => ({ name: `agent-${i}`, description: null }));
      let blocks: unknown = recovery
        ? buildAgentUnavailablePickerBlocks({ channelId: 'C-SYNTHETIC', badAgent: 'deleted', agents: catalog })
        : buildAgentPickerBlocks('C-SYNTHETIC', 'agent-100', catalog);
      const reached: string[] = [];
      for (let page = 0; page < 10; page++) {
        expect(Array.isArray(blocks) && blocks.length <= 50).toBe(true);
        const actions = buttons(blocks);
        for (const action of actions.filter((a) => a.action_id.startsWith('set_agent_'))) {
          await click(action);
          const last = writes.at(-1);
          expect(last?.channel).toEqual({ teamId: 'T-SYNTHETIC', channelId: 'C-SYNTHETIC', oneToOne: false });
          const target: unknown = JSON.parse(action.value);
          expect(target && typeof target === 'object' && 'a' in target ? target.a || null : undefined).toBe(last?.agent);
          if (last?.agent) reached.push(last.agent);
        }
        const next = actions.find((a) => a.action_id.startsWith('agent_picker_page_') && JSON.parse(a.value).p === page + 1);
        if (!next) break;
        await click(next);
        const reply = replies.at(-1);
        expect(reply && typeof reply === 'object' && 'blocks' in reply).toBe(true);
        blocks = reply && typeof reply === 'object' && 'blocks' in reply ? reply.blocks : [];
      }
      expect(reached).toEqual(catalog.map((a) => a.name));
      expect(writes.filter((w) => w.agent === null).length).toBeGreaterThan(0);
      expect(loads.every((input) => JSON.stringify(input).includes('U-SYNTHETIC'))).toBe(true);
    });
  }
  test('malformed picks do not reset the override; forbidden caller cannot change it', async () => {
    for (const value of ['invalid', 'null', '{}', '[]', '{"c":"C-SYNTHETIC","a":42}', '{"c":"","a":"agent-0"}', '{"c":"C-OTHER","a":"agent-0"}']) {
      await click({ action_id: 'set_agent_agent-0', value });
    }
    expect(writes).toEqual([]);
    allowed = false;
    await click({ action_id: 'set_agent_agent-0', value: JSON.stringify({ c: 'C-SYNTHETIC', a: 'agent-0' }) });
    expect(writes).toEqual([]);
    expect(JSON.stringify(replies)).toContain('Only a workspace manager');
  });
  test('navigation rejects malformed pages and a different signed channel', async () => {
    for (const value of ['null', '{}', 'invalid', '{"c":"C-SYNTHETIC","p":-1}', '{"c":"C-SYNTHETIC","p":0.5}', '{"c":"C-OTHER","p":1}']) {
      await click({ action_id: 'agent_picker_page_1', value });
    }
    expect(loads).toEqual([]);
    expect(replies).toEqual([]);
  });
  test('modal navigation uses private_metadata and keeps all messages bounded', async () => {
    catalog = Array.from({ length: 101 }, (_, i) => ({ name: `agent-${i}`, description: null }));
    await click({ action_id: 'agent_picker_page_1', value: JSON.stringify({ c: 'C-SYNTHETIC', p: 1 }) }, true);
    expect(JSON.stringify(replies)).toContain('agent-46');
    expect(JSON.stringify(replies)).toContain('private_metadata');
    expect(writes).toEqual([]);
  });
});


test('signed HTTP interactivity adapter passes navigation to the real handler', async () => {
  catalog = Array.from({ length: 101 }, (_, i) => ({ name: `agent-${i}`, description: null }));
  const body = new URLSearchParams({ payload: JSON.stringify({
    type: 'block_actions', team: { id: 'T-BOUNDARY' }, user: { id: 'U-BOUNDARY' }, channel: { id: 'C-BOUNDARY' },
    actions: [{ action_id: 'agent_picker_page_2', value: JSON.stringify({ c: 'C-BOUNDARY', p: 2 }) }],
  }) }).toString();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v0=${createHmac('sha256', 'synthetic-signing-secret').update(`v0:${timestamp}:${body}`).digest('hex')}`;
  const response = await slackWebhookApp.request('/interactivity', {
    method: 'POST', body,
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature },
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
  expect(loads).toEqual([{ teamId: 'T-BOUNDARY', projectId: 'synthetic-project', slackUserId: 'U-BOUNDARY' }]);
  expect(JSON.stringify(replies)).toContain('agent-100');
  expect(JSON.stringify(replies)).not.toContain('agent-91');
  expect(writes).toEqual([]);
});

test('own-app page navigation passes project scope and refuses a foreign binding', async () => {
  catalog = Array.from({ length: 101 }, (_, i) => ({ name: `agent-${i}`, description: null }));
  const payload: SlackInteractionPayload = {
    type: 'block_actions', team: { id: 'T-OWN' }, user: { id: 'U-OWN' }, channel: { id: 'C-OWN' },
    actions: [{ action_id: 'agent_picker_page_1', value: JSON.stringify({ c: 'C-OWN', p: 1 }) }],
  };
  const inbound = { kind: 'project', projectId: 'synthetic-project', teamId: 'T-OWN' } satisfies import('../channels/slack/inbound').SlackInbound;
  await handleBlockAction(payload, inbound);
  expect(selections).toEqual([{ teamId: 'T-OWN', channelId: 'C-OWN', projectId: 'synthetic-project' }]);
  expect(loads).toHaveLength(1);
  loads.length = 0;
  foreignRow = true;
  await handleBlockAction(payload, inbound);
  expect(loads).toEqual([]);
});


test('previous page, stale page clamp, empty reset and small-list marker', async () => {
  catalog = Array.from({ length: 101 }, (_, i) => ({ name: `agent-${i}`, description: null }));
  await click({ action_id: 'agent_picker_page_2', value: JSON.stringify({ c: 'C-SYNTHETIC', p: 2 }) });
  const previous = buttons(replies.at(-1)).find((a) => a.action_id === 'agent_picker_page_1');
  expect(previous).toBeDefined();
  if (!previous) throw new Error('previous page missing');
  await click(previous);
  expect(JSON.stringify(replies.at(-1))).toContain('agent-46');
  expect(buttons(replies.at(-1)).map((a) => a.action_id)).not.toContain('set_agent_agent-100');
  await click({ action_id: 'agent_picker_page_999', value: JSON.stringify({ c: 'C-SYNTHETIC', p: 999 }) });
  expect(JSON.stringify(replies.at(-1))).toContain('agent-100');
  const empty = buildAgentPickerBlocks('C-SYNTHETIC', null, []);
  expect(buttons(empty).map((a) => a.action_id)).toEqual(['set_agent_default']);
  await click(buttons(empty)[0] ?? { action_id: '', value: '' });
  expect(writes.at(-1)?.agent).toBeNull();
  const small = buildAgentPickerBlocks('C-SYNTHETIC', 'agent-0', [{ name: 'agent-0', description: 'Synthetic' }]);
  expect(JSON.stringify(small)).toContain('✓ Current');
  expect(buttons(small).map((a) => a.action_id)).toEqual(['set_agent_default', 'set_agent_agent-0']);
});
