import { describe, expect, test } from 'bun:test';
import { blocksOf } from '@/lib/testing/session-log';
import {
  approvalWaitingWhoKey,
  connectorConnectNeed,
  connectorHandoffCallIds,
  connectorHandoffCopy,
  connectorHandoffToast,
  isConnectorCallTool,
  isConnectorConnected,
  prettifyConnectorName,
} from './connector-handoff';

describe('prettifyConnectorName', () => {
  test('title-cases snake/kebab slugs', () => {
    expect(prettifyConnectorName('google_drive')).toBe('Google Drive');
    expect(prettifyConnectorName('gmail')).toBe('Gmail');
    expect(prettifyConnectorName('hub-spot')).toBe('Hub Spot');
  });

  test('falls back to the slug itself when it yields nothing', () => {
    expect(prettifyConnectorName('')).toBe('');
    expect(prettifyConnectorName('___')).toBe('___');
  });
});

describe('connectorConnectNeed', () => {
  const input = { connector: 'gmail', action: 'send_email' };

  test('null when parsed is null', () => {
    expect(connectorConnectNeed(input, null)).toBeNull();
  });

  test('null when the call succeeded', () => {
    expect(connectorConnectNeed(input, { ok: true, status: 'ok' })).toBeNull();
  });

  test('null when denied for a reason other than connector_not_connected', () => {
    expect(
      connectorConnectNeed(input, { ok: false, status: 'denied', reason: 'account_required' }),
    ).toBeNull();
  });

  test('null when connector_not_connected but the denial minted no link', () => {
    expect(
      connectorConnectNeed(input, {
        ok: false,
        status: 'denied',
        reason: 'connector_not_connected',
      }),
    ).toBeNull();
  });

  test('extracts slug + label + url from a connect_url denial', () => {
    expect(
      connectorConnectNeed(input, {
        ok: false,
        status: 'denied',
        reason: 'connector_not_connected',
        connect_url: 'https://kortix.com/connect/abc123',
      }),
    ).toEqual({ slug: 'gmail', label: 'Gmail', connectUrl: 'https://kortix.com/connect/abc123' });
  });

  test('falls back to the tool input connector when the payload omits it', () => {
    expect(
      connectorConnectNeed(input, {
        ok: false,
        status: 'denied',
        reason: 'connector_not_connected',
        connect_url: 'https://kortix.com/connect/abc123',
        connector: undefined,
      }),
    ).toEqual({ slug: 'gmail', label: 'Gmail', connectUrl: 'https://kortix.com/connect/abc123' });
  });

  test('null when neither payload nor input names a connector', () => {
    expect(
      connectorConnectNeed(
        {},
        {
          ok: false,
          status: 'denied',
          reason: 'connector_not_connected',
          connect_url: 'https://kortix.com/connect/abc123',
        },
      ),
    ).toBeNull();
  });
});

describe('isConnectorCallTool', () => {
  test('matches the registry spellings of kortix-connectors_call', () => {
    expect(isConnectorCallTool('kortix-connectors_call')).toBe(true);
    expect(isConnectorCallTool('kortix_connectors_call')).toBe(true);
    expect(isConnectorCallTool('kortix-connectors-call')).toBe(true);
    expect(isConnectorCallTool('mcp/kortix-connectors_call')).toBe(true);
  });

  test('rejects the other connector tools', () => {
    expect(isConnectorCallTool('kortix-connectors_discover')).toBe(false);
    expect(isConnectorCallTool('kortix-connectors_connectors')).toBe(false);
    expect(isConnectorCallTool('bash')).toBe(false);
  });
});

function toolPart(callID: string, tool: string, state: Record<string, unknown>): unknown {
  return {
    type: 'tool',
    id: `prt_${callID}`,
    callID,
    tool,
    sessionID: 's',
    messageID: 'm',
    state: { input: {}, ...state },
  };
}

describe('connectorHandoffCallIds', () => {
  const connect = JSON.stringify({
    ok: false,
    status: 'denied',
    reason: 'connector_not_connected',
    connect_url: 'https://kortix.com/connect/abc',
    connector: 'gmail',
  });
  const approval = JSON.stringify({ status: 'pending_approval', execution_id: 'exec_1', connector: 'gmail' });

  test('collects connection setup calls only', () => {
    const ids = connectorHandoffCallIds(
      blocksOf([
        toolPart('c1', 'kortix-connectors_call', { status: 'completed', output: connect }),
        toolPart('c2', 'kortix-connectors_call', { status: 'completed', output: approval }),
        toolPart('c3', 'kortix-connectors_call', { status: 'completed', output: JSON.stringify({ ok: true }) }),
        toolPart('c4', 'bash', { status: 'completed', output: approval }),
        { type: 'text', id: 't', text: 'hi' },
      ]),
    );
    expect(ids).toEqual(['c1']);
  });

  test('a running or unparsable call is not a hand-off', () => {
    expect(
      connectorHandoffCallIds(
        blocksOf([
          toolPart('c1', 'kortix-connectors_call', { status: 'running' }),
          toolPart('c2', 'kortix-connectors_call', { status: 'completed', output: 'not json' }),
        ]),
      ),
    ).toEqual([]);
  });
});

describe('approvalWaitingWhoKey', () => {
  test('a session started with an API token: managers decide, the launcher is not named', () => {
    expect(approvalWaitingWhoKey('managers')).toBe('approvals.waitingManagers');
  });

  test('otherwise, or unknown: the launcher or a manager', () => {
    expect(approvalWaitingWhoKey('managers_and_launcher')).toBe('approvals.waitingWho');
    expect(approvalWaitingWhoKey(undefined)).toBe('approvals.waitingWho');
  });
});

describe('connectorHandoffCopy', () => {
  test('names the provider in the title, the body, and the action', () => {
    expect(connectorHandoffCopy('Gmail')).toEqual({
      title: 'Connect Gmail',
      body: 'You sign in on Gmail in the browser, then come back to this chat. Kortix never sees your password.',
      action: 'Continue to Gmail',
    });
  });

  test('names the project when the link does', () => {
    expect(connectorHandoffCopy('Gmail', 'Acme').title).toBe('Connect Gmail to Acme');
    expect(connectorHandoffCopy('Gmail', null).title).toBe('Connect Gmail');
  });
});

describe('connectorHandoffToast', () => {
  test('names the provider both ways', () => {
    expect(connectorHandoffToast('Gmail', true)).toBe('Gmail connected');
    expect(connectorHandoffToast('Gmail', false)).toBe('Gmail not connected');
  });
});

describe('isConnectorConnected', () => {
  test('true only when secretSet is true', () => {
    expect(isConnectorConnected({ secretSet: true })).toBe(true);
    expect(isConnectorConnected({ secretSet: false })).toBe(false);
    expect(isConnectorConnected(null)).toBe(false);
    expect(isConnectorConnected(undefined)).toBe(false);
  });
});
