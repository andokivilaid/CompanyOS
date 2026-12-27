/**
 * Fixtures of the suites that switch a workspace from git to its config
 * volume (projects/config-switch/): a workspace git serves, on a local bare
 * repository, with nothing on any volume. Every fixture is synthetic. The
 * world is GitHub sync's (`repo-sync.ts`).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { projects } from '@kortix/db';
import { toggleEffectsSettled } from '../../feature-flags/toggle-effects';
import { writeProjectFeatureFlag } from '../../feature-flags/write';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { clearAuthorizeCaches } from '../../iam/authorize';
import { db } from '../../shared/db';
import { platinum, pushRaw, workspace } from './config-import';
import { CONFIG, person, type Caller } from './one-tree-switch';
import type { SyncedWorkspace } from './repo-sync';

/** The files of the repository that are not config. */
export const OTHER: Record<string, string> = {
  'README.md': '# Synthetic\n',
  'apps/site/index.html': '<h1>Site</h1>\n',
  'docs/guide.md': '# Guide\n',
  'memory/notes.md': '# Notes\n',
  'scripts/report.sh': 'echo report\n',
};
/** {@link OTHER} as `/Project` holds it. */
export const IN_PROJECT: Record<string, string> = {
  'Apps/site/index.html': '<h1>Site</h1>\n',
  'Memory/notes.md': '# Notes\n',
  'README.md': '# Synthetic\n',
  'docs/guide.md': '# Guide\n',
  'scripts/report.sh': 'echo report\n',
};

export interface GitWorkspace extends SyncedWorkspace {
  /** Kortix saves the split as the account's owner. */
  owner: Caller;
}

let labels = 0;

/** A workspace git serves. `managed` false: a repository of the customer's own. */
export async function gitWorkspace(files: Record<string, string | Buffer> = { ...CONFIG, ...OTHER }, opts: { managed?: boolean; flags?: Record<string, boolean> } = {}): Promise<GitWorkspace> {
  platinum.sharedDrives = true;
  platinum.servableIds = true;
  platinum.now = () => Date.now();
  const ws = await workspace(`config-switch-${++labels}`, files, {
    metadata: {
      experimental: { change_request_automerge: true, ...opts.flags },
      ...(opts.managed === false ? {} : { git: { managed: true, provider: 'generic', auth: { method: 'none' } } }),
    },
  });
  return { ...ws, owner: await person(ws, 'owner') };
}

export const metadataOf = async (projectId: string) =>
  (await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, projectId)))[0]!.metadata as Record<string, unknown>;

export const isOn = async (projectId: string, flag: 'config_volume' | 'path_access' | 'config_one_tree' = 'config_volume') => resolveFeatureFlag(await metadataOf(projectId), flag);

/** The operator's write of `config_volume`, and everything that runs behind its answer. */
export async function writeConfigVolume(projectId: string, enabled: boolean, opts: Partial<NonNullable<Parameters<typeof writeProjectFeatureFlag>[3]>> = {}) {
  const row = await writeProjectFeatureFlag(projectId, 'config_volume', enabled, { operatorChecked: true, ...opts });
  await toggleEffectsSettled();
  clearAuthorizeCaches();
  return row;
}

/** Someone pushes to the default branch while Kortix sends write number `nth` to storage, once. */
export function pushDuringWrite(ws: GitWorkspace, nth: number, files: Record<string, string>): { landed: () => boolean } {
  let landed = false;
  platinum.goOn();
  platinum.stopAt = (write) => {
    if (write !== nth || landed) return null;
    landed = true;
    pushNow(ws, files);
    return null;
  };
  return { landed: () => landed };
}

/** {@link GitWorkspace.repo}'s push with no await in it. */
export function pushNow(ws: GitWorkspace, files: Record<string, string>): string {
  for (const [path, content] of Object.entries(files)) {
    const target = join(ws.repo.root, 'seed', path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return pushRaw(ws.repo, []);
}
