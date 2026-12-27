/**
 * What the Git section says about a workspace's repository. A workspace on a
 * config volume does not run from its repository, and one with one tree has
 * no Project folder to name.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { GitSyncState } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { useGitSectionDescription } from './git-section-copy';
import { GitSyncSection } from './git-sync-section';

const ID = 'proj-copy';
const LOCALES = ['de', 'en', 'es', 'fr', 'it', 'ja', 'pt', 'sr', 'zh'];

function render(flags: Record<string, boolean>, view: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(qk.project.summary(ID), { project_id: ID, experimental: flags });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{view}</QueryClientProvider>);
}

function Description() {
  return <p>{useGitSectionDescription(ID)}</p>;
}

const state: GitSyncState = {
  enabled: true,
  status: 'needs_attention',
  repository: 'https://github.com/example-org/synthetic',
  branch: 'main',
  commit_sha: null,
  config_version_id: null,
  enabled_at: null,
  last_checked_at: null,
  last_synced_at: null,
  problem: { code: 'too_many_files', message: '', paths: [] },
  deletes: null,
  conflicts: [],
  left_out: { total: 0, files: [] },
  can_manage: true,
};
const idle = { isPending: false, mutate: () => undefined };
const sync = { refetch: async () => undefined, setEnabled: idle, run: idle, confirmDeletes: idle } as unknown as Parameters<typeof GitSyncSection>[0]['sync'];
const section = (oneTree: boolean) => render({}, <GitSyncSection sync={sync} state={state} canRun oneTree={oneTree} />);

describe('the Git section', () => {
  test('a workspace in git runs from its repository', () => {
    expect(render({ config_volume: false }, <Description />)).toContain('The repository this workspace runs from.');
  });

  test('a workspace on a config volume has a linked repository', () => {
    const html = render({ config_volume: true }, <Description />);
    expect(html).toContain('The repository linked to this workspace.');
    expect(html).not.toContain('runs from');
  });

  test('GitHub sync names the Project folder only while there is one', () => {
    expect(section(false)).toContain('The Project folder holds more files');
    const html = section(true);
    expect(html).not.toContain('Project folder');
    expect(html).toContain('Anyone who can edit the workspace&#x27;s files changes the repository.');
    expect(html).toContain('The workspace holds more files');
  });

  test.each(LOCALES)('%s has the copy and names no Project folder in it', (locale) => {
    const catalog = JSON.parse(readFileSync(fileURLToPath(new URL(`../../../../../../apps/web/translations/${locale}.json`, import.meta.url)), 'utf8'));
    expect(catalog.gitHosting.configVolumeDescription).toBeTruthy();
    expect(Object.keys(catalog.gitSync.oneTree).sort()).toEqual(['folderTaken', 'onDescription', 'tooManyFiles', 'warning']);
    expect(Object.values(catalog.gitSync.oneTree).join(' ')).not.toContain('Project');
  });
});
