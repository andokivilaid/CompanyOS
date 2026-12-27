import {
  closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, readSync, realpathSync,
  statSync, symlinkSync, unlinkSync, writeSync, type Stats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { expectRelativePathOrAbsent, type ManifestIssue } from '@kortix/manifest-schema';
import { PROJECT_FOLDER_APPS_DIR, PROJECT_FOLDER_DIR, PROJECT_FOLDER_MEMORY_DIR } from '@kortix/shared';
import { getSessionDrives, type KortixProject, type SessionDrives } from '@kortix/sdk';

import { kortixFromAuth, withKortixScope } from '../api/sdk.ts';
import { sandboxEnvValue } from '../api/sandbox-env.ts';
import { resolveProjectContext } from '../command-helpers.ts';
import { hasTerminalControl, terminalSafe } from '../token-denial.ts';
import type { ContextOptions } from './apps-deploy.ts';
import { oneTreeOn } from './apps-tree.ts';

// Where an App's source lives (Config Volume Plan P6.3).
//
// A workspace keeps the files of its repository that are not config in the
// project folder of its Files (`/Project`, `PROJECT_FOLDER_DIR`) once the
// folder is live. The rule is the API's (`projectFolderLive` in
// apps/api/src/drives/project-folder.ts), and it has two inputs:
//
//   1. the workspace's flag `config_volume` is on (`experimental.config_volume`
//      of the project the SDK reads), AND
//   2. the project folder import made the folder (`metadata.project_folder.made_at`).
//
// Only then does the CLI read the session's mount at `/Project` (a box mounts
// it at `/drives/project`). Before the import, a root folder named Project
// that a person shared mounts at the same path: it is not the project folder,
// and the checkout's `apps/<slug>/` is the source. Live with no mount
// (`skipped` as too_large, unavailable, region or moving, or not listed) is an
// error, never a read of the checkout: the checkout holds only the copy from
// the import commit.
//
// With the flag `config_one_tree` on, neither is read: the session's workspace
// files hold `apps/<slug>`, and the "checkout" below is that folder
// (apps-tree.ts).
//
// `kortix.yaml` keeps `path: apps/<name>` in both cases: the path is the App's
// place in the workspace, and the rule maps it to the folder that holds the
// bytes. A config path is never in the project folder.

// The import's rules, copied: keep them in step with `projectFolderPath` in
// apps/api/src/projects/config-volume/project-folder-import.ts (where a file of
// the commit lands) and with `configPathClass` in
// apps/api/src/projects/config-source/config-paths.ts (the files the config
// volume holds, which the import leaves off the Drive). The CLI copies the
// convention folders. The manifest names and the root AGENTS.md and CLAUDE.md
// are config too, but an App's path is a folder or an archive, never one of
// them. The `reference` and `closure` classes need the API's readers.
// apps-source.test.ts pins the table.

/** `CONFIG_FOLDERS` of config-paths.ts. */
const CONFIG_FOLDERS = ['agents/', 'skills/', 'workflows/', 'tools/', 'evals/', 'prompts/', 'commands/', 'connectors/', 'triggers/', 'harnesses/opencode/', '.kortix/opencode/'];

/** Where the import puts the file at the repository path `path`, or null: the file is config. */
function importedFilePath(path: string): string | null {
  if (CONFIG_FOLDERS.some((folder) => path.startsWith(folder))) return null;
  const [first, ...rest] = path.split('/');
  if (first === 'memory' && rest.length >= 1) return `${PROJECT_FOLDER_DIR}/${PROJECT_FOLDER_MEMORY_DIR}/${rest.join('/')}`;
  // A file directly in `apps/` is no App's: it keeps its path.
  if (first === 'apps' && rest.length >= 2) return `${PROJECT_FOLDER_DIR}/${PROJECT_FOLDER_APPS_DIR}/${rest.join('/')}`;
  return `${PROJECT_FOLDER_DIR}/${path}`;
}

/**
 * The local copy of the repository file `repoRelative` in this session's mount
 * of the project folder, or null: the path is config, leaves the repository,
 * or no mount of `folder` holds it. Links resolve inside the mount only.
 */
export function projectFolderLocalFile(folder: ProjectFolderMount, repoRelative: string): { drivePath: string; path: string } | null {
  const relative = posix.normalize(repoRelative).replace(/^\.\/+/, '');
  if (relative === '.' || relative === '' || relative === '..' || relative.startsWith('../') || relative.startsWith('/')) return null;
  const drivePath = importedFilePath(relative);
  const mount = drivePath ? folder.parts.find((part) => within(drivePath, part.subdir)) : undefined;
  if (!drivePath || !mount) return null;
  const path = posix.join(mount.mountPath, drivePath.slice(mount.subdir.length));
  return inside(realPath(mount.mountPath), realPath(path)) ? { drivePath, path } : null;
}

/**
 * Where the project folder holds an App's `path`: a folder, or an archive
 * (`.tar.gz`, `.tgz`; the deploy takes nothing else). A folder is where the
 * import puts the files in it. Null when the path is config: it stays in the
 * checkout and on the config volume. Throws for the whole repository, for a
 * path outside it, and for `apps` itself: the import splits that folder (each
 * `apps/<x>/` to `/Project/Apps/<x>`, a file directly in it to
 * `/Project/apps`), so it is no one folder of the project folder.
 */
export function projectFolderPath(repoRelative: string): string | null {
  const relative = posix.normalize(repoRelative).replace(/\/+$/, '');
  if (relative === '.' || relative === '') throw new Error(`The path "${repoRelative}" is the whole repository. The project folder holds only the files that are not config: name the App's own folder.`);
  if (relative === '..' || relative.startsWith('../') || relative.startsWith('/')) throw new Error(`The path "${repoRelative}" is outside the repository.`);
  // Any case: `Apps` lands on `/Project/Apps` too, and a Mac's disk ignores case.
  if (relative.toLowerCase() === 'apps') throw new Error(`The path "${repoRelative}" is the folder of every App, not one App. Name the App's own folder (apps/<slug>).`);
  if (/\.(?:tar\.gz|tgz)$/i.test(relative)) return importedFilePath(relative);
  const file = importedFilePath(`${relative}/file`);
  return file === null ? null : posix.dirname(file);
}

/** One mount of this session's box: the project folder, or a folder in it. */
export interface ProjectFolderPart {
  /** The path in Files that the mount shows: `/Project`, or a folder in it. */
  subdir: string;
  mountPath: string;
  readOnly: boolean;
}

/**
 * The project folder as this session's box mounts it, and the workspace it
 * belongs to. With Drive-style access (decision AD98) a box mounts the project
 * folder at its own level, and each folder of it shared with the agent at a
 * higher level on its own mount: `/Project` read-only and `/Project/Apps/<slug>`
 * read-write, or only `/Project/Apps/<slug>`. Each mount shows the same files.
 */
export interface ProjectFolderMount {
  projectId: string;
  /** Every mount of the project folder or of a folder in it, the deepest first. */
  parts: ProjectFolderPart[];
}

const within = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);

/**
 * The mount that holds `drivePath` (a path in the project folder): the deepest
 * one, so a folder shared at write is used through its read-write mount. An
 * error when no mount holds it: the agent may not read that folder.
 */
export function projectFolderPart(folder: ProjectFolderMount, drivePath: string): ProjectFolderPart {
  const part = folder.parts.find((mount) => within(drivePath, mount.subdir));
  if (part) return part;
  const mounted = folder.parts.map((mount) => `${mount.subdir} at ${mount.mountPath}`).join(', ');
  throw new Error(terminalSafe(`${drivePath} is in no folder this session mounts: of the project folder it mounts only ${mounted}. A person who manages ${drivePath} can share it with the agent (kortix drive share ${drivePath} --agent <name> --level write): a running session then mounts it.`));
}

/** The mount of `folder` that holds the local `path`, by real path, or null. */
export function projectFolderMountOf(folder: ProjectFolderMount, path: string): string | null {
  const real = realPath(path);
  return folder.parts.find((mount) => inside(realPath(mount.mountPath), real))?.mountPath ?? null;
}

/**
 * Where an App's files are. `drive`: in the project folder mount. `checkout`:
 * in the checkout. `config`: in the checkout although the project folder is
 * live, because the path is config.
 */
export interface SourceFolder {
  /** The folder the App path names. A link there leads to another folder: `drivePath` and `real` name that one. */
  path: string;
  location: 'drive' | 'checkout' | 'config';
  /**
   * For `drive`: the path in the project folder (`/Project/Apps/<slug>`) of
   * the folder whose files are used. When the named folder is a link inside
   * the project folder, the folder it leads to.
   */
  drivePath?: string;
  /** The real path that {@link sourceFolder} checked: {@link copyProjectFolderApp} reads only that folder. */
  real?: string;
  /** For `drive`: the mount that holds the folder ({@link projectFolderPart}). */
  mount?: ProjectFolderPart;
}

/**
 * Why the folder at `relative` (in its root, `/`-separated) is not one App's
 * folder, or null. `root` names the root: the whole repository or the whole
 * project folder.
 */
function notOneApp(relative: string, root: string): string | null {
  if (relative === '' || relative === '.') return `is ${root}, not one App's folder`;
  // Any case: the import puts `Apps` and `apps/<slug>` in the same Drive folder, and a Mac's disk ignores case.
  const lower = relative.toLowerCase();
  if (lower === 'apps') return "is the folder of every App, not one App's folder";
  if (lower === 'memory') return "is the memory folder, not one App's folder";
  // The deploy archive leaves these out inside an App's folder (apps-deploy.ts archiveAppDirectory): a path through one would upload it.
  const tree = relative.split('/').find((part) => /^(?:\.git|\.kortix|node_modules|\.env.*)$/i.test(part));
  return tree ? `names ${tree}, which no App uploads` : null;
}

/**
 * Where the files at `repoRelative` are, with the project folder `folder`
 * mounted (null: the checkout at `repoRoot` holds them). The path comes from
 * kortix.yaml, which any member who commits may write, and a teammate's
 * deploy uploads the folder it names: the path is one App's folder (not the
 * whole repository, the folder of every App, the memory folder or a file or
 * folder that no App uploads: {@link notOneApp}), and the folder stays inside
 * its root (the checkout, or the project folder), by name and by real path.
 * The project folder is shared,
 * so a folder in it is read only through {@link copyProjectFolderApp}, which
 * checks again what it reads.
 */
export function sourceFolder(repoRoot: string, repoRelative: unknown, folder: ProjectFolderMount | null): SourceFolder {
  // The rule `kortix validate` applies to an App path: a string, relative to the repository, no `..` segment.
  const issues: ManifestIssue[] = [];
  expectRelativePathOrAbsent(repoRelative, 'path', issues);
  // A value that is not a string is not printed: JSON keeps C1 and text-direction characters.
  if (typeof repoRelative !== 'string') throw new Error(`The App path in kortix.yaml must be a string path. Name the App's own folder in the repository (apps/<slug>).`);
  // The commands print the folder for `$(…)`.
  if (hasTerminalControl(repoRelative)) {
    // JSON shows a C0 character as `\u001b`; terminalSafe replaces what JSON leaves (C1, text direction).
    throw new Error(`The App path ${terminalSafe(JSON.stringify(repoRelative))} in kortix.yaml holds a control character. Name a folder without one.`);
  }
  if (issues[0]) throw new Error(terminalSafe(`The App path ${JSON.stringify(repoRelative)} in kortix.yaml ${issues[0].message} Name the App's own folder in the repository (apps/<slug>).`));
  // `.` is the checkout of whoever deploys, untracked files included; `.git` is that person's history.
  const named = notOneApp(posix.normalize(repoRelative.trim()).replace(/\/+$/, ''), 'the whole repository');
  if (named) throw new Error(terminalSafe(`The App path ${JSON.stringify(repoRelative)} in kortix.yaml ${named}. Name the App's own folder (apps/<slug>).`));
  const found = locateSourceFolder(repoRoot, repoRelative, folder);
  const mount = found.mount;
  // A link in the checkout (committed) or in the project folder (made in Files) can still lead out.
  const real = realPath(found.path);
  const root = realPath(mount ? mount.mountPath : repoRoot);
  if (!inside(root, real)) {
    throw new Error(terminalSafe(mount
      ? `The App folder ${found.path} leads out of ${mount.subdir === PROJECT_FOLDER_DIR ? 'the project folder' : `${mount.subdir}, the folder this session mounts at ${mount.mountPath},`} through a link, to ${real}. Replace the link with the App's own folder.`
      : `The App path ${JSON.stringify(repoRelative)} in kortix.yaml leads out of the repository through a link, to ${real}. Name a folder inside the repository.`));
  }
  // The same rule for the folder a link leads to, by its path in the project folder.
  const inRoot = relative(root, real).split(sep).join('/');
  const inTree = mount ? posix.join(mount.subdir, inRoot).slice(PROJECT_FOLDER_DIR.length + 1) : inRoot;
  const reached = notOneApp(inTree, mount ? 'the whole project folder' : 'the whole repository');
  if (reached) throw new Error(terminalSafe(`The App path ${JSON.stringify(repoRelative)} in kortix.yaml leads through a link to ${real}: it ${reached}. Name the App's own folder (apps/<slug>).`));
  // The commands print the folder a link leads to, and a deploy records it (drive:<path>).
  if (hasTerminalControl(inTree)) throw new Error(terminalSafe(`The App path ${JSON.stringify(repoRelative)} in kortix.yaml leads through a link to ${JSON.stringify(real)}, whose name holds a control character. Name a folder without one.`));
  // The files used are the real folder's: a deploy records it, and the copy walks to it by name.
  return mount ? { ...found, drivePath: `${PROJECT_FOLDER_DIR}/${inTree}`, real } : { ...found, real };
}

/** For a `drive` source: the folder whose files are used. When the named folder is a link, the folder it leads to. */
export function usedFolder(source: SourceFolder): string {
  return posix.join(source.mount!.mountPath, source.drivePath!.slice(source.mount!.subdir.length));
}

/** For a `drive` source whose named folder is a link to another folder of the project folder: a note that names the folder whose files are used. Null otherwise. */
export function linkedFolderNote(source: SourceFolder): string | null {
  if (source.location !== 'drive' || !source.drivePath) return null;
  const used = usedFolder(source);
  return used === source.path ? null : `${terminalSafe(`note: ${source.path} is a link to ${used}, whose files are used`)}\n`;
}

function locateSourceFolder(repoRoot: string, repoRelative: string, folder: ProjectFolderMount | null): SourceFolder {
  if (!folder) return { path: resolve(repoRoot, repoRelative), location: 'checkout' };
  const drivePath = projectFolderPath(repoRelative);
  if (drivePath === null) return { path: resolve(repoRoot, repoRelative), location: 'config' };
  const mount = projectFolderPart(folder, drivePath);
  return { path: posix.join(mount.mountPath, drivePath.slice(mount.subdir.length)), location: 'drive', drivePath, mount };
}

/** `path` with every link resolved. A part that does not exist yet keeps its name, under the real path of the nearest folder that does. */
function realPath(path: string): string {
  const missing: string[] = [];
  for (let at = resolve(path); ; at = dirname(at)) {
    try {
      return join(realpathSync(at), ...missing);
    } catch {
      if (dirname(at) === at) return resolve(path);
      missing.unshift(basename(at));
    }
  }
}

const inside = (root: string, path: string) => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/**
 * Copy the App source at `drivePath` (`/Project/Apps/<slug>`) of the project
 * folder `folder` to `to`: a folder's files, or an archive file as it is.
 * Returns the links inside the App folder that were left out.
 *
 * The project folder is shared: a member can put a link in place of any folder
 * in it at any time, also after {@link sourceFolder} checked it. So the copy
 * checks what it reads while it reads it. It enters each folder with chdir,
 * which holds on to that folder: a relative name then reads in it, wherever
 * the folder's path leads later. A folder on the way to the App must be inside
 * the project folder (`process.cwd()` after chdir is its real path), and the
 * App folder (or archive) must be `checked`, the real path that
 * {@link sourceFolder} checked. Inside the App, a folder must be the one that
 * lstat listed (device and inode), and a file is opened with O_NOFOLLOW and
 * must be a plain file. Anything else stops the copy. A link inside the App
 * keeps its text when it stays in the copy, else it is left out: a build could
 * write through it. Its text alone can look inside while it leads out through
 * another link (`d/up -> ..`, `d/out -> up/../..`), so after the copy each
 * link is followed in the copy, and one that leads out is left out too.
 *
 * `skip` names the files and folders not copied, at every depth. The copy is
 * synchronous from the first chdir to the last, so no other code runs while
 * the process is in another folder.
 */
export function copyProjectFolderApp(mount: ProjectFolderPart, drivePath: string, checked: string, to: string, skip: (name: string) => boolean): string[] {
  const parts = drivePath.slice(mount.subdir.length).split('/').filter(Boolean);
  const appFolder = posix.join(mount.mountPath, ...parts);
  // A link put in place of the App folder (or a folder on the way) after the check can lead to another folder of the project folder.
  const notChecked = (now: string) => new Error(`The App folder ${appFolder} changed after the check: it now leads to ${now}. Run the command again.`);
  const back = process.cwd();
  const left: string[] = [];
  try {
    process.chdir(mount.mountPath);
    const root = process.cwd();
    for (const [index, name] of parts.entries()) {
      // An archive: the deploy uploads the file as it is.
      if (index === parts.length - 1 && lstatSync(name).isFile()) {
        if (join(process.cwd(), name) !== checked) throw notChecked(join(process.cwd(), name));
        copyFile(name, to, name);
        return left;
      }
      process.chdir(name);
      const here = process.cwd();
      if (!inside(root, here)) throw new Error(`The App folder ${appFolder} leads out of the project folder through a link, to ${here}. Replace the link with the App's own folder.`);
    }
    const from = process.cwd();
    if (from !== checked) throw notChecked(from);
    const target = realPath(to);
    if (inside(from, target) || inside(target, from)) throw new Error(`The copy ${target} and the App folder ${from} overlap. Copy to another folder.`);
    const links: string[] = [];
    copyTree(to, to, '', skip, left, links);
    dropLinksOut(to, links, left);
    return left;
  } catch (error) {
    throw new Error(terminalSafe(message(error)));
  } finally {
    process.chdir(back);
  }
}

/**
 * Create the file `name` with `content` in the App folder `checked`, the real
 * path that {@link sourceFolder} checked below `root` (the project folder
 * mount, or the checkout), and the folders on the way that do not exist.
 * Returns false when the file exists: it is the user's, and it is kept.
 *
 * A member can put a link in place of a folder of the project folder at any
 * time, also after the check. So the create walks from `root` to `checked`
 * with chdir, one folder at a time (mkdir never follows a link), and each
 * folder it enters must be the folder on the way to `checked` at that depth,
 * by real path. A link put in place of a folder on the way gets no folder and
 * no file where it leads: not in another folder, and not in a folder above.
 * The file is opened with O_CREAT, O_EXCL and O_NOFOLLOW: an existing file or
 * link is never written through. A file that fails part way (a full disk, a
 * size limit) is removed, but only while its name still names the file this call made: the next launch writes it in full.
 */
export function createAppFile(root: string, checked: string, name: string, content: string): boolean {
  const back = process.cwd();
  try {
    process.chdir(root);
    const top = process.cwd();
    let expected = top;
    for (const part of relative(top, checked).split(sep).filter(Boolean)) {
      try {
        mkdirSync(part);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      process.chdir(part);
      expected = join(expected, part);
      const here = process.cwd();
      if (!inside(top, here)) throw new Error(`The App folder ${checked} leads out of ${top} through a link, to ${here}. Replace the link with the App's own folder.`);
      if (here !== expected) throw new Error(`The App folder ${checked} changed after the check: it now leads to ${here}. Run the command again.`);
    }
    let file: number;
    try {
      file = openSync(name, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o666);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
    try {
      const bytes = Buffer.from(content);
      // write(2) may take fewer bytes than it is given.
      for (let written = 0; written < bytes.length; ) written += writeSync(file, bytes, written, bytes.length - written);
    } catch (error) {
      removeOwnFile(file, name);
      throw new Error(`Writing ${join(checked, name)} failed: ${message(error)}`);
    } finally {
      closeSync(file);
    }
    return true;
  } catch (error) {
    throw new Error(terminalSafe(message(error)));
  } finally {
    process.chdir(back);
  }
}

const sameNode = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;

/**
 * Remove `name` (in the folder the process holds) only while it still names
 * the file open as `file`, the one this call made with O_EXCL: another member
 * can rename the half file away and put another file at `name`, and that file
 * is theirs. A failed remove does not replace the write error the caller reports.
 */
function removeOwnFile(file: number, name: string): void {
  try {
    if (sameNode(fstatSync(file), lstatSync(name))) unlinkSync(name);
  } catch {
    // The file is gone or moved: nothing of this call is at the name.
  }
}

const changed = (path: string) => new Error(`${path} in the App folder changed while it was copied: a folder or file was replaced. Run the command again.`);

/**
 * Copy the folder the process is in to `to`. `copyRoot` is the top of the
 * copy, `path` the folder's place in the App. A link whose text leads out of
 * the copy goes to `left`; each link made goes to `links`.
 */
function copyTree(copyRoot: string, to: string, path: string, skip: (name: string) => boolean, left: string[], links: string[]): void {
  mkdirSync(to, { recursive: true });
  const self = statSync('.');
  for (const name of readdirSync('.')) {
    if (skip(name)) continue;
    const entry = lstatSync(name);
    const dest = join(to, name);
    const at = path ? `${path}/${name}` : name;
    if (entry.isSymbolicLink()) {
      const link = readlinkSync(name);
      if (!isAbsolute(link) && inside(copyRoot, resolve(to, link))) {
        symlinkSync(link, dest);
        links.push(at);
      } else left.push(at);
    } else if (entry.isDirectory()) {
      process.chdir(name);
      if (!sameNode(statSync('.'), entry)) throw changed(at);
      copyTree(copyRoot, dest, at, skip, left, links);
      process.chdir('..');
      if (!sameNode(statSync('.'), self)) throw changed(path || '.');
    } else if (entry.isFile()) {
      copyFile(name, dest, at);
    }
    // A socket, a pipe or a device is no App source.
  }
}

/**
 * Where the link `link` leads: its text part by part from the link's folder,
 * as the kernel takes it. A link on the way is followed; a part that is not
 * there counts by its name (a build can make it). Null after 40 links, the
 * kernel's limit (ELOOP).
 */
function linkTarget(link: string, hops = { left: 40 }): string | null {
  if (--hops.left < 0) return null;
  let text: string;
  try {
    text = readlinkSync(link);
  } catch {
    return null;
  }
  let at = isAbsolute(text) ? sep : dirname(link);
  for (const part of text.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      at = dirname(at);
      continue;
    }
    const next = join(at, part);
    let isLink = false;
    try {
      isLink = lstatSync(next).isSymbolicLink();
    } catch {
      // Not there: it counts by its name.
    }
    if (!isLink) {
      at = next;
      continue;
    }
    const reached = linkTarget(next, hops);
    if (reached === null) return null;
    at = reached;
  }
  return at;
}

/**
 * Remove from the copy at `copyRoot` each link of `links` (paths in the App)
 * that leads out of the copy through another link, and add it to `left`.
 * Every link is followed with all links in place; after a removal the rest
 * are followed again, until none leads out. The copy is this process's own,
 * so nothing changes it meanwhile.
 */
function dropLinksOut(copyRoot: string, links: string[], left: string[]): void {
  const root = realpathSync(copyRoot);
  for (let kept = links; ; ) {
    const out = kept.filter((at) => {
      const reached = linkTarget(join(root, at));
      return reached === null || !inside(root, reached);
    });
    if (out.length === 0) return;
    for (const at of out) unlinkSync(join(root, at));
    left.push(...out);
    kept = kept.filter((at) => !out.includes(at));
  }
}

/** Copy the plain file `name` in the folder the process is in to `dest`, a new file. */
function copyFile(name: string, dest: string, at: string): void {
  let source: number;
  try {
    source = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw changed(at);
    throw error;
  }
  try {
    const stat = fstatSync(source);
    if (!stat.isFile()) throw changed(at);
    const target = openSync(dest, 'wx', 0o600);
    try {
      const buffer = Buffer.allocUnsafe(Math.max(1, Math.min(stat.size, 1 << 20)));
      for (let read = readSync(source, buffer); read > 0; read = readSync(source, buffer)) {
        // write(2) may take fewer bytes than it is given.
        for (let written = 0; written < read; ) written += writeSync(target, buffer, written, read - written);
      }
      fchmodSync(target, stat.mode & 0o777);
    } finally {
      closeSync(target);
    }
  } finally {
    closeSync(source);
  }
}

/** `metadata.project_folder`, which the import writes (`PROJECT_FOLDER_METADATA_KEY` in apps/api/src/drives/project-folder.ts). */
function importRecord(project: Pick<KortixProject, 'metadata'>): { made_at?: unknown; git_sha?: unknown } | undefined {
  return project.metadata?.project_folder as { made_at?: unknown; git_sha?: unknown } | undefined;
}

/** The project folder is live: the flag `config_volume` is on, the import made the folder, and the repository's files are not one tree (apps-tree.ts). */
export function projectFolderLive(project: Pick<KortixProject, 'experimental' | 'metadata'>): boolean {
  return !oneTreeOn(project) && project.experimental?.config_volume === true && typeof importRecord(project)?.made_at === 'string';
}

/** The commit the import copied into the project folder, or null. */
export function projectFolderImportSha(project: Pick<KortixProject, 'metadata'>): string | null {
  const sha = importRecord(project)?.git_sha;
  return typeof sha === 'string' ? sha : null;
}

/** Why the live project folder is not in the session's mounts, and what to do. Never says to use the checkout. */
export function projectFolderMissing(session: Pick<SessionDrives, 'skipped'>): Error {
  const entry = session.skipped?.find((folder) => folder.name === PROJECT_FOLDER_DIR);
  const never = 'The checkout holds only the copy from the import commit and is never read for App source.';
  const reasons: Record<string, string> = {
    too_large: 'is larger than a folder mount allows. Move large files out of it (node_modules and build output first), then start a new session.',
    unavailable: 'is not mounted yet: File storage could not mount it when the session started. It mounts when storage can; start a new session if it does not.',
    region: 'is not mounted: this session runs in another region than the workspace’s files. Start a new session.',
    moving: 'is not mounted: the workspace’s files were moving to another region when the session started. Start a new session.',
  };
  if (entry) {
    const reason = entry.reason ?? 'absent';
    return new Error(`The project folder ${PROJECT_FOLDER_DIR} (${reason}) ${reasons[reason] ?? 'did not fit in the session’s mount slots. Start a new session, or ask a workspace admin to free a slot.'} ${never}`);
  }
  return new Error(`The project folder ${PROJECT_FOLDER_DIR} is live in this workspace, but this session does not mount it and lists it nowhere as skipped. Either the session started before the import made the folder, or the session has no access to the project folder (its agent may not read it, and no folder of it is shared with the agent), or this Kortix instance mounts no folders in sessions. Start a new session; if the folder is still missing, ask a workspace admin for access. ${never}`);
}

/** The session id and workspace id of the box this CLI runs in; null outside a box. */
function boxIdentity(): { sessionId: string; projectId: string } | null {
  const sessionId = process.env.KORTIX_SESSION_ID?.trim();
  const projectId = sandboxEnvValue('KORTIX_PROJECT_ID')?.trim();
  return sessionId && projectId ? { sessionId, projectId } : null;
}

type Target = {
  auth: Parameters<typeof withKortixScope>[0];
  projectId: string;
  /** The project, when the caller already read it. */
  project?: KortixProject;
  /** The command that asks, for its errors: `kortix apps deploy`. */
  command: string;
};

const mounts = new Map<string, Promise<ProjectFolderMount | null>>();

/**
 * The project folder mount that holds this box's App source, or null when the
 * checkout does. Null with no API call outside a box and for another
 * workspace than the box's own. The project is read first (from
 * `target.project` when the caller holds it): unless the folder is live
 * ({@link projectFolderLive}) the drives route is not read. Live, a missing
 * mount is an error ({@link projectFolderMissing}), and so is a failed read.
 */
export async function resolveProjectFolderMount(target: Target): Promise<ProjectFolderMount | null> {
  const box = boxIdentity();
  if (!box || box.projectId !== target.projectId) return null;
  const key = `${box.projectId}:${box.sessionId}`;
  let pending = mounts.get(key);
  if (!pending) {
    pending = readMount(target, box.sessionId).catch((error: unknown) => {
      mounts.delete(key);
      throw error;
    });
    mounts.set(key, pending);
  }
  return pending;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function readMount(target: Target, sessionId: string): Promise<ProjectFolderMount | null> {
  let project = target.project;
  if (!project) {
    try {
      project = await withKortixScope(target.auth, () => kortixFromAuth(target.auth).project(target.projectId).get());
    } catch (error) {
      throw new Error(`${target.command} could not read workspace ${target.projectId}: its flag config_volume and its project folder decide where App source lives. ${message(error)}`);
    }
  }
  if (!projectFolderLive(project)) return null;
  let session: SessionDrives;
  try {
    session = await withKortixScope(target.auth, () => getSessionDrives(target.projectId, sessionId));
  } catch (error) {
    throw new Error(`${target.command} could not read the folders this session mounts, so the App source folder is unknown: ${message(error)}`);
  }
  const parts = session.drives
    .filter((drive) => typeof drive.subdir === 'string' && within(drive.subdir, PROJECT_FOLDER_DIR))
    .map((drive) => ({ subdir: drive.subdir as string, mountPath: drive.mountPath, readOnly: drive.readOnly }))
    .sort((a, b) => b.subdir.length - a.subdir.length);
  if (!parts.length) throw projectFolderMissing(session);
  return { projectId: target.projectId, parts };
}

/** Like {@link resolveProjectFolderMount}, for a command that has no context yet. `undefined`: the command already printed why it cannot run. */
export async function projectFolderMountFor(options: ContextOptions, command: string): Promise<ProjectFolderMount | null | undefined> {
  if (!boxIdentity()) return null;
  const resolved = await resolveProjectContext(options);
  return resolved ? resolveProjectFolderMount({ ...resolved, command }) : undefined;
}
