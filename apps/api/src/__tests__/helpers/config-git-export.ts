/**
 * The fixtures the config git export suites share
 * (`integration-config-git-export*.test.ts`): Platinum faked at
 * `fetch`, workspaces whose remote is a local bare repository, and readers
 * of that repository and of the status row.
 *
 * The fake's diff lists folders as Platinum's does (`diffsFolders`): a new
 * or removed folder, and a file that became a folder or the reverse, are
 * entries of their own.
 *
 * Every git repository lives under one temporary directory, removed by
 * `remove()`; the API's mirror cache points into it too.
 *
 * The path index: production records each path a save writes or removes
 * (the import, and every save through the API). `workspace(…, { indexed:
 * true })`, `landSaved` and `recordSaved` record them the same way, as a
 * `system` author with no message: the commit's author and message stay
 * those Platinum names.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { configGitExports, projects } from '@kortix/db';
import { db } from '../../shared/db';
import { setConfigExportBeforePush } from '../../projects/config-git-export/writer';
import { recordVersionPaths } from '../../projects/config-volume/paths';
import { fakePlatinum, workspaceWithVolume } from './fake-config-volume';
import { createLocalGitUpstream } from './local-git-upstream';

export const fake = fakePlatinum();
// Points the API's mirror cache into a temporary directory for the whole file.
const cache = createLocalGitUpstream('config-git-export');
export const root = mkdtempSync(join(tmpdir(), 'kortix-config-git-export-'));
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;

/** Install the fake (its diff lists folders, as Platinum's) and let the export push to a local bare repository without a token. */
export function install(): void {
  fake.install();
  fake.diffsFolders = true;
  process.env.KORTIX_LOCAL_DEV = '1';
}

export function remove(): void {
  setConfigExportBeforePush(null);
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  fake.uninstall();
  cache.remove();
  rmSync(root, { recursive: true, force: true });
}

export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], { cwd, stdio: 'pipe' });
export const out = (cwd: string, ...args: string[]) => git(cwd, ...args).toString().trim();

export const v = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const MINUTE = 60_000;
/** The test's clock: every tick names its time. */
export const T0 = new Date('2026-12-04T10:00:00.000Z');
export const at = (minutes: number) => new Date(T0.getTime() + minutes * MINUTE);

export const MANIFEST = 'kortix_version: 3\nagents:\n  writer:\n    prompt_file: agents/writer.md\n';
/** What git holds before the export: config, a config file the volume does not hold, and files that are not config. */
export const GIT_FILES: Record<string, string> = {
  'kortix.yaml': MANIFEST,
  'agents/writer.md': 'You write.\n',
  'workflows/old.yaml': 'steps: []\n',
  'apps/site/index.html': '<p>site</p>\n',
  'notes/plan.txt': 'not config\n',
};
export const BASE = { 'kortix.yaml': MANIFEST, 'agents/writer.md': 'You write.\n' };

let labels = 0;

/** A bare repository under `root` holding `files` (GIT_FILES and a README by default) on `main`; `null`: no commit at all. */
export function bareRepo(label: string, files: Record<string, string> | null = { ...GIT_FILES, 'README.md': '# synthetic\n' }): string {
  const bare = join(root, `${label}.git`);
  const work = join(root, `${label}-seed`);
  git(root, 'init', '-q', '--bare', '--initial-branch=main', bare);
  if (files === null) return bare;
  git(root, 'init', '-q', '--initial-branch=main', work);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), content);
  }
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'seed');
  git(work, 'push', '-q', bare, 'main');
  return bare;
}

/** Record in the path index that `version` wrote or removed `paths`, as its save does. */
export const recordSaved = (projectId: string, version: string, paths: string[]) =>
  recordVersionPaths(projectId, version, paths, { kind: 'system', id: null, label: 'Kortix' }, '', T0);

/** Land a version as a save does: `fake.land`, and its written and removed paths in the path index. Answers its id. */
export async function landSaved(w: { projectId: string; volumeId: string }, files: Record<string, string>, removes: string[] = [], modes: Record<string, number> = {}) {
  const id = fake.land(w.volumeId, files, removes, modes);
  await recordSaved(w.projectId, id, [...Object.keys(files), ...removes]);
  return id;
}

/** The paths version `after` wrote or removed against `before`. */
const changedPaths = (before: Record<string, string | Uint8Array>, after: Record<string, string | Uint8Array>) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((path) => {
    const was = before[path];
    const is = after[path];
    // A string or bytes: `Buffer.from` takes both.
    return was === undefined || is === undefined || Buffer.compare(Buffer.from(was as Uint8Array), Buffer.from(is as Uint8Array)) !== 0;
  });

/**
 * A workspace whose volume holds `versions` (oldest first; the first is the
 * volume's creation commit and holds nothing), its git in a bare repository,
 * the flag `config_volume` on. `managed`: the repository is Kortix's.
 * `indexed`: the path index names what each version wrote or removed.
 */
export async function workspace(
  versions: Array<Record<string, string | Uint8Array>>,
  opts: { managed?: boolean; repo?: boolean; flag?: boolean; gitFiles?: Record<string, string> | null; manifestPath?: string; indexed?: boolean } = {},
) {
  const label = `cvexp-${++labels}`;
  const bare = opts.repo === false ? '' : bareRepo(label, opts.gitFiles === undefined ? undefined : opts.gitFiles);
  const { projectId, cv } = await workspaceWithVolume(fake, label, Object.fromEntries(versions.map((files, i) => [v(i), files])));
  await db
    .update(projects)
    .set({
      repoUrl: bare,
      ...(opts.manifestPath ? { manifestPath: opts.manifestPath } : {}),
      metadata: {
        experimental: { config_volume: opts.flag !== false },
        ...(opts.managed === false ? {} : { git: { managed: true, provider: 'generic', auth: { method: 'none' } } }),
      },
    })
    .where(eq(projects.projectId, projectId));
  if (opts.indexed) for (let i = 1; i < versions.length; i++) await recordSaved(projectId, v(i), changedPaths(versions[i - 1]!, versions[i]!));
  return { projectId, bare, volumeId: cv.volume.name };
}

/** `n` workspaces holding THREE, ordered by project id (the order a tie in the candidate query falls back to). */
export async function workspacesById(n: number, opts: Parameters<typeof workspace>[1] = {}) {
  const made = [];
  for (let i = 0; i < n; i++) made.push(await workspace(THREE, opts));
  return made.sort((a, b) => a.projectId.localeCompare(b.projectId));
}

export interface Commit {
  sha: string;
  author: string;
  email: string;
  body: string;
}

/** The commits of `ref` newest first, `n` of them. */
export function log(bare: string, ref: string, n: number): Commit[] {
  return out(root, '--git-dir', bare, 'log', `-${n}`, '--format=%H%x1f%an%x1f%ae%x1f%B%x1e', ref)
    .split('\x1e')
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const [sha, author, email, body] = record.split('\x1f');
      return { sha: sha!, author: author!, email: email!, body: body!.trim() };
    });
}
export const filesAt = (bare: string, ref: string) => out(root, '--git-dir', bare, 'ls-tree', '-r', '--name-only', ref).split('\n').filter(Boolean).sort();
export const fileAt = (bare: string, ref: string, path: string) => git(root, '--git-dir', bare, 'cat-file', 'blob', `${ref}:${path}`);
export const tipOf = (bare: string, ref = 'main') => out(root, '--git-dir', bare, 'rev-parse', `refs/heads/${ref}`);
/** The Postgres head, moved as a save records it. */
export const setHead = (projectId: string, head: string) =>
  db.execute(sql`UPDATE kortix.config_volumes SET head_version_id = ${head} WHERE project_id = ${projectId}::uuid`);
/** The status row, its times as ISO strings: `toMatchObject` treats two Dates as equal whatever their time. */
export async function statusOf(projectId: string) {
  const [row] = await db.select().from(configGitExports).where(eq(configGitExports.projectId, projectId));
  return row ? { ...row, nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null, updatedAt: row.updatedAt.toISOString() } : undefined;
}

/** Volume: creation, then a version that adds a skill, one that edits the agent prompt, one that removes the skill. */
export const THREE = [
  {},
  { ...BASE, 'skills/notes/SKILL.md': '# Notes\n' },
  { ...BASE, 'agents/writer.md': 'You write well.\n', 'skills/notes/SKILL.md': '# Notes\n' },
  { ...BASE, 'agents/writer.md': 'You write well.\n' },
];

/** Turn the workspace's `config_volume` flag on or off (its git settings stay). */
export const setFlag = (projectId: string, on: boolean) =>
  db.execute(sql`UPDATE kortix.projects SET metadata = jsonb_set(metadata, '{experimental,config_volume}', ${on ? 'true' : 'false'}::jsonb) WHERE project_id = ${projectId}::uuid`);
export const archive = (projectId: string) => db.update(projects).set({ status: 'archived' }).where(eq(projects.projectId, projectId));
/** Leave every earlier test's workspace out of the next ticks: their volume rows go. */
export const retireAll = () => db.execute(sql`DELETE FROM kortix.config_volumes`);

/** A push straight to the remote's `main` (a person's by default; `email` names another author): `files` written (null removes), committed as `message`. Answers the new tip. */
export function rawPush(bare: string, files: Record<string, string | null>, message = 'a person edits the branch', email = 'test@kortix.invalid'): string {
  const work = join(root, `raw-${++labels}`);
  git(root, 'clone', '-q', bare, work);
  for (const [path, content] of Object.entries(files)) {
    if (content === null) git(work, 'rm', '-q', '-r', path);
    else {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), content);
      git(work, 'add', path);
    }
  }
  git(work, '-c', `user.email=${email}`, 'commit', '-q', '--allow-empty', '-m', message);
  git(work, 'push', '-q', 'origin', 'HEAD:main');
  return out(work, 'rev-parse', 'HEAD');
}

/** A remote hook (`pre-receive`) with `script`; answers its path. */
export function remoteHook(bare: string, script: string): string {
  const hook = join(bare, 'hooks', 'pre-receive');
  writeFileSync(hook, `#!/bin/sh\n${script}`);
  chmodSync(hook, 0o755);
  return hook;
}

/** The version a commit message's trailer names. */
export const trailerOf = (body: string) => body.match(/Kortix-Config-Version: (\S+)/)?.[1];

/** Move the remote's `main` by one commit that changes no file (a push that is not config), without a clone. */
export function moveTip(bare: string, message = 'a push that is not config'): string {
  const tip = tipOf(bare);
  const moved = out(root, '--git-dir', bare, 'commit-tree', `${tip}^{tree}`, '-p', tip, '-m', message);
  git(root, '--git-dir', bare, 'update-ref', 'refs/heads/main', moved, tip);
  return moved;
}

/** The blob of `text` in the remote's store. */
export const blobOf = (bare: string, text: string) => execFileSync('git', ['--git-dir', bare, 'hash-object', '-w', '--stdin'], { input: text }).toString().trim();

/**
 * A person's push onto the remote's `main`, made with git's plumbing in a
 * throwaway index: no clone and no checkout, so a push of thousands of files
 * builds in about a second. Each path gets its blob ({@link blobOf}) and its
 * mode (`100644` by default). Answers the new tip.
 */
export function pushBlobs(bare: string, files: ReadonlyArray<readonly [path: string, blob: string, mode?: string]>, message: string): string {
  const tip = tipOf(bare);
  const env = { ...process.env, GIT_INDEX_FILE: join(root, `index-push-${tip}`) };
  const run = (args: string[], input?: string) => execFileSync('git', ['--git-dir', bare, ...args], { env, input }).toString().trim();
  run(['read-tree', tip]);
  run(['update-index', '-z', '--index-info'], files.map(([path, blob, mode = '100644']) => `${mode} ${blob}\t${path}\0`).join(''));
  const pushed = run(['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', 'commit-tree', run(['write-tree']), '-p', tip, '-m', message]);
  run(['update-ref', 'refs/heads/main', pushed, tip]);
  return pushed;
}

/**
 * `n` file paths under `folder`, each `bytes` long (ASCII): 250-byte folder
 * names, then the file's name. No name is over 255 bytes, as file systems
 * and Platinum take them.
 */
export function longPaths(folder: string, n: number, bytes: number): string[] {
  let prefix = `${folder}/`;
  while (bytes - prefix.length > 255) prefix += `${'d'.repeat(250)}/`;
  return Array.from({ length: n }, (_, i) => `${prefix}${`f${String(i).padStart(5, '0')}`.padEnd(bytes - prefix.length, 'x')}`);
}
