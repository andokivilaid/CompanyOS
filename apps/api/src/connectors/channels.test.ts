import { describe, expect, test } from 'bun:test';
import { SLACK_CHANNEL_CONNECTOR_SLUG, channelArgRefusal, channelCatalog, channelDefaultSlug, undeclaredChannelArg, withChannelDefaults } from './channels';
import { executeCall } from './call';
import { type GatewayDeps, handleCall } from './gateway';

describe('channelDefaultSlug', () => {
  test('maps slack to its reserved, non-shadowable slug', () => {
    expect(channelDefaultSlug('slack')).toBe(SLACK_CHANNEL_CONNECTOR_SLUG);
    expect(SLACK_CHANNEL_CONNECTOR_SLUG).not.toBe('slack');
  });
});

describe('Slack curated defaults reach the outgoing request', () => {
  async function sent(actionPath: string, args: Record<string, unknown>) {
    let url = '';
    const action = channelCatalog('slack').find((a) => a.path === actionPath)!;
    await executeCall({
      binding: action.binding,
      baseUrl: 'https://slack.com/api',
      auth: { type: 'bearer' } as never,
      secret: 'xoxb-test',
      args: withChannelDefaults('slack', actionPath, args),
      paramHints: {},
      fetchImpl: (async (u: string) => {
        url = u;
        return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } });
      }) as never,
    });
    return new URL(url).searchParams;
  }

  test('list_channels {} sends private channels and hides archived', async () => {
    const q = await sent('list_channels', {});
    expect(q.get('exclude_archived')).toBe('true');
    expect(q.get('types')).toBe('public_channel,private_channel');
  });

  test('an explicit arg wins over the default', async () => {
    const q = await sent('list_channels', { exclude_archived: false, types: 'public_channel' });
    expect(q.get('exclude_archived')).toBe('false');
    expect(q.get('types')).toBe('public_channel');
  });

  test('get_history applies limit 20; get_thread and list_users leave the Slack default', async () => {
    expect((await sent('get_history', { channel: 'C1' })).get('limit')).toBe('20');
    expect((await sent('get_history', { channel: 'C1', limit: 5 })).get('limit')).toBe('5');
    expect((await sent('get_thread', { channel: 'C1', ts: '1' })).get('limit')).toBeNull();
    expect((await sent('list_users', {})).get('limit')).toBeNull();
  });

  test('history pagination is advertised and reaches Slack unchanged', async () => {
    const action = channelCatalog('slack').find((a) => a.path === 'get_history');
    const args = { channel: 'C1', cursor: 'page+2=', oldest: '1700000000.000001', latest: '1800000000.000002', inclusive: true };
    const properties = action?.inputSchema?.properties;
    for (const key of Object.keys(args)) expect(properties).toHaveProperty(key);
    expect(undeclaredChannelArg('slack', 'get_history', args)).toBeNull();
    const query = await sent('get_history', args);
    for (const [key, value] of Object.entries(args)) expect(query.get(key)).toBe(String(value));
  });

  test('history preserves explicit false and empty cursor without sending omitted bounds', async () => {
    const query = await sent('get_history', { channel: 'C1', cursor: '', inclusive: false });
    expect(query.get('cursor')).toBe('');
    expect(query.get('inclusive')).toBe('false');
    expect(query.has('oldest')).toBe(false);
    expect(query.has('latest')).toBe(false);
    expect(undeclaredChannelArg('slack', 'get_history', { channel: 'C1', typo: 'value' })).not.toBeNull();
  });

  test('the gateway accepts history bounds and returns the next cursor', async () => {
    let requestUrl = '';
    const action = channelCatalog('slack').find((entry) => entry.path === 'get_history');
    if (!action) throw new Error('get_history action missing');
    const deps: GatewayDeps = {
      loadConnectorBySlug: async () => ({
        connectorId: 'connector-synthetic', slug: SLACK_CHANNEL_CONNECTOR_SLUG,
        provider: 'channel', platform: 'slack', baseUrl: 'https://slack.com/api',
        auth: { type: 'bearer', in: 'header', name: null, prefix: null },
        hasAuth: true, credentialMode: 'shared', enabled: true,
      }),
      loadAction: async () => ({ ...action, relPath: 'get_history' }),
      resolveCredential: async () => 'synthetic-token',
      loadPolicies: async () => [],
      recordExecution: async () => 'execution-synthetic',
      fetchImpl: async (url) => {
        requestUrl = String(url);
        return new Response(JSON.stringify({ ok: true, messages: [], response_metadata: { next_cursor: 'page-3' } }));
      },
    };
    const result = await handleCall(deps, {
      projectId: 'project-synthetic', accountId: 'account-synthetic',
      subject: { userId: 'user-synthetic', groupIds: [] },
      connectorSlug: SLACK_CHANNEL_CONNECTOR_SLUG, actionPath: 'get_history',
      args: { channel: 'C0PUBLIC', cursor: 'page+2=', oldest: '0.000001', latest: '9.999999', inclusive: false },
    });
    expect(result.status).toBe('ok');
    expect(result).toHaveProperty('data.response_metadata.next_cursor', 'page-3');
    const url = new URL(requestUrl);
    expect(url.pathname).toBe('/api/conversations.history');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      channel: 'C0PUBLIC', cursor: 'page+2=', oldest: '0.000001', latest: '9.999999', inclusive: 'false', limit: '20',
    });
  });

  test('non-slack platforms and http connectors are untouched', () => {
    expect(withChannelDefaults('teams', 'list_channels', {})).toEqual({});
  });
});

describe('Slack send_message reply_broadcast ("Also send to channel")', () => {
  /** One send_message through the gateway; `body` is what Slack received, null when nothing went out. */
  async function post(args: Record<string, unknown>) {
    let body: Record<string, unknown> | null = null;
    const action = channelCatalog('slack').find((entry) => entry.path === 'send_message');
    if (!action) throw new Error('send_message action missing');
    const deps: GatewayDeps = {
      loadConnectorBySlug: async () => ({
        connectorId: 'connector-synthetic', slug: SLACK_CHANNEL_CONNECTOR_SLUG,
        provider: 'channel', platform: 'slack', baseUrl: 'https://slack.com/api',
        auth: { type: 'bearer', in: 'header', name: null, prefix: null },
        hasAuth: true, credentialMode: 'shared', enabled: true,
      }),
      loadAction: async () => ({ ...action, relPath: 'send_message' }),
      resolveCredential: async () => 'synthetic-token',
      loadPolicies: async () => [],
      recordExecution: async () => 'execution-synthetic',
      fetchImpl: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ ok: true, channel: 'C0PUBLIC', ts: '2.000200', message: { subtype: 'thread_broadcast' } }));
      },
    };
    const result = await handleCall(deps, {
      projectId: 'project-synthetic', accountId: 'account-synthetic',
      subject: { userId: 'user-synthetic', groupIds: [] },
      connectorSlug: SLACK_CHANNEL_CONNECTOR_SLUG, actionPath: 'send_message', args,
    });
    return { result, body: body as Record<string, unknown> | null };
  }

  test('the action declares reply_broadcast as a boolean', () => {
    const action = channelCatalog('slack').find((entry) => entry.path === 'send_message');
    expect(action?.inputSchema?.properties).toHaveProperty('reply_broadcast.type', 'boolean');
  });

  test('a thread reply with reply_broadcast: true reaches chat.postMessage with it', async () => {
    const { result, body } = await post({ channel: 'C0PUBLIC', thread_ts: '1.000100', text: 'hi', reply_broadcast: true });
    expect(result.status).toBe('ok');
    expect(body).toMatchObject({ channel: 'C0PUBLIC', thread_ts: '1.000100', reply_broadcast: true });
  });

  test('reply_broadcast: false is accepted and posts as before', async () => {
    const { result, body } = await post({ channel: 'C0PUBLIC', thread_ts: '1.000100', text: 'hi', reply_broadcast: false });
    expect(result.status).toBe('ok');
    expect(body).toMatchObject({ thread_ts: '1.000100', reply_broadcast: false });
  });

  test('a call without reply_broadcast sends no reply_broadcast', async () => {
    const { result, body } = await post({ channel: 'C0PUBLIC', thread_ts: '1.000100', text: 'hi' });
    expect(result.status).toBe('ok');
    expect(body).not.toBeNull();
    expect(body).not.toHaveProperty('reply_broadcast');
  });

  test('reply_broadcast: true without thread_ts is refused before any post', async () => {
    for (const args of [
      { channel: 'C0PUBLIC', text: 'hi', reply_broadcast: true },
      { channel: 'C0PUBLIC', thread_ts: '', text: 'hi', reply_broadcast: true },
    ]) {
      const { result, body } = await post(args);
      expect(result).toMatchObject({ status: 'denied', reason: 'invalid_args' });
      expect(result).toHaveProperty('message', expect.stringContaining('reply_broadcast needs thread_ts'));
      expect(body).toBeNull();
    }
  });

  test('a reply_broadcast that is not a boolean is refused before any post', async () => {
    const { result, body } = await post({ channel: 'C0PUBLIC', thread_ts: '1.000100', text: 'hi', reply_broadcast: 'yes' });
    expect(result).toMatchObject({ status: 'denied', reason: 'invalid_args' });
    expect(result).toHaveProperty('message', expect.stringContaining('reply_broadcast must be boolean, not string'));
    expect(body).toBeNull();
  });

  test('reply_broadcast: null means not set: accepted, and Slack receives no reply_broadcast', async () => {
    for (const args of [
      { channel: 'C0PUBLIC', thread_ts: '1.000100', text: 'hi', reply_broadcast: null },
      { channel: 'C0PUBLIC', text: 'hi', reply_broadcast: null },
    ]) {
      const { result, body } = await post(args);
      expect(result.status).toBe('ok');
      expect(body).not.toBeNull();
      expect(body).not.toHaveProperty('reply_broadcast');
    }
  });

  test('the rule is send_message only; an undeclared argument still comes first', () => {
    expect(channelArgRefusal('slack', 'update_message', { channel: 'C1', ts: '1.1', text: 'x' })).toBeNull();
    expect(channelArgRefusal('slack', 'send_message', { channel: 'C1', reply_broadcast: true, typo: 1 })).toContain('takes no argument "typo"');
  });
});
