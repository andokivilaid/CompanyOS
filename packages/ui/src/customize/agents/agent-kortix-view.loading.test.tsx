import { afterEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, notifyManager } from '@tanstack/react-query';

const win = new Window({ url: 'https://example.test/' });
for (const key of ['window', 'document', 'navigator', 'MutationObserver', 'getComputedStyle']) {
  const value: unknown = Reflect.get(win, key);
  Object.defineProperty(globalThis, key, {
    value: typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(win) : value,
    configurable: true,
  });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
notifyManager.setScheduler(queueMicrotask);

/**
 * The agent page's Access → Agents view always leaves its loading rows: it
 * renders the rules, or an error with Retry when a read it needs fails. Each
 * case below kept the three loading rows on screen forever before PR #14135
 * (KRTX-5550).
 * The SDK reads are the boundary; synthetic data only.
 */

const PROJECT = 'synthetic-project';
const ACCOUNT = 'synthetic-account';

type Read = () => Promise<unknown>;
const ok = (value: unknown): Read => async () => value;
const fails: Read = async () => {
  throw new Error('synthetic read failure');
};

const reads = {
  identities: ok([{ service_account_id: 'sa-worker', name: 'worker', project_id: PROJECT, agent_name: 'worker' }]),
  access: ok({ agent: 'worker', connectors: [{ slug: 'kortix', name: 'Kortix', built_in: true, policy_sets: [], policy_set: null }] }),
  policies: ok({ policies: [], effective: [], default_mode: 'allow' }),
  assignments: ok([]),
  connectors: ok({ connectors: [{ slug: 'kortix', name: 'Kortix', provider: 'kortix', actions: [] }] }),
};
const defaults = { ...reads };

const realSdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...realSdk,
  getProjectDetail: async () => ({
    project: { account_id: ACCOUNT },
    config: { agents: [{ name: 'worker' }, { name: 'sales' }] },
  }),
  listConnectors: () => reads.connectors(),
  getAgentConnectorAccess: () => reads.access(),
  listAgentIdentities: () => reads.identities(),
  listAssignments: () => reads.assignments(),
  listRoles: async () => [],
  getRolePermissions: async () => ({ role_id: 'r', key: 'member', actions: [] }),
  getConnectorPolicies: () => reads.policies(),
}));

const { UiProvider } = await import('../../providers/ui-provider');
const { AgentKortixView } = await import('./agent-kortix-view');

const unmounts: (() => void)[] = [];
afterEach(() => {
  Object.assign(reads, defaults);
  for (const unmount of unmounts.splice(0)) unmount();
});

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function mountAgentsView(): Promise<HTMLElement> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  unmounts.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <UiProvider useViewerId={() => 'synthetic-viewer'}>
          <AgentKortixView
            projectId={PROJECT}
            agentName="worker"
            agentLabel="Worker"
            kortixPermissions="all"
            canManageRole
            canEditRules
            part="agents"
          />
        </UiProvider>
      </QueryClientProvider>,
    );
  });
  await settle();
  return host;
}

const rules = (host: HTMLElement) => host.querySelectorAll('[data-testid="agent-boundary"]').length;
const loadingRows = (host: HTMLElement) => host.querySelectorAll('.animate-pulse').length;
const retryButton = (host: HTMLElement) =>
  [...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Retry');

async function retry(host: HTMLElement) {
  const button = retryButton(host);
  if (!button) throw new Error('no Retry button');
  await act(async () => button.click());
  await settle();
}

describe('Access → Agents leaves its loading rows', () => {
  test('control: every read answers, the rules render', async () => {
    const root = await mountAgentsView();
    expect(rules(root)).toBe(1);
    expect(loadingRows(root)).toBe(0);
  });

  test('an agent with no identity yet renders its rules', async () => {
    reads.identities = ok([]);
    const root = await mountAgentsView();
    expect(loadingRows(root)).toBe(0);
    expect(rules(root)).toBe(1);
  });

  test('a viewer who may not read identities still sees the rules', async () => {
    reads.identities = fails;
    const root = await mountAgentsView();
    expect(loadingRows(root)).toBe(0);
    expect(rules(root)).toBe(1);
  });

  test('a role the roles list does not name renders the rules', async () => {
    reads.assignments = ok([
      {
        assignment_id: 'a1',
        principal_type: 'service_account',
        principal_id: 'sa-worker',
        scope_type: 'account',
        scope_id: ACCOUNT,
        role_id: 'r-unlisted',
        role_key: 'unlisted',
        role_is_system: true,
        expires_at: null,
      },
    ]);
    const root = await mountAgentsView();
    expect(loadingRows(root)).toBe(0);
    expect(rules(root)).toBe(1);
  });

  test('a workspace with no Kortix connector yet shows Retry, and Retry after the connector exists renders the rules', async () => {
    reads.connectors = ok({ connectors: [] });
    reads.access = ok({ agent: 'worker', connectors: [] });
    const root = await mountAgentsView();
    expect(loadingRows(root)).toBe(0);
    expect(retryButton(root)).toBeDefined();

    reads.connectors = defaults.connectors;
    reads.access = defaults.access;
    await retry(root);
    expect(rules(root)).toBe(1);
  });

  test('a viewer the rules read refuses (403) is told who sets them', async () => {
    reads.access = async () => {
      throw Object.assign(new Error('forbidden'), { status: 403 });
    };
    const root = await mountAgentsView();
    expect(loadingRows(root)).toBe(0);
    expect(root.querySelectorAll('[data-testid="agent-rules-hidden"]').length).toBe(1);
  });

  test("a failed read of the agent's connector access shows Retry, and Retry after recovery renders the rules", async () => {
    reads.access = fails;
    const root = await mountAgentsView();
    expect(loadingRows(root)).toBe(0);
    expect(rules(root)).toBe(0);
    expect(retryButton(root)).toBeDefined();

    reads.access = defaults.access;
    await retry(root);
    expect(rules(root)).toBe(1);
  });

  test('a failed read of the Kortix rules shows Retry, and Retry after recovery renders the rules', async () => {
    reads.policies = fails;
    const root = await mountAgentsView();
    expect(loadingRows(root)).toBe(0);
    expect(retryButton(root)).toBeDefined();

    reads.policies = defaults.policies;
    await retry(root);
    expect(rules(root)).toBe(1);
  });
});
