/**
 * Config Volume Plan P7.3: the Git section of a workspace served from its
 * config volume shows the git export (`GET /workspaces/:id/config/export`):
 * one status word with the sentence that explains it, Export now where a run
 * can do something, and the switch that pauses the export. Each action shows
 * only to a viewer who holds its grant. A workspace without the export (the
 * read refused or not answered) shows nothing.
 */

import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ConfigExportState, KortixProject, ProjectDetail } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { UiProvider, type UiI18nHost } from '../../../providers/ui-provider';

let canPush = true;
let canSettings = true;
const Passthrough = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
mock.module('../../../primitives/hint', () => ({ default: Passthrough, Hint: Passthrough }));
mock.module('../../../internal/lib/use-deployment-cli-install-command', () => ({
  useDeploymentCliInstallCommand: () => 'install kortix',
}));
mock.module('../../../internal/lib/use-project-can', () => ({
  useProjectCans: () => ({
    [PROJECT_ACTIONS.PROJECT_WRITE]: { allowed: true },
    [PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE]: { allowed: true },
    [PROJECT_ACTIONS.PROJECT_GITOPS_PUSH]: { allowed: canPush },
    [PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE]: { allowed: canSettings },
  }),
}));

const { GitView } = await import('./git-view');

const project: KortixProject = {
  project_id: 'proj-export',
  account_id: 'acc-export',
  name: 'Synthetic',
  repo_url: 'https://github.com/example-org/synthetic.git',
  default_branch: 'main',
  manifest_path: 'kortix.yaml',
  status: 'active',
  metadata: {},
  last_opened_at: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

const detail: ProjectDetail = {
  project,
  git_connection: null,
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

const upToDate: ConfigExportState = {
  status: 'ok',
  code: null,
  paused: false,
  paused_at: null,
  head_version_id: 'vc_00000000000000000000000002',
  last_version_id: 'vc_00000000000000000000000002',
  last_commit_sha: '3f9a2c1d0b8e7a6f5c4d3e2f1a0b9c8d7e6f5a4b',
  up_to_date: true,
  next_attempt_at: null,
  updated_at: '2026-12-06T22:00:00.000Z',
  branch: 'kortix',
};

function render(state: ConfigExportState | null, i18n?: UiI18nHost) {
  const client = new QueryClient();
  client.setQueryData(qk.project.detail(project.project_id), detail);
  if (state) client.setQueryData(qk.project.configExport(project.project_id), state);
  // The export shows while GitHub sync is off.
  client.setQueryData(qk.project.gitSync(project.project_id), { enabled: false, status: 'off', conflicts: [], left_out: { total: 0, files: [] }, can_manage: true });
  const view = (
    <QueryClientProvider client={client}>
      <GitView projectId={project.project_id} />
    </QueryClientProvider>
  );
  return renderToStaticMarkup(i18n ? <UiProvider i18n={i18n}>{view}</UiProvider> : view);
}

const catalog = (locale: string): UiI18nHost['messages'] =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../../../../../../apps/web/translations/${locale}.json`, import.meta.url)), 'utf8'));

const EXPORT_NOW = '>Export now</button>';
const SWITCH = 'aria-label="Export new versions"';

describe('GitView — the git export of a config volume', () => {
  test('no export answer (the workspace keeps its config in git, or the read is refused): no section', () => {
    expect(render(null)).not.toContain('data-testid="config-export"');
  });

  test('up to date: the newest commit and branch, no Export now, the switch on', () => {
    canPush = true;
    canSettings = true;
    const html = render(upToDate);
    expect(html).toContain('data-testid="config-export"');
    expect(html).toContain('Git export');
    expect(html).toContain('Up to date');
    expect(html).toContain('The newest version is commit <code class="font-mono">3f9a2c1</code> on <code class="font-mono">kortix</code>.');
    expect(html).not.toContain(EXPORT_NOW);
    expect(html).toContain(SWITCH);
    expect(html).toMatch(/aria-checked="true"[^>]*aria-label="Export new versions"|aria-label="Export new versions"[^>]*aria-checked="true"/);
  });

  test('a path git cannot keep: the up-to-date sentence says it was left out', () => {
    expect(render({ ...upToDate, code: 'path_skipped' })).toContain('Paths that git cannot keep were left out.');
  });

  test('a failed run: the cause a person can act on, and Export now for a viewer who may push', () => {
    canPush = true;
    const html = render({ ...upToDate, status: 'failed', code: 'git_auth_failed', up_to_date: false });
    expect(html).toContain('Failed');
    expect(html).toContain('The repository refused the Kortix credentials.');
    expect(html).toContain(EXPORT_NOW);
  });

  test('retrying: the cause and the time of the next try', () => {
    const html = render({
      ...upToDate,
      status: 'retrying',
      code: 'remote_unavailable',
      up_to_date: false,
      next_attempt_at: '2026-12-06T22:05:00.000Z',
    });
    expect(html).toContain('Retrying');
    expect(html).toMatch(/The export stopped with an error\. The next try is at [^<]+\./);
  });

  test('paused: nothing is exported, no Export now, the switch off', () => {
    const html = render({ ...upToDate, paused: true, paused_at: '2026-12-06T21:00:00.000Z', up_to_date: false });
    expect(html).toContain('Paused');
    expect(html).toContain('New versions are saved but not exported.');
    expect(html).not.toContain(EXPORT_NOW);
    expect(html).toMatch(/aria-checked="false"[^>]*aria-label="Export new versions"|aria-label="Export new versions"[^>]*aria-checked="false"/);
  });

  test('no repository and no versions: the state, and no Export now', () => {
    const noRemote = render({ ...upToDate, status: 'skipped', code: 'no_remote', up_to_date: false, last_commit_sha: null, branch: null });
    expect(noRemote).toContain('No repository');
    expect(noRemote).toContain('Connect a repository to export versions.');
    expect(noRemote).not.toContain(EXPORT_NOW);
    const empty = render({ ...upToDate, status: null, head_version_id: null, last_version_id: null, last_commit_sha: null, up_to_date: false });
    expect(empty).toContain('No versions');
    expect(empty).not.toContain(EXPORT_NOW);
  });

  test('a viewer without the push and settings grants sees the status and no action', () => {
    canPush = false;
    canSettings = false;
    const html = render({ ...upToDate, up_to_date: false });
    expect(html).toContain('Queued');
    expect(html).toContain('The newest version is exported at the next run.');
    expect(html).not.toContain(EXPORT_NOW);
    expect(html).not.toContain(SWITCH);
    canPush = true;
    canSettings = true;
  });

  test('every locale has the section: German words from the German catalog', () => {
    const html = render(upToDate, { locale: 'de', messages: catalog('de') });
    expect(html).toContain('Git-Export');
    expect(html).toContain('Aktuell');
    expect(html).toContain('Die neueste Version ist Commit <code class="font-mono">3f9a2c1</code> auf <code class="font-mono">kortix</code>.');
  });
});
