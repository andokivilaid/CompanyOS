import { beforeEach, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { act, create } from 'react-test-renderer';

import { INITIAL_FORM_STATE, type NewWorkspaceFormState } from './new-workspace-form';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

/**
 * KRTX-5336: a new workspace is created in the Kortix-managed GitHub
 * organization. Installing the Kortix GitHub App on a customer's own
 * organization needs an owner, which most new users are not.
 *
 * The form state can still arrive naming a GitHub organization: the
 * `/github/setup` round trip restores `?source=github-create`, and the
 * account's first connection used to be the default. Where managed git exists,
 * the form must replace that state with the managed source before the submit
 * reads it, and never read the account's GitHub connections.
 */

let managedConfigured = true;
let installationReads = 0;

const real = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...real,
  getManagedGitBackend: async () => ({ configured: managedConfigured, operator: false }),
  listGitHubInstallations: async () => {
    installationReads += 1;
    return {
      installations: [{ installation_id: '84', owner_login: 'synthetic-org', owner_type: 'Organization' }],
      install_url: null,
    };
  },
}));

const { AdvancedFields } = await import('./advanced-fields');

const GITHUB_ORG_STATE: NewWorkspaceFormState = {
  ...INITIAL_FORM_STATE,
  name: 'Harbor Lantern',
  source: 'github-create',
  installationId: '84',
};

async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** Every state the form hands back to the page, in order. */
async function renderFields(state: NewWorkspaceFormState): Promise<NewWorkspaceFormState[]> {
  const changes: NewWorkspaceFormState[] = [];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    create(
      createElement(
        QueryClientProvider,
        { client },
        createElement(AdvancedFields, {
          state,
          accountId: 'synthetic-account',
          onChange: (next: NewWorkspaceFormState) => changes.push(next),
        }),
      ),
    );
  });
  await settle();
  return changes;
}

beforeEach(() => {
  managedConfigured = true;
  installationReads = 0;
});

test('with managed git, a state naming a GitHub organization becomes the managed source', async () => {
  const changes = await renderFields(GITHUB_ORG_STATE);
  const last = changes.at(-1);
  expect(last?.source).toBe('managed');
  expect(last?.installationId).toBeNull();
  expect(last?.name).toBe('Harbor Lantern');
  expect(installationReads).toBe(0);
});

test('without managed git (self-host), the GitHub organization stays the source', async () => {
  managedConfigured = false;
  const changes = await renderFields(GITHUB_ORG_STATE);
  expect(changes.some((next) => next.source === 'managed')).toBe(false);
  expect(installationReads).toBe(1);
});
