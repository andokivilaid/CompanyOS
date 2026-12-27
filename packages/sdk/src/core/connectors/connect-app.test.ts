import { describe, expect, test } from 'bun:test';

import type { AdminConnector } from '../rest/projects-client/connectors';
import { resolveConnectApp } from './connect-app';

const connector = (fields: Partial<AdminConnector>): AdminConnector =>
  ({
    slug: 'gmail',
    name: 'Gmail',
    provider: 'composio',
    status: 'active',
    state: 'needs_account',
    authorizationStrategy: 'project',
    authSecret: null,
    secretSet: false,
    actions: [],
    sensitive: false,
    credentialMode: 'shared',
    ...fields,
  }) as AdminConnector;

describe('resolveConnectApp', () => {
  test('a connector the person has not signed in to needs a sign-in, one they have reads connected', () => {
    expect(resolveConnectApp('gmail', [connector({})])).toMatchObject({ kind: 'connector', slug: 'gmail', state: 'sign_in' });
    expect(resolveConnectApp('gmail', [connector({ state: 'connected' })])).toMatchObject({ state: 'connected' });
  });

  test('an MCP server signs in through its hosted page, a key-based API needs setup on its own page', () => {
    expect(resolveConnectApp('stripe', [connector({ slug: 'stripe', provider: 'mcp' })])).toMatchObject({ state: 'sign_in' });
    for (const provider of ['openapi', 'http', 'graphql', 'postman', 'channel', 'computer'] as const) {
      expect(resolveConnectApp('unsplash', [connector({ slug: 'unsplash', provider })])).toMatchObject({ state: 'setup' });
    }
  });

  test('a disabled or failing connector is an error, never a sign-in', () => {
    expect(resolveConnectApp('gmail', [connector({ state: 'disabled', status: 'disabled' })])).toMatchObject({ state: 'error' });
    expect(resolveConnectApp('gmail', [connector({ state: 'error', status: 'error' })])).toMatchObject({ state: 'error' });
  });

  test('an app the workspace does not have is missing', () => {
    expect(resolveConnectApp('canva', [connector({})])).toEqual({ kind: 'connector', slug: 'canva', state: 'missing', connector: null });
  });

  test('without a list (loading, or a member who may not read it) the state is unknown', () => {
    expect(resolveConnectApp('gmail', null)).toEqual({ kind: 'connector', slug: 'gmail', state: 'unknown', connector: null });
  });

  test('the slug matches in any case, then the display name', () => {
    expect(resolveConnectApp('Google Drive', [connector({ slug: 'google-drive', name: 'Drive' })])).toMatchObject({ slug: 'google-drive', state: 'sign_in' });
    expect(resolveConnectApp('notion', [connector({ slug: 'notion-2', name: 'Notion' })])).toMatchObject({ slug: 'notion-2' });
  });

  test('Claude and ChatGPT are the person\'s AI plans, unless a connector has that exact slug', () => {
    expect(resolveConnectApp('claude', [])).toEqual({ kind: 'model', provider: 'anthropic' });
    for (const app of ['chatgpt', 'ChatGPT', 'gpt', 'codex', 'openai']) {
      expect(resolveConnectApp(app, null)).toEqual({ kind: 'model', provider: 'openai' });
    }
    expect(resolveConnectApp('openai', [connector({ slug: 'openai', provider: 'openapi' })])).toMatchObject({ kind: 'connector', slug: 'openai' });
  });
});
