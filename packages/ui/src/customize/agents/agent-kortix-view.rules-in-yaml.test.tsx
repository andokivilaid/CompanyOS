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
 * The agent's Kortix rules are read-only where only its YAML block writes
 * them (Drive-style access, AD41): with `path_access` off, its own set
 * written inline (`@<agent>`). With `path_access` on, the rule routes write
 * the agent's file (A7.4): its own set is `@<agent>`, made on the first save,
 * and a change the API holds (202) is a suggestion, never a saved one.
 * Another agent's `@<agent>` set is never this agent's set. The SDK calls are
 * the boundary; synthetic data only.
 */

const PROJECT = 'synthetic-project';
const ACCOUNT = 'synthetic-account';

const state = {
  cell: { slug: 'kortix', name: 'Kortix', built_in: true, policy_sets: ['@worker', '@sales', 'triage'], policy_set: '@worker' as string | null },
  pathAccess: false,
  /** The API holds every rule write (202). */
  held: false,
};
const defaults = { ...state, cell: { ...state.cell } };
/** The rule writes sent, as `call target`. */
const writes: string[] = [];
const toasts: Array<[string, string, string | undefined]> = [];
/** The actions of the success toasts shown (the held toast's Open). */
const toastActions: Array<{ label: string; onClick: () => void }> = [];
/** The in-app paths the router was sent to. */
const pushed: string[] = [];

/** The 202 body of a rule change the API holds for a person. */
const HELD = {
  status: 'held' as const,
  held: true as const,
  change_request: { cr_id: 'cr-3', number: 3, url: 'https://kortix.example.test/review?id=cr:cr-3' },
  reason: { code: 'config_level_insufficient', text: 'Saving this change needs manage on /Config/agents/worker.yaml.' },
  message: 'Nothing was saved yet: a person must merge change request #3 to apply this change.',
};

const realSdk = await import('@kortix/sdk');
const held = () => {
  if (state.held) throw new realSdk.ApiError(HELD.message, { status: 202, code: 'connector_rules_held', details: HELD, data: HELD });
};
const realToast = await import('../../primitives/toast');
mock.module('../../primitives/toast', () => ({
  ...realToast,
  infoToast: (message: string, options?: { description?: string }) => void toasts.push(['info', message, options?.description]),
  successToast: (message: string, options?: { description?: string; actions?: Array<{ label: string; onClick: () => void }> }) => {
    toasts.push(['success', message, options?.description]);
    toastActions.push(...(options?.actions ?? []));
  },
  errorToast: (message: string) => void toasts.push(['error', message, undefined]),
}));
mock.module('@kortix/sdk', () => ({
  ...realSdk,
  upsertConnectorPolicySet: async (_p: string, slug: string, name: string) => {
    writes.push(`upsert ${slug} ${name}`);
    held();
    return { ok: true, created: true };
  },
  setConnectorPolicies: async (_p: string, slug: string, _rules: unknown, options?: { policySet?: string }) => {
    writes.push(`rules ${slug} ${options?.policySet ?? 'base'}`);
    held();
    return { ok: true };
  },
  setAgentConnectorAccess: async (_p: string, agent: string, slug: string, accounts: Array<{ policy_set: string | null }>) => {
    writes.push(`access ${agent} ${slug} ${accounts.map((a) => a.policy_set).join(',')}`);
    held();
    return { ok: true, agent, slug };
  },
  getProject: async () => ({ project_id: PROJECT, account_id: ACCOUNT, experimental: { path_access: state.pathAccess } }),
  getProjectDetail: async () => ({ project: { account_id: ACCOUNT }, config: { agents: [{ name: 'worker' }, { name: 'sales' }] } }),
  listConnectors: async () => ({ connectors: [{ slug: 'kortix', name: 'Kortix', provider: 'kortix', actions: [] }] }),
  getAgentConnectorAccess: async () => ({ agent: 'worker', connectors: [state.cell] }),
  listAgentIdentities: async () => [{ service_account_id: 'sa-worker', name: 'worker', project_id: PROJECT, agent_name: 'worker' }],
  listAssignments: async () => [],
  listRoles: async () => [],
  getRolePermissions: async () => ({ role_id: 'r', key: 'member', actions: [] }),
  getConnectorPolicies: async () => ({ policies: [{ match: '@agents', action: 'block' }], effective: [], default_mode: 'allow' }),
}));

// The Save bar animates with motion: no animation runs in happy-dom (a cancelled one rejects on unmount).
const { MotionGlobalConfig } = await import('motion/react');
MotionGlobalConfig.skipAnimations = true;
const { UiProvider, defaultUiNavigation } = await import('../../providers/ui-provider');
/** The default navigation, with a router that records where it was sent. */
const router = { push: (href: string) => void pushed.push(href), replace: () => {}, prefetch: () => {}, back: () => {} };
const navigation = { ...defaultUiNavigation, useRouter: () => router };
const { AgentKortixView } = await import('./agent-kortix-view');

const unmounts: (() => void)[] = [];
afterEach(() => {
  Object.assign(state, { ...defaults, cell: { ...defaults.cell } });
  writes.length = 0;
  toasts.length = 0;
  toastActions.length = 0;
  pushed.length = 0;
  for (const unmount of unmounts.splice(0)) unmount();
});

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
        <UiProvider useViewerId={() => 'synthetic-viewer'} navigation={navigation}>
          <AgentKortixView projectId={PROJECT} agentName="worker" agentLabel="Worker" kortixPermissions="all" canManageRole canEditRules part="agents" />
        </UiProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return host;
}

const pointer = (host: HTMLElement) => host.querySelector('[data-testid="agent-rules-in-yaml"]')?.textContent ?? null;
const sharedNotice = (host: HTMLElement) => host.querySelector('[data-testid="agent-rules-scope"]');
/** The segments of the "may it act on sales" row: disabled when the rules are read-only. */
const segments = (host: HTMLElement) => [...host.querySelectorAll('[data-testid="agent-boundary-sales"] button')] as HTMLButtonElement[];

describe('Kortix rules only the YAML block writes are read-only', () => {
  test("the agent's own set inline in its block: read-only, a pointer to the file, no shared-set notice", async () => {
    const root = await mountAgentsView();
    expect(pointer(root)).toBe("Worker's rules here are set in kortix.yaml. Edit that file to change them.");
    expect(sharedNotice(root)).toBeNull();
    expect(segments(root).length).toBeGreaterThan(0);
    expect(segments(root).every((button) => button.disabled)).toBe(true);
  });

  test('control: path access on, its own set inline: editable, no pointer (the rule routes write the file)', async () => {
    state.pathAccess = true;
    const root = await mountAgentsView();
    expect(pointer(root)).toBeNull();
    expect(segments(root).some((button) => !button.disabled)).toBe(true);
  });

  test('control: path access off, the agent on the base rules: editable, no pointer', async () => {
    state.cell = { ...state.cell, policy_set: null };
    const root = await mountAgentsView();
    expect(pointer(root)).toBeNull();
    expect(segments(root).length).toBeGreaterThan(0);
    expect(segments(root).some((button) => !button.disabled)).toBe(true);
  });
});

/** Click the first enabled segment that is not pressed, then the page's Save. */
async function changeAndSave(host: HTMLElement): Promise<void> {
  const segment = segments(host).find((button) => !button.disabled && button.getAttribute('aria-pressed') !== 'true' && button.getAttribute('aria-checked') !== 'true');
  expect(segment).toBeDefined();
  await act(async () => segment!.click());
  const save = [...document.querySelectorAll('button')].find((button) => button.textContent?.trim().startsWith('Save'));
  expect(save).toBeDefined();
  await act(async () => save!.click());
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe('path access on: the rule routes write the agent file', () => {
  test("the agent on the base rules: editable; the first save makes its own set @worker and gives it; Saved", async () => {
    state.cell = { ...state.cell, policy_sets: ['@sales', 'triage'], policy_set: null };
    state.pathAccess = true;
    const root = await mountAgentsView();
    expect(pointer(root)).toBeNull();
    await changeAndSave(root);
    expect(writes).toEqual(['upsert kortix @worker', 'rules kortix @worker', 'access worker kortix @worker']);
    expect(toasts.map(([kind]) => kind)).toEqual(['success']);
  });

  // The held toast of every surface (internal/lib/held-write-toast.ts, A7.7): "Sent as a suggestion", the change
  // request's number and Open to its review page; never the held answer's long message, never "Saved", never an error.
  test('a save the API holds is a suggestion: "Sent as a suggestion", its change request and Open, no error, nothing more written', async () => {
    state.pathAccess = true;
    state.held = true;
    const root = await mountAgentsView();
    await changeAndSave(root);
    expect(writes).toEqual(['rules kortix @worker']);
    expect(toasts).toEqual([['success', 'Sent as a suggestion', 'Change request #3 waits for review.']]);
    expect(JSON.stringify(toasts)).not.toContain(HELD.message);
    expect(toastActions.map((action) => action.label)).toEqual(['Open']);
    act(() => toastActions[0]!.onClick());
    expect(pushed).toEqual(['/review?id=cr:cr-3']);
  });
});
