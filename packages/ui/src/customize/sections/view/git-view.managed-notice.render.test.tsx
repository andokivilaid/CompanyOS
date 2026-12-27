/**
 * KRTX-5409: a workspace on Kortix-managed Git says so on its Repository
 * row and offers Migrate repository. The persisted flag
 * (`git_connection.managed`) decides, so a migrated workspace does not say it.
 * KRTX-5444: the migrate row names only the hosts the migrate
 * dialog offers, in every locale.
 */

import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { GitHostingProvider, GitHostingProviderStatus, KortixProject, ProjectDetail, ProjectGitConnection } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { UiProvider, type UiI18nHost } from '../../../providers/ui-provider';
import { gitHostingProvidersKey } from '../../../workspace/git/git-destination-fields';

let canWrite = true;
let accountAdmin = true;
const Passthrough = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
mock.module('../../../primitives/hint', () => ({ default: Passthrough, Hint: Passthrough }));
mock.module('../../../internal/lib/use-deployment-cli-install-command', () => ({
  useDeploymentCliInstallCommand: () => 'install kortix',
}));
mock.module('../../../internal/lib/use-project-can', () => ({
  useProjectCans: () => ({
    [PROJECT_ACTIONS.PROJECT_WRITE]: { allowed: canWrite },
    [PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE]: { allowed: canWrite },
  }),
}));

const accountMembers = await import('../../../internal/account-hub/use-account-members');
mock.module('../../../internal/account-hub/use-account-members', () => ({
  ...accountMembers,
  useViewerIsAccountAdmin: () => accountAdmin,
}));

const { GitView } = await import('./git-view');

const project: KortixProject = {
  project_id: 'proj-1',
  account_id: 'acc-1',
  name: 'Triage',
  repo_url: 'https://github.com/managed-kortix/triage.git',
  default_branch: 'main',
  manifest_path: 'kortix.yaml',
  status: 'active',
  metadata: {},
  last_opened_at: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

const connection: ProjectGitConnection = {
  connection_id: 'conn-1',
  account_id: 'acc-1',
  project_id: 'proj-1',
  provider: 'github',
  repo_url: project.repo_url,
  repo_owner: 'managed-kortix',
  repo_name: 'triage',
  external_repo_id: null,
  default_branch: 'main',
  auth_method: 'app',
  installation_id: null,
  visibility: 'private',
  status: 'connected',
  last_validated_at: null,
  last_error_code: null,
  last_error_message: null,
  metadata: {},
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

function render(
  over: Pick<ProjectGitConnection, 'managed'>,
  configured?: readonly GitHostingProvider[],
  i18n?: UiI18nHost,
) {
  const detail: ProjectDetail = {
    project,
    git_connection: { ...connection, ...over },
    config: {
      is_kortix_repo: false,
      signals: {},
      manifest_raw: null,
      agent_discovery: 'declarative' as const,
      agents: [],
      skills: [],
      commands: [],
      env: { required: [], optional: [] },
    },
    file_count: 0,
    files: [],
  };
  const client = new QueryClient();
  client.setQueryData(qk.project.detail(project.project_id), detail);
  if (configured) {
    const providers: GitHostingProviderStatus[] = (['github', 'gitlab', 'bitbucket'] as const).map((provider) => ({
      provider,
      configured: configured.includes(provider),
      connected: false,
      connection_id: null,
    }));
    client.setQueryData(gitHostingProvidersKey(project.project_id), { providers });
  }
  const view = (
    <QueryClientProvider client={client}>
      <GitView projectId={project.project_id} />
    </QueryClientProvider>
  );
  return renderToStaticMarkup(i18n ? <UiProvider i18n={i18n}>{view}</UiProvider> : view);
}

const LOCALES = ['en', 'de', 'it', 'zh', 'ja', 'pt', 'fr', 'es', 'sr'];
const catalog = (locale: string): UiI18nHost['messages'] =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../../../../../../apps/web/translations/${locale}.json`, import.meta.url)), 'utf8'));

describe('GitView — Kortix-managed Git', () => {
  test('managed: the repository row says so and offers Migrate repository', () => {
    canWrite = true;
    const html = render({ managed: true });
    expect(html).toContain('Hosted on GitHub. Managed by Kortix.');
    expect(html).toContain('>Migrate repository</button>');
  });

  test('migrated (managed: false): the row does not say it', () => {
    canWrite = true;
    expect(render({ managed: false })).not.toContain('Managed by Kortix.');
  });

  test('a project writer who is not an account owner or admin sees the state without the action', () => {
    canWrite = true;
    accountAdmin = false;
    const html = render({ managed: true });
    expect(html).toContain('Managed by Kortix.');
    expect(html).not.toContain('>Migrate repository</button>');
    accountAdmin = true;
  });

  test('a reader sees the state without the action', () => {
    canWrite = false;
    const html = render({ managed: true });
    expect(html).toContain('Managed by Kortix.');
    expect(html).not.toContain('>Migrate repository</button>');
  });

  test('only GitHub configured: the migrate row names GitHub alone', () => {
    canWrite = true;
    const html = render({ managed: true }, ['github']);
    expect(html).toContain('Copies every branch and commit to an empty GitHub repository, then runs from it.');
    expect(html).not.toContain('GitLab');
    expect(html).not.toContain('Bitbucket');
  });

  test('every configured host is listed, as the dialog lists it', () => {
    canWrite = true;
    expect(render({ managed: true }, ['github', 'gitlab'])).toContain('an empty GitHub or GitLab repository');
    const html = render({ managed: true }, ['github', 'gitlab', 'bitbucket']);
    expect(html).toContain('an empty GitHub, GitLab, or Bitbucket repository');
  });

  test('provider list not loaded: neutral copy that names no host', () => {
    canWrite = true;
    const html = render({ managed: true });
    expect(html).toContain('Copies every branch and commit to an empty Git repository, then runs from it.');
    expect(html).not.toContain('GitLab');
    expect(html).not.toContain('Bitbucket');
  });

  for (const locale of LOCALES) {
    test(`${locale}: only GitHub configured names no other host; all configured names all three`, () => {
      canWrite = true;
      const i18n = { locale, messages: catalog(locale) };
      const githubOnly = render({ managed: true }, ['github'], i18n);
      expect(githubOnly).toContain((i18n.messages as { gitHosting: { managedByKortix: string } }).gitHosting.managedByKortix);
      expect(githubOnly).toContain('GitHub');
      expect(githubOnly).not.toContain('GitLab');
      expect(githubOnly).not.toContain('Bitbucket');
      const all = render({ managed: true }, ['github', 'gitlab', 'bitbucket'], i18n);
      expect(all.match(/Bitbucket/g)?.length).toBe(1);
    });
  }
});
