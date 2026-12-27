import { describe, expect, test } from 'bun:test';
import { connectorRequestDigest } from './request-digest';

describe('connectorRequestDigest', () => {
  test('is stable across object key order', () => {
    expect(
      connectorRequestDigest(
        'gmail',
        'send_email',
        {
          subject: 'Invoice',
          to: 'finance@example.com',
        },
        {
          connectionId: 'connection-1',
          provider: 'composio',
          baseUrl: null,
          binding: { kind: 'composio' },
        },
      ),
    ).toBe(
      connectorRequestDigest(
        'gmail',
        'send_email',
        {
          to: 'finance@example.com',
          subject: 'Invoice',
        },
        {
          binding: { kind: 'composio' },
          baseUrl: null,
          provider: 'composio',
          connectionId: 'connection-1',
        },
      ),
    );
  });

  test('changes when any authorized argument changes', () => {
    const approved = connectorRequestDigest(
      'gmail',
      'send_email',
      {
        to: 'finance@example.com',
        subject: 'Invoice',
      },
      {
        connectionId: 'connection-1',
        provider: 'composio',
        baseUrl: null,
        binding: { kind: 'composio' },
      },
    );
    const changedRecipient = connectorRequestDigest(
      'gmail',
      'send_email',
      {
        to: 'outside@example.net',
        subject: 'Invoice',
      },
      {
        connectionId: 'connection-1',
        provider: 'composio',
        baseUrl: null,
        binding: { kind: 'composio' },
      },
    );
    expect(changedRecipient).not.toBe(approved);
  });

  test('changes when the credential connection or action binding changes', () => {
    const args = { to: 'finance@example.com', subject: 'Invoice' };
    const approved = connectorRequestDigest('gmail', 'send_email', args, {
      connectionId: 'connection-1',
      provider: 'composio',
      baseUrl: null,
      binding: { kind: 'composio', toolkit: 'gmail', toolSlug: 'GMAIL_SEND_EMAIL' },
    });
    const changedConnection = connectorRequestDigest('gmail', 'send_email', args, {
      connectionId: 'connection-2',
      provider: 'composio',
      baseUrl: null,
      binding: { kind: 'composio', toolkit: 'gmail', toolSlug: 'GMAIL_SEND_EMAIL' },
    });
    const changedBinding = connectorRequestDigest('gmail', 'send_email', args, {
      connectionId: 'connection-1',
      provider: 'composio',
      baseUrl: null,
      binding: { kind: 'composio', toolkit: 'gmail', toolSlug: 'GMAIL_SEND_DRAFT' },
    });
    expect(changedConnection).not.toBe(approved);
    expect(changedBinding).not.toBe(approved);
  });
});
