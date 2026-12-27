import { beforeEach, expect, mock, test } from 'bun:test';
import type { LinkableGitHubInstallation } from '@kortix/sdk';
import { createElement, useState } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

/**
 * KRTX-5472: the GitHub App repository fields of Migrate repository and
 * Change repository. A blank URL is not a missing installation, a missing
 * installation offers the App's install link, verifying again after the
 * install picks up the new access, and a cancelled popup leaves the fields
 * as they were with the verify button usable.
 */

const INSTALL_URL = 'https://github.com/apps/synthetic-kortix/installations/new?state=synthetic';
const ORG: LinkableGitHubInstallation = {
  installation_id: '84',
  owner_login: 'synthetic-org',
  owner_type: 'Organization',
  repository_selection: 'selected',
  permissions: {},
  installation_url: null,
  linked: false,
  linked_to_other_accounts: 0,
};

let installations: LinkableGitHubInstallation[] = [];
let proofResult: () => Promise<string> = async () => 'synthetic-proof';
const toasts: string[] = [];

const real = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...real,
  listLinkableGitHubInstallations: async () => ({
    account_id: 'synthetic-account',
    github_login: 'synthetic-user',
    configured: true,
    install_url: INSTALL_URL,
    installations,
  }),
}));
mock.module('../../internal/lib/github-user-proof', () => ({
  requestGitHubUserProof: () => proofResult(),
}));
const realToast = await import('../../primitives/toast');
mock.module('../../primitives/toast', () => ({
  ...realToast,
  errorToast: (message: string) => {
    toasts.push(message);
  },
}));

const { EMPTY_GITHUB_APP_REPOSITORY, GitHubAppRepositoryFields, githubAppRepositoryReady } = await import(
  './github-app-repository-fields'
);
type Value = typeof EMPTY_GITHUB_APP_REPOSITORY;

let latest: Value = EMPTY_GITHUB_APP_REPOSITORY;

function record(next: Value) {
  latest = next;
}

function Harness({ initial }: { initial: Value }) {
  const [value, setValue] = useState(initial);
  const onChange = (next: Value) => {
    record(next);
    setValue(next);
  };
  return createElement(GitHubAppRepositoryFields, { accountId: 'synthetic-account', value, onChange });
}

async function mount(initial: Value): Promise<ReactTestRenderer> {
  record(initial);
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, { initial }));
  });
  if (!renderer) throw new Error('not rendered');
  return renderer;
}

function text(renderer: ReactTestRenderer): string {
  return JSON.stringify(renderer.toJSON());
}

function nodeText(node: ReactTestInstance | string): string {
  return typeof node === 'string' ? node : node.children.map(nodeText).join('');
}

function verifyButton(renderer: ReactTestRenderer): ReactTestInstance {
  const button = renderer.root.findAll((node) => node.type === 'button' && nodeText(node).includes('Verify GitHub'))[0];
  if (!button) throw new Error('no verify button');
  return button;
}

async function verify(renderer: ReactTestRenderer) {
  await act(async () => {
    verifyButton(renderer).props.onClick();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  installations = [];
  proofResult = async () => 'synthetic-proof';
  toasts.length = 0;
  latest = EMPTY_GITHUB_APP_REPOSITORY;
});

test('a blank repository URL asks for the URL instead of reporting a missing installation', async () => {
  installations = [ORG];
  const renderer = await mount(EMPTY_GITHUB_APP_REPOSITORY);
  await verify(renderer);
  expect(text(renderer)).not.toContain('No Kortix App installation');
  expect(text(renderer)).toContain('Enter the repository URL');
  expect(githubAppRepositoryReady(latest)).toBe(false);
});

test('a missing installation links to the App install page, and verifying again picks up the new access', async () => {
  const renderer = await mount({ ...EMPTY_GITHUB_APP_REPOSITORY, repoUrl: 'https://github.com/synthetic-org/api' });
  await verify(renderer);
  expect(text(renderer)).toContain('No Kortix App installation');
  const link = renderer.root.findAll((node) => node.type === 'a' && node.props.href === INSTALL_URL);
  expect(link).toHaveLength(1);
  expect(link[0]?.props.target).toBe('_blank');
  expect(githubAppRepositoryReady(latest)).toBe(false);

  // The person installs the App on synthetic-org in the new tab, then verifies again.
  installations = [ORG];
  await verify(renderer);
  expect(text(renderer)).not.toContain('No Kortix App installation');
  expect(latest.installationId).toBe('84');
  expect(githubAppRepositoryReady(latest)).toBe(true);
});

test('a cancelled GitHub popup shows the error and leaves the fields unverified and retryable', async () => {
  proofResult = async () => {
    throw new Error('GitHub verification was cancelled.');
  };
  const initial = { ...EMPTY_GITHUB_APP_REPOSITORY, repoUrl: 'https://github.com/synthetic-org/api' };
  const renderer = await mount(initial);
  await verify(renderer);
  expect(toasts).toEqual(['GitHub verification was cancelled.']);
  expect(latest).toEqual(initial);
  expect(verifyButton(renderer).props.disabled).toBe(false);
  expect(text(renderer)).toContain('Verify GitHub access');
});
