/**
 * Fixtures of the GitHub sync suites (`integration-repo-sync*.test.ts`): a
 * workspace served from its config volume, with a local git repository a test
 * pushes to, and a shared Drive volume for `/Project`, as the fake Platinum of
 * `config-import.ts` holds them. A test acts on both sides, runs ticks, and
 * reads both sides back.
 */
import { afterAll, afterEach, beforeAll, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { eq } from 'drizzle-orm';
import { configVersionPaths, repoSyncLinks } from '@kortix/db';
import { findProjectDrive } from '../../drives/service';
import { setConfigExportBeforePush } from '../../projects/config-git-export/writer';
import { findConfigVolume, saveConfigVersion } from '../../projects/config-volume';
import { recordVersionPaths } from '../../projects/config-volume/paths';
import { importWorkspaceConfigFromGit } from '../../projects/config-volume/import';
import * as convergence from '../../projects/lib/config-convergence-triggers';
import { loadProjectRow } from '../../projects/lib/project-access';
import { remoteKeyOf } from '../../projects/repo-sync/pass';
import { enableSyncLink, findSyncLink, listConflicts, listHeldFiles } from '../../projects/repo-sync/store';
import { runRepoSyncTick } from '../../projects/repo-sync/tick';
import { db } from '../../shared/db';
import { cleanupFixtures, type Fixture, headOf, installFakePlatinum, platinum, putFakeFile, removeFakeFile, removeFakePlatinum, tipSha, workspace } from './config-import';

export const MANIFEST = 'kortix_version: 3\nagents:\n  writer:\n    prompt_file: agents/writer.md\n';
export const REPO: Record<string, string> = {
  'kortix.yaml': MANIFEST,
  'agents/writer.md': 'You write.\n',
  'apps/site/index.html': '<h1>Site</h1>\n',
  'memory/notes.md': '# Notes\n',
  'README.md': '# Synthetic\n',
};
export const PERSON = crypto.randomUUID();
const ACCOUNT_PERSON = { kind: 'person', id: PERSON, label: 'Ana' } as const;

export function installRepoSyncSuite(label: string): void {
  const localDev = process.env.KORTIX_LOCAL_DEV;
  // A saved version moves running sessions and publishes a release in the background: not this suite's subject.
  const notified = spyOn(convergence, 'notifyConfigVersionSaved').mockImplementation(() => undefined);
  beforeAll(() => {
    if (!process.env.TEST_DATABASE_URL) throw new Error(`Run through pnpm test -- --db-only ${label}`);
    process.env.KORTIX_LOCAL_DEV = '1';
    installFakePlatinum();
  });
  afterAll(() => {
    notified.mockRestore();
    if (localDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
    else process.env.KORTIX_LOCAL_DEV = localDev;
    removeFakePlatinum();
  });
  afterEach(async () => {
    setConfigExportBeforePush(null);
    await db.delete(repoSyncLinks);
    platinum.reset();
    await cleanupFixtures();
  });
}

export interface SyncedWorkspace {
  projectId: string;
  accountId: string;
  repo: Fixture;
}

let labels = 0;

/** A workspace with `config_volume` on, its config imported, and (unless `enabled` is false) GitHub sync on. */
export async function syncedWorkspace(files: Record<string, string | Buffer> = REPO, opts: { enabled?: boolean; managed?: boolean; flags?: Record<string, boolean> } = {}): Promise<SyncedWorkspace> {
  platinum.sharedDrives = true;
  platinum.servableIds = true;
  platinum.now = () => Date.now();
  const ws = await workspace(`repo-sync-${++labels}`, files, {
    metadata: {
      experimental: { config_volume: true, ...opts.flags },
      ...(opts.managed === false ? {} : { git: { managed: true, provider: 'generic', auth: { method: 'none' } } }),
    },
  });
  await importWorkspaceConfigFromGit(ws.projectId);
  await ageConfigHistory(ws.projectId);
  if (opts.enabled !== false) await turnOn(ws.projectId);
  return ws;
}

/**
 * Date every config version of `projectId` so far a day back: the setup is older than every edit of the test. Git
 * dates a commit by the second: a setup version saved in the second of a push would read as the newer side.
 */
export async function ageConfigHistory(projectId: string): Promise<void> {
  await db.update(configVersionPaths).set({ createdAt: new Date(Date.now() - 24 * 3_600_000) }).where(eq(configVersionPaths.projectId, projectId));
}

export async function turnOn(projectId: string): Promise<void> {
  await enableSyncLink(projectId, PERSON, remoteKeyOf((await loadProjectRow(projectId))!));
}

/** One tick with no quiet wait. Answers how many passes ran. */
export const tick = (quiet = { quietMs: 0, maxMs: 0 }, now?: () => Date) => runRepoSyncTick({ quiet, ...(now ? { now } : {}) });

/** Ticks until one runs no pass: both sides are settled. Fails when they never settle (a loop). */
export async function settle(): Promise<number> {
  for (let passes = 0; passes < 6; passes++) if ((await tick()) === 0) return passes;
  throw new Error('GitHub sync does not settle: a change travels back and forth');
}

const text = (files: Map<string, { bytes: Uint8Array }>, prefix = '/') =>
  Object.fromEntries([...files].map(([path, f]) => [path.replace(prefix, ''), Buffer.from(f.bytes).toString('utf8')] as const).sort(([a], [b]) => (a < b ? -1 : 1)));

/** Every file of the config volume's newest version, by path. */
export async function configFiles(projectId: string): Promise<Record<string, string>> {
  const cv = (await findConfigVolume(projectId))!;
  return text(headOf(volumeOf(cv.volume.name)).files);
}

const volumeOf = (name: string) => platinum.volumes.get(name) ?? [...platinum.volumes.values()].find((v) => v.id === name)!;

async function driveName(projectId: string): Promise<string> {
  return (await findProjectDrive(projectId))!.platinumVolumeName;
}

/** Every file of `/Project`, by its path inside it. */
export async function folderFiles(projectId: string): Promise<Record<string, string>> {
  const drive = await findProjectDrive(projectId);
  const vol = drive && platinum.volumes.get(drive.platinumVolumeName);
  return vol ? text(new Map([...headOf(vol).files].filter(([path]) => path.startsWith('/Project/') && !path.endsWith('/.keep'))), '/Project/') : {};
}

/** A person or an agent writes a file in `/Project`. */
export async function editFolder(projectId: string, path: string, content: string | null): Promise<void> {
  if (content === null) removeFakeFile(await driveName(projectId), `/Project/${path}`);
  else putFakeFile(await driveName(projectId), `/Project/${path}`, Buffer.from(content));
}

/** A save in Kortix, as a person. */
export async function saveConfig(projectId: string, files: Record<string, string>, removes: string[] = [], message = 'A change in Kortix'): Promise<string> {
  const cv = (await findConfigVolume(projectId))!;
  const saved = await saveConfigVersion(cv, { files: Object.entries(files).map(([path, content]) => ({ path, content })), removes, author: ACCOUNT_PERSON, message });
  if (saved.status !== 'applied') throw new Error(`the save answered ${saved.status}`);
  const { version } = saved;
  await recordVersionPaths(projectId, version.id, [...Object.keys(files), ...removes], ACCOUNT_PERSON, message, new Date(platinum.now!()), { replaceAttribution: true });
  return version.id;
}

const upstream = (repo: Fixture, ...args: string[]) => execFileSync('git', args, { cwd: repo.upstream, maxBuffer: 64 * 1024 * 1024 }).toString();

/** Every file of the default branch, by path. */
export function branchFiles(repo: Fixture): Record<string, string> {
  const paths = upstream(repo, 'ls-tree', '-r', '-z', '--name-only', 'main').split('\0').filter(Boolean);
  return Object.fromEntries(paths.sort((a, b) => (a < b ? -1 : 1)).map((path) => [path, upstream(repo, 'show', `main:${path}`)]));
}

export interface LoggedCommit {
  author: string;
  subject: string;
  body: string;
  files: string[];
}

/** The commits of the default branch after `since`, newest first. */
export function commitsSince(repo: Fixture, since: string): LoggedCommit[] {
  const shas = upstream(repo, 'rev-list', `${since}..main`).split('\n').filter(Boolean);
  return shas.map((sha) => {
    const [author, subject, body] = upstream(repo, 'show', '-s', '--format=%an%x00%s%x00%b', sha).split('\0');
    return { author: author!, subject: subject!, body: body!.trim(), files: upstream(repo, 'show', '--format=', '--name-only', sha).split('\n').filter(Boolean) };
  });
}

/** The content `path` had in any commit of the branch: proof that a losing copy stayed in history. */
export function everOnBranch(repo: Fixture, path: string): string[] {
  return upstream(repo, 'rev-list', 'main', '--', path)
    .split('\n')
    .filter(Boolean)
    .flatMap((sha) => {
      try {
        return [upstream(repo, 'show', `${sha}:${path}`)];
      } catch {
        return [];
      }
    });
}

export const tip = (ws: SyncedWorkspace) => tipSha(ws.repo);
export const linkOf = async (projectId: string) => (await findSyncLink(projectId))!;
export const conflictsOf = async (projectId: string) =>
  (await listConflicts((await linkOf(projectId)).linkId, 100)).map(({ path, winner, reason, commitSha, versionId }) => ({ path, winner, reason, commitSha, versionId }));
export const heldOf = async (projectId: string) => Object.fromEntries((await listHeldFiles((await linkOf(projectId)).linkId, 100)).files.map((f) => [f.path, f.reason]));
