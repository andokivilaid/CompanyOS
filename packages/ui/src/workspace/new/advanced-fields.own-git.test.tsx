import { beforeEach, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { emptyDestination } from '../git/git-destination';
import { INITIAL_FORM_STATE, type NewWorkspaceFormState } from './new-workspace-form';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

/**
 * KRTX-5409: Advanced on `/workspaces/new` (`forceChoice`) shows the git
 * account choice where managed git exists, keeps `Kortix managed` the default
 * even when the account has GitHub connections, and adds GitLab and Bitbucket.
 */

let installationReads = 0;
let managedConfigured = true;
let gitHubInstallations = [{ installation_id: '84', owner_login: 'synthetic-org', owner_type: 'Organization' }];

const real = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...real,
  getManagedGitBackend: async () => ({ configured: managedConfigured, operator: false }),
  listGitHubInstallations: async () => {
    installationReads += 1;
    return { installations: gitHubInstallations, install_url: null };
  },
  listGitHostingProviders: async () => ({ providers: [
    { provider: 'github', configured: false, missing_secrets: [], connected: false, connection_id: null },
    { provider: 'gitlab', configured: true, missing_secrets: [], connected: true, connection_id: 'connection-1' },
    { provider: 'bitbucket', configured: false, missing_secrets: [], connected: false, connection_id: null },
  ] }),
}));

const { AdvancedFields } = await import('./advanced-fields');

async function renderFields(
  state: NewWorkspaceFormState,
  gitSourceWorkspaceId: string | null = null,
  accountId: string | null = 'synthetic-account',
) {
  const changes: NewWorkspaceFormState[] = [];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(
      createElement(
        QueryClientProvider,
        { client },
        createElement(AdvancedFields, {
          state,
          accountId,
          noGitHubSourceAccount: accountId === null,
          forceChoice: true,
          gitSourceWorkspaceId,
          onChange: (next: NewWorkspaceFormState) => changes.push(next),
        }),
      ),
    );
  });
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return { changes, text: JSON.stringify(renderer?.toJSON()) };
}

beforeEach(() => {
  installationReads = 0;
  managedConfigured = true;
  gitHubInstallations = [{ installation_id: '84', owner_login: 'synthetic-org', owner_type: 'Organization' }];
});

test('open Advanced with managed git: the choice shows and Kortix managed stays the default over a GitHub connection', async () => {
  const { changes, text } = await renderFields({ ...INITIAL_FORM_STATE, name: 'Harbor Lantern' });
  expect(installationReads).toBe(1);
  expect(text).toContain('Git account');
  expect(changes).toEqual([]);
});

test('an unconfigured provider is not rendered even from stale form state', async () => {
  const { text } = await renderFields({ ...INITIAL_FORM_STATE, name: 'Harbor Lantern', git: emptyDestination('gitlab') });
  expect(text).not.toContain('git-provider-after-create');
  expect(text).not.toContain('Connect GitLab');
});

test('a configured GitLab stays selectable where managed git and GitHub are both unavailable', async () => {
  managedConfigured = false;
  gitHubInstallations = [];
  const { text } = await renderFields({ ...INITIAL_FORM_STATE, name: 'Harbor Lantern', git: emptyDestination('gitlab') }, 'source-workspace');
  expect(text).not.toContain('Kortix-managed repositories are not available on this instance');
  expect(text).toContain('workspace-source');
});

// KRTX-5440: Advanced closes and opens again, and its content remounts. The
// git account the person picked is in the form state and must not be reset to
// the first connection when the fields mount again.
test('opening Advanced again keeps the GitHub account the person picked', async () => {
  gitHubInstallations = [
    { installation_id: '84', owner_login: 'synthetic-org', owner_type: 'Organization' },
    { installation_id: '85', owner_login: 'synthetic-second-org', owner_type: 'Organization' },
  ];
  const { changes } = await renderFields({
    ...INITIAL_FORM_STATE,
    name: 'Harbor Lantern',
    source: 'github-create',
    installationId: '85',
    accountId: 'synthetic-account',
  });
  expect(changes).toEqual([]);
});

// KRTX-5472: a first workspace (no account to connect GitHub to yet) used to
// open a dropdown whose only row was `Kortix managed`. With nothing to pick and
// no add-account action, the choice is a statement that names where GitHub
// connects once the workspace exists.
test('with Kortix managed as the only git account and no account yet, no one-option dropdown and the next step is named', async () => {
  const { changes, text } = await renderFields({ ...INITIAL_FORM_STATE, name: 'Harbor Lantern' }, null, null);
  expect(text).toContain('Kortix managed');
  expect(text).not.toContain('"id":"workspace-source"');
  expect(text).toContain('Migrate repository');
  expect(installationReads).toBe(0);
  expect(changes).toEqual([]);
});
