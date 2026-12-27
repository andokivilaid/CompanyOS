import { describe, expect, test } from 'bun:test';
import type { Connection } from '@kortix/sdk';

import { accountReach, agentBrowserAccounts, ownVault } from './agent-browser';

const AGENT = 'sa-scout';
const VIEWER = 'user-viewer';
const account = (id: string, over: Partial<Connection> = {}) =>
  ({
    connection_id: id,
    connector_alias: 'kortix-browser',
    owner_type: 'project',
    owner_id: null,
    label: id,
    status: 'active',
    is_default: false,
    metadata: {},
    shared_with: [],
    ...over,
  }) as Connection;
const sharedWith = (principal_type: 'agent' | 'member', principal_id: string) =>
  [{ grant_id: 'g', principal_type, principal_id, label: '', expires_at: null }] as Connection['shared_with'];

const everyone = account('everyone');
const forAgent = account('agent', { shared_with: sharedWith('agent', AGENT) });
const forOther = account('other-agent', { shared_with: sharedWith('agent', 'sa-other') });
const forPerson = account('person', { shared_with: sharedWith('member', VIEWER) });
const mine = account('mine', { owner_type: 'member', owner_id: VIEWER });
const theirs = account('theirs', { owner_type: 'member', owner_id: 'user-other' });
const revoked = account('revoked', { status: 'revoked' });
const all = [everyone, forAgent, forOther, forPerson, mine, theirs, revoked];

describe('accountReach', () => {
  test('sharing decides; another agent, another person and a revoked account do not reach', () => {
    expect(all.map((row) => accountReach(row, AGENT, VIEWER))).toEqual(['everyone', 'agent', null, null, 'private', null, null]);
  });
  test('an agent with no service account yet reaches only what everyone may use', () => {
    expect(accountReach(everyone, null, VIEWER)).toBe('everyone');
    expect(accountReach(forAgent, null, VIEWER)).toBeNull();
  });
});

test('My Kortix acts as the person: it reaches every shared account they may use', () => {
  const notMine = account('not-mine', { shared_with: sharedWith('member', 'user-other'), usable: false });
  expect([...all, notMine].map((row) => accountReach(row, null, VIEWER, true))).toEqual(['everyone', 'agent', 'agent', 'agent', 'private', null, null, null]);
});

describe('agentBrowserAccounts', () => {
  const ids = (given: string[] | null) => agentBrowserAccounts(all, given, AGENT, VIEWER).map((row) => [row.connection.connection_id, row.onlyYou]);
  test('nothing given: what the sharing reaches, the private one marked', () => {
    expect(ids(null)).toEqual([
      ['everyone', false],
      ['agent', false],
      ['mine', true],
    ]);
  });
  test('given accounts narrow the agent to them', () => {
    expect(ids(['agent'])).toEqual([['agent', false]]);
  });
});

describe('ownVault', () => {
  const tag = (id: string) => ({ vault_agent_service_account: id });
  test('the live vault tagged with this agent', () => {
    const own = account('own', { metadata: tag(AGENT) });
    expect(ownVault([account('x', { metadata: tag('sa-other') }), own], AGENT)).toBe(own);
    expect(ownVault([account('gone', { metadata: tag(AGENT), status: 'revoked' })], AGENT)).toBeNull();
    expect(ownVault([own], null)).toBeNull();
  });
});

describe('the page, one render per state', () => {
  const P = 'synthetic-project';
  const render = async (over: { capabilities?: string[]; flags?: boolean; connections?: Connection[] }) => {
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
    const { qk } = await import('@kortix/sdk/react');
    const { projectAgentIdentitiesQueryKey } = await import('../../access/access/agent-principals');
    const { AgentBrowser } = await import('./agent-browser');
    const on = over.flags !== false;
    const client = new QueryClient();
    client.setQueryData(qk.project.summary(P), { project_id: P, experimental: { agent_vault: on, agent_payments: on, platinum_browser: on } });
    client.setQueryData(qk.project.connectors(P), {
      connectors: ['kortix-vault', 'kortix-payments', 'kortix-browser'].map((slug) => ({ slug, provider: 'mcp' })),
    });
    client.setQueryData(['connections', P], { connections: over.connections ?? [] });
    client.setQueryData(projectAgentIdentitiesQueryKey(P), [{ project_id: P, agent_name: 'scout', service_account_id: AGENT }]);
    const bot = { bot_id: 'scout', capabilities: over.capabilities ?? ['vault', 'payments', 'browser'], access: { configure: true } } as never;
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(AgentBrowser, { projectId: P, bot, agentName: 'scout', agentLabel: 'Scout', builtin: false }),
      ),
    );
  };

  test('in order: the access line, browsers, logins, cards, the workspace settings', async () => {
    const markup = await render({});
    const at = ['People who use Scout can use its browsers and saved logins.', 'Agent browsers', 'Saved logins', 'Saved payment cards', 'Browser settings'].map(
      (text) => markup.indexOf(text),
    );
    expect(at.every((index) => index >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(markup.match(/role="switch"/g)?.length).toBe(3);
  });
  test('a capability off: its line says so and offers no Add', async () => {
    const markup = await render({ capabilities: ['vault'] });
    expect(markup.match(/Off\. Scout cannot use these\./g)?.length).toBe(2);
    expect(markup).not.toContain('agent-browser-add');
    expect(markup).not.toContain('Browser settings');
  });
  test("the agent's vault opens its login list", async () => {
    const vault = account('v1', {
      connector_alias: 'kortix-vault',
      metadata: { vault_agent_service_account: AGENT },
      shared_with: sharedWith('agent', AGENT),
    });
    expect(await render({ connections: [vault] })).toContain('Add login');
    expect(await render({ connections: [{ ...vault, usable: false } as Connection] })).toContain('Nothing shared with you here');
  });
});
