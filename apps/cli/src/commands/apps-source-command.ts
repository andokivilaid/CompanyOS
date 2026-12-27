import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { PROJECT_FOLDER_APPS_DIR, PROJECT_FOLDER_DIR } from '@kortix/shared';

import { emitJson, fail, takeFlagBool, takeFlagValue } from '../command-helpers.ts';
import { resolveLocalManifest } from '../manifest.ts';
import { terminalSafe } from '../token-denial.ts';
import { loadManifestApps, type ContextOptions } from './apps-deploy.ts';
import { sessionTreeRoot } from './config-tree.ts';
import { copyProjectFolderApp, linkedFolderNote, projectFolderMountFor, projectFolderPart, sourceFolder, type ProjectFolderMount, type SourceFolder } from './apps-source.ts';

/** A slug names one folder: no separator and no dot segment. */
function isAppSlug(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && !value.includes('..');
}

/** The repository root: the nearest directory at or above `from` that holds a kortix.yaml, else one that holds `.git`. */
export function findRepoRoot(from: string): string | null {
  let withGit: string | null = null;
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    if (resolveLocalManifest(dir)) return dir;
    if (!withGit && existsSync(join(dir, '.git'))) withGit = dir;
    if (dirname(dir) === dir) return withGit;
  }
}

interface Located extends SourceFolder {
  readOnly: boolean;
  /** For `drive`: the workspace whose project folder holds the source. */
  projectId?: string;
  /** For `drive`: every mount of the project folder in this box. */
  folder?: ProjectFolderMount;
}

/** The folder of one App (or, with no slug, of every App): the manifest block's `path` (default `apps/<slug>`) mapped by the rule in apps-source.ts. */
async function locate(slug: string | undefined, options: ContextOptions, command: string): Promise<Located | number> {
  if (slug !== undefined && !isAppSlug(slug)) return fail(`"${slug}" is not an App slug`);
  // An agent that may not read kortix.yaml has its workspace files without it.
  const root = findRepoRoot(process.cwd()) ?? sessionTreeRoot();
  if (!root) {
    return fail(
      'No kortix.yaml and no git checkout above this directory. Run the command from the workspace checkout: ' +
        'kortix config pull <dir> makes one in an empty folder (never a git clone for config). The project folder holds neither.',
    );
  }
  const folder = await projectFolderMountFor(options, command);
  if (folder === undefined) return 1;
  // With no slug: the folder of every App. The import puts each `apps/<slug>/` in `/Project/Apps`.
  const apps = `${PROJECT_FOLDER_DIR}/${PROJECT_FOLDER_APPS_DIR}`;
  const source: SourceFolder = slug !== undefined
    ? sourceFolder(root, loadManifestApps(root)?.blocks[slug]?.path ?? `apps/${slug}`, folder)
    : folder
      ? appsFolder(projectFolderPart(folder, apps), apps)
      : { path: resolve(root, 'apps'), location: 'checkout' };
  return { ...source, readOnly: source.location === 'drive' && Boolean(source.mount?.readOnly), projectId: folder?.projectId, folder: folder ?? undefined };
}

const appsFolder = (mount: NonNullable<SourceFolder['mount']>, drivePath: string): SourceFolder => ({ path: join(mount.mountPath, drivePath.slice(mount.subdir.length)), location: 'drive', drivePath, mount });

const configNote = (path: string) => `note: ${terminalSafe(path)} is config: it stays in the checkout and on the config volume, never in the project folder\n`;

/** A refusal that names folders and files other members name: printed without control characters. */
const refuse = (message: string) => fail(terminalSafe(message));

/**
 * `kortix apps source [<slug>] [--json]`: print the folder that holds an App's
 * source (apps-source.ts). With no slug: the folder that holds every App.
 */
export async function sourceCommand(rest: string[], options: ContextOptions, json: boolean): Promise<number> {
  takeFlagBool(rest, ['--json']);
  const slug = rest.find((value) => !value.startsWith('-'));
  const source = await locate(slug, options, 'kortix apps source');
  if (typeof source === 'number') return source;
  if (json) {
    emitJson({ slug: slug ?? null, path: source.path, location: source.location, read_only: source.readOnly });
    return 0;
  }
  if (source.readOnly) process.stderr.write('note: the project folder is read-only in this session\n');
  if (source.location === 'config') process.stderr.write(configNote(source.path));
  process.stdout.write(`${source.path}\n`);
  return 0;
}

/**
 * The file `stage` writes in the folder it makes: the workspace and the App.
 * Only `stage` reads it, to know a folder is its own before it empties it
 * (claimStageFolder). A deploy never reads it: where a deploy's bytes came
 * from is never taken from a file (apps.ts `deployOne`).
 */
const STAGE_MARKER = '.kortix-stage';

interface StageMarker {
  project_id: string;
  slug: string;
}

/**
 * The marker in `dir`, or null. Its fields are only compared with the App's
 * slug (an App slug has no control character) and the workspace id, and a
 * refusal prints them through terminalSafe.
 */
function readStageMarker(dir: string): StageMarker | null {
  let value: Partial<StageMarker> | null;
  try {
    value = JSON.parse(readFileSync(join(dir, STAGE_MARKER), 'utf8'));
  } catch {
    return null;
  }
  return typeof value?.project_id === 'string' && typeof value.slug === 'string' ? { project_id: value.project_id, slug: value.slug } : null;
}

const inside = (parent: string, child: string) => child === parent || child.startsWith(parent + sep);

/** `path`, absolute, with the part of it that exists resolved through symlinks. */
function realTarget(path: string): string {
  const missing: string[] = [];
  let dir = resolve(path);
  while (!existsSync(dir)) {
    missing.unshift(basename(dir));
    dir = dirname(dir);
  }
  return join(realpathSync(dir), ...missing);
}

/** The git work tree that holds `path` and does not ignore it, so a `git add -A` there takes its files; null for none. */
function trackedWorkTree(path: string): string | null {
  let dir = path;
  while (!existsSync(dir)) dir = dirname(dir);
  const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] });
  const top = git(dir, 'rev-parse', '--show-toplevel');
  if (top.status !== 0) return null;
  const root = top.stdout.trim();
  const inTree = relative(root, path);
  // `check-ignore` exits 0 for an ignored path. The trailing slash matches a folder pattern (`build/`) for a folder not made yet.
  return inTree && git(root, 'check-ignore', '-q', '--', `${inTree}/`).status === 0 ? null : root;
}

/**
 * `kortix-build-<uid>` in the temp directory, made 0700 on first use. Null
 * when that name is a link, not a folder, another user's, or open to others:
 * on a shared /tmp anyone can create the name first.
 */
function privateTempRoot(): string | null {
  const uid = process.getuid?.();
  const root = join(tmpdir(), uid === undefined ? 'kortix-build' : `kortix-build-${uid}`);
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null;
  }
  const found = lstatSync(root);
  if (!found.isDirectory()) return null;
  if (uid !== undefined && (found.uid !== uid || (found.mode & 0o077) !== 0)) return null;
  return root;
}

/**
 * Where `stage` copies by default: a folder outside every git work tree, so
 * no `git add -A` (kortixd's commit, `kortix ship`) takes the copy into a
 * commit. In a box that is `~/.cache/kortix/build`: HOME is /home/kortix, and
 * the checkout is /workspace. Else, or when HOME is in a work tree that does
 * not ignore it, this user's private folder in the temp directory. Null when
 * neither can be used.
 */
function stageRoot(): string | null {
  const home = homedir();
  const cache = home && home !== sep ? join(home, '.cache', 'kortix', 'build') : null;
  if (cache && !trackedWorkTree(realTarget(cache))) return cache;
  const temp = privateTempRoot();
  return temp && !trackedWorkTree(realTarget(temp)) ? temp : null;
}

/**
 * Make `path` the stage folder of `marker`. A new or empty folder gets the
 * marker. A folder that carries the marker of the same App loses every entry
 * but `node_modules`. Any other folder is refused before anything is deleted.
 * Returns the refusal, or null.
 */
function claimStageFolder(path: string, marker: StageMarker): string | null {
  if (existsSync(path)) {
    if (!statSync(path).isDirectory()) return `${path} is not a folder. Pass --to an empty or new folder.`;
    const entries = readdirSync(path);
    if (entries.length > 0) {
      const found = readStageMarker(path);
      if (!found) return `The folder ${path} is not empty, and \`kortix apps stage\` did not make it (it has no ${STAGE_MARKER}). Nothing was deleted. Pass --to an empty or new folder.`;
      if (found.slug !== marker.slug || found.project_id !== marker.project_id) {
        return `The folder ${path} is the stage folder of ${found.slug}${found.project_id === marker.project_id ? '' : ` in workspace ${found.project_id}`}. Nothing was deleted. Pass --to an empty or new folder.`;
      }
      for (const name of entries) if (name !== 'node_modules' && name !== STAGE_MARKER) rmSync(join(path, name), { recursive: true, force: true });
    }
  } else {
    mkdirSync(path, { recursive: true });
  }
  // The marker comes first: a copy that fails half way leaves a folder the next stage may replace.
  writeFileSync(join(path, STAGE_MARKER), `${JSON.stringify(marker)}\n`, { mode: 0o600 });
  return null;
}

/** What `stage` leaves out of the copy, at every depth: a marker in the source is no stage folder's. */
const notStaged = (name: string) => name === 'node_modules' || name === '.git' || name === STAGE_MARKER;

/**
 * `kortix apps stage <slug> [--to <dir>] [--json]`: print the folder to
 * install dependencies and build in. In the checkout that is the source
 * folder. With the project folder live it is a copy of the Drive source in a
 * stage folder outside every git work tree, so `node_modules` and build
 * output never land in the shared, size-capped mount. Run it again after
 * every edit: it replaces the copy and keeps the stage folder's
 * `node_modules`. It never deletes a folder it did not make. Works when the
 * mount is read-only. A deploy of the stage folder or its build is a deploy
 * of a path: it records no Drive source (apps.ts `deployOne`).
 */
export async function stageCommand(rest: string[], options: ContextOptions, json: boolean): Promise<number> {
  takeFlagBool(rest, ['--json']);
  const to = takeFlagValue(rest, ['--to']);
  const slug = rest.find((value) => !value.startsWith('-'));
  if (!slug) return fail('stage needs an App slug: kortix apps stage <slug> [--to <dir>]');
  const source = await locate(slug, options, 'kortix apps stage');
  if (typeof source === 'number') return source;
  let path = source.path;
  if (source.location === 'drive') {
    if (!existsSync(source.path) || !statSync(source.path).isDirectory()) return refuse(`The source folder ${source.path} does not exist.`);
    const root = to === undefined ? stageRoot() : null;
    if (to === undefined && !root) return fail('No default stage folder can be used: ~/.cache/kortix/build is inside a git work tree that does not ignore it, and the temp directory folder is inside one too or is not private to you. Pass --to a folder outside every git work tree.');
    path = realTarget(to ?? join(root!, slug));
    const from = realpathSync(source.path);
    if (inside(from, path) || inside(path, from)) return refuse(`The stage folder ${path} and the source folder ${from} overlap. Pass another --to.`);
    // Every session of the workspace can change the project folder, also while stage writes the copy.
    // Each mount of it in this box (the project folder, a folder of it on its own: AD98) shows those shared files.
    const named = resolve(to ?? path);
    const hit = source.folder!.parts.map((part) => part.mountPath).find((root) => [named, path].some((folder) => inside(root, folder) || inside(realpathSync(root), folder)));
    if (hit) {
      const shown = named === path ? path : `${named} (${path})`;
      return refuse(`The stage folder ${shown} is inside the project folder ${hit}, which every session of the workspace shares and can change. Pass --to a folder outside it.`);
    }
    const tree = trackedWorkTree(path);
    if (tree) return refuse(`The stage folder ${path} is inside the git work tree ${tree}, and git does not ignore it: a commit there would take the copy. Pass --to a folder outside every git work tree, or one git ignores.`);
    const refused = claimStageFolder(path, { project_id: source.projectId!, slug });
    if (refused) return refuse(refused);
    // Through a link, stage copies the folder the link leads to.
    const linked = linkedFolderNote(source);
    if (linked) process.stderr.write(linked);
    // The project folder is shared: the copy checks again what it reads (apps-source.ts).
    const links = copyProjectFolderApp(source.mount!, source.drivePath!, source.real!, path, notStaged);
    if (links.length) process.stderr.write(`note: ${links.length} symlink(s) point out of the App's folder and were not copied: ${terminalSafe(links.join(', '))}\n`);
  } else if (source.location === 'config') {
    process.stderr.write(configNote(source.path));
  }
  if (json) emitJson({ slug, source: source.path, path, location: source.location === 'drive' ? 'scratch' : source.location });
  else process.stdout.write(`${path}\n`);
  return 0;
}
