/**
 * The Git section of a workspace served from its config volume shows GitHub
 * sync (`GET /workspaces/:id/git/sync`): the switch with its warning, one
 * status word with the sentence that explains it, and what waits for a
 * person. The git export shows only while the sync is off. A workspace that
 * keeps its config in git (the read refused or not answered) shows neither.
 */

import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ConfigExportState, GitSyncState, KortixProject, ProjectDetail } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { UiProvider, type UiI18nHost } from '../../../providers/ui-provider';

let canPush = true;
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
    [PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE]: { allowed: true },
  }),
}));

const { GitView } = await import('./git-view');
const { gitSyncLeftOutReason, gitSyncProblem, gitSyncStatus } = await import('./git-view-helpers');

const project: KortixProject = {
  project_id: 'proj-sync',
  account_id: 'acc-sync',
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
  config: { is_kortix_repo: false, signals: {}, manifest_raw: null, agent_discovery: 'declarative' as const, agents: [], skills: [], commands: [], env: { required: [], optional: [] } },
  file_count: 0,
  files: [],
};

const exported: ConfigExportState = {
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

const off: GitSyncState = {
  enabled: false,
  status: 'off',
  repository: 'https://github.com/example-org/synthetic',
  branch: 'main',
  commit_sha: null,
  config_version_id: null,
  enabled_at: null,
  last_checked_at: null,
  last_synced_at: null,
  problem: null,
  deletes: null,
  conflicts: [],
  left_out: { total: 0, files: [] },
  can_manage: true,
};
const inSync: GitSyncState = { ...off, enabled: true, status: 'in_sync', commit_sha: '3f9a2c1d0b8e7a6f5c4d3e2f1a0b9c8d7e6f5a4b' };

function render(sync: GitSyncState | null, i18n?: UiI18nHost) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(qk.project.detail(project.project_id), detail);
  client.setQueryData(qk.project.configExport(project.project_id), exported);
  if (sync) client.setQueryData(qk.project.gitSync(project.project_id), sync);
  const view = (
    <QueryClientProvider client={client}>
      <GitView projectId={project.project_id} />
    </QueryClientProvider>
  );
  return renderToStaticMarkup(i18n ? <UiProvider i18n={i18n}>{view}</UiProvider> : view);
}

const catalog = (locale: string): UiI18nHost['messages'] =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../../../../../../apps/web/translations/${locale}.json`, import.meta.url)), 'utf8'));

const SYNC = 'data-testid="git-sync"';
const EXPORT = 'data-testid="config-export"';
const WARNING = 'anyone who can push to the repository can change agents, their prompts and their permissions, even without access in Kortix';
const SYNC_NOW = '>Sync now</button>';
const switchTag = (html: string) => html.match(/<[^>]*aria-label="Sync with GitHub"[^>]*>/)?.[0] ?? '';

describe('GitView — GitHub sync of a config volume', () => {
  test('not answered yet, or refused: neither the sync nor the export', () => {
    const html = render(null);
    expect(html).not.toContain(SYNC);
    expect(html).not.toContain(EXPORT);
  });

  test('off: the switch with its warning, no status, and the export under it', () => {
    const html = render(off);
    expect(html).toContain(SYNC);
    expect(html).toContain(WARNING);
    expect(switchTag(html)).toContain('aria-checked="false"');
    expect(html).not.toContain(SYNC_NOW);
    expect(html).toContain(EXPORT);
  });

  test('in sync: the commit and branch both sides hold, Sync now, and no export', () => {
    const html = render(inSync);
    expect(switchTag(html)).toContain('aria-checked="true"');
    expect(html).toContain('In sync');
    expect(html).toContain('Both sides match commit <code class="font-mono">3f9a2c1</code> on <code class="font-mono">main</code>.');
    expect(html).toContain(SYNC_NOW);
    expect(html).not.toContain(EXPORT);
  });

  test('a manifest that does not validate: what to do, and the validator text', () => {
    const html = render({ ...inSync, status: 'needs_attention', problem: { code: 'config_invalid', message: 'kortix.yaml: agents.writer.model is not a string', paths: ['kortix.yaml'] } });
    expect(html).toContain('Needs attention');
    expect(html).toContain('The config in GitHub is not valid, so the workspace keeps its last valid config. Fix it in GitHub.');
    expect(html).toContain('kortix.yaml: agents.writer.model is not a string');
  });

  test('a large delete, conflicts and files left out: each has its row', () => {
    const html = render({
      ...inSync,
      status: 'needs_attention',
      problem: { code: 'large_delete', message: '', paths: [] },
      deletes: { from: 'github', count: 60, total: 100, paths: ['docs/a.md'], digest: 'd1' },
      conflicts: [{ path: 'docs/b.md', winner: 'github', reason: 'newer', commit_sha: 'abcdef1234567890', version_id: null, created_at: '2026-12-19T10:00:00.000Z' }],
      left_out: { total: 2, files: [{ path: 'notes/key.txt', reason: 'secret' }] },
    });
    expect(html).toContain('60 of 100 files were deleted in GitHub. They stay in Kortix until you confirm.');
    expect(html).toContain('>Review deletes</button>');
    expect(html).toContain('Changed on both sides');
    expect(html).toContain('Not synced');
  });

  test('a push that gives an agent rights over access: what to do, and which agent', () => {
    const html = render({ ...inSync, status: 'needs_attention', problem: { code: 'access_change', message: 'This change gives agent "writer" member.invite.', paths: ['kortix.yaml'] } });
    expect(html).toContain('Make that change in Kortix, then the sync goes on.');
    expect(html).toContain('agent &quot;writer&quot; member.invite');
  });

  test('a viewer who may not change it: a disabled switch, the problem, who can fix it, and no action', () => {
    canPush = false;
    const html = render({ ...inSync, status: 'needs_attention', can_manage: false, problem: { code: 'push_rejected', message: '', paths: [] }, deletes: { from: 'kortix', count: 60, total: 100, paths: [], digest: 'd1' } });
    expect(switchTag(html)).toContain('disabled=""');
    expect(html).toContain('GitHub refused the push.');
    expect(html).toContain('An owner or admin can fix it.');
    expect(html).not.toContain(SYNC_NOW);
    expect(html).not.toContain('Review deletes');
    canPush = true;
  });

  test('every locale has the section: German words from the German catalog', () => {
    const html = render(inSync, { locale: 'de', messages: catalog('de') });
    expect(html).toContain('GitHub-Sync');
    expect(html).toContain('Beide Seiten entsprechen Commit <code class="font-mono">3f9a2c1</code> auf <code class="font-mono">main</code>.');
  });

  test('a status, problem or reason this UI was never taught still reads as a sentence', () => {
    expect(gitSyncStatus('later' as GitSyncState['status']).key).toBe('syncing');
    expect(gitSyncProblem('later')).toBe('other');
    expect(gitSyncLeftOutReason('later')).toBe('name');
    expect(gitSyncLeftOutReason('path_blocked')).toBe('blocked');
    expect(gitSyncLeftOutReason('storage_refused')).toBe('notTaken');
  });
});
