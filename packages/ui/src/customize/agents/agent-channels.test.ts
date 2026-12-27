import { describe, expect, test } from 'bun:test';

import { agentChannelRows } from './agent-channels';

describe('the channels an agent answers on', () => {
  const input = {
    defaultAgent: 'support',
    numbers: [
      { phone_number: '+15550000001', label: 'Sales line', agent_name: 'sales' },
      { phone_number: '+15550000002', label: '', agent_name: null },
    ],
    inboxes: [
      { connection_id: 'c1', email: 'sales@example.test', display_name: 'Sales', agent_name: 'sales' },
      { connection_id: 'c2', email: 'help@example.test', display_name: null, agent_name: null },
    ],
    bindings: [
      { bindingId: 'b1', platform: 'slack', channelId: 'C1', channelName: 'deals', effectiveAgent: { agent: 'sales' } },
      { bindingId: 'b2', platform: 'teams', channelId: 'T1', channelName: 'Ops', threadTitle: 'Ops › Incidents', effectiveAgent: { agent: 'support' } },
    ],
  };

  test('a channel set to the agent is its own', () => {
    expect(agentChannelRows('sales', input)).toEqual({
      phone: [{ id: '+15550000001', name: 'Sales line', detail: '+15550000001' }],
      email: [{ id: 'c1', name: 'Sales', detail: 'sales@example.test' }],
      threads: [{ id: 'b1', name: 'deals', detail: 'Slack' }],
    });
  });

  test('a number or inbox with no agent set answers as the default agent; a thread as its effective agent', () => {
    expect(agentChannelRows('support', input)).toEqual({
      phone: [{ id: '+15550000002', name: '+15550000002', detail: null }],
      email: [{ id: 'c2', name: 'help@example.test', detail: null }],
      threads: [{ id: 'b2', name: 'Ops › Incidents', detail: 'Teams' }],
    });
    expect(agentChannelRows('other', input)).toEqual({ phone: [], email: [], threads: [] });
  });
});
