/**
 * The git store behind the config seams. A version id is a commit sha: the
 * store checks its format (40 lowercase hex) and nothing more, so it does not
 * check that the commit is on the default branch. Every method delegates to
 * the existing git function, unchanged. Apart from resolving git auth lazily
 * (the same `withProjectGitAuth` a call site runs today) and
 * `gitCommitFiles` (the write path's read of its base), this file adds no
 * git call and no SQL.
 */
import { manifestCandidatePaths, parseManifestText } from '@kortix/manifest-schema';
import { isRepoFileNotFoundError, listRepoDirectory, listRepoFiles, prefetchRepoFiles, readManifestFromRepo, readRepoFile, readRepoFileBytes, resolveCommitSha } from '../git';
import { resolveCommitShaAt } from '../git/commits';
import { GitFileRevisionConflictError, commitMultipleFilesToBranch } from '../git/commit-writer';
import { normalizeTreePath, refreshMirror } from '../git/mirror';
import type { GitBackedProject } from '../git/types';
import { withProjectGitAuth } from '../lib/git';
import type { ProjectRow } from '../lib/serializers';
import { readManifest } from '../manifest-io';
import {
  ConfigPathInvalidError,
  ConfigVersionInvalidError,
  GIT_VERSION_ID,
  type ConfigRefReader,
  type ConfigSource,
  type ConfigWrite,
  type ConfigWriteResult,
  type ConfigWriter,
} from './types';

/**
 * What a call site passes to the factories:
 * - a `ProjectRow` without git auth: the store runs `withProjectGitAuth` on
 *   its first method call and keeps the credential for its lifetime;
 * - a `ProjectRow` with git auth (the `withProjectGitAuth` result), or any
 *   `GitBackedProject`: used as is, no second auth round.
 *
 * A write needs a credential on the project. A bare `GitBackedProject` with no
 * token reads (a read recovers through `ensureMirrorAccess`), but its push
 * fails with the git auth error. Pass a row or an authed project to a writer.
 *
 * Make a store instance for one request: it keeps its resolved credential,
 * and an installation token expires.
 */
export type ConfigStoreProject = ProjectRow | GitBackedProject;

export type AuthResolver = (row: ProjectRow) => Promise<GitBackedProject>;

/** A row is a `ProjectRow` (not a bare `GitBackedProject`) when it carries `accountId`. */
function isProjectRow(project: ConfigStoreProject): project is ProjectRow {
  return 'accountId' in project;
}

/** Same rule as the call sites that skip a second auth round today (`trigger-manifest.ts`). */
function hasResolvedGitAuth(project: ProjectRow): boolean {
  return 'gitAuthToken' in project || 'gitAuthHeaders' in project;
}

/**
 * The authed git project, resolved on first use and then shared by every
 * method. A failed resolution is not kept: the next call resolves again.
 */
export function lazyGitProject(project: ConfigStoreProject, resolveAuth: AuthResolver): () => Promise<GitBackedProject> {
  if (!isProjectRow(project) || hasResolvedGitAuth(project)) {
    const ready = Promise.resolve<GitBackedProject>(project);
    return () => ready;
  }
  let pending: Promise<GitBackedProject> | undefined;
  return () => {
    pending ??= resolveAuth(project).catch((err: unknown) => {
      pending = undefined;
      throw err;
    });
    return pending;
  };
}

/** A git version id is a full commit sha ({@link GIT_VERSION_ID}). */
function versionAt(at: string | undefined): string | undefined {
  if (at === undefined) return undefined;
  if (!GIT_VERSION_ID.test(at)) throw new ConfigVersionInvalidError(at, 'a git store version is a full 40-hex commit sha');
  return at;
}

/** `readManifestAt` has no head default: a missing `at` is refused, never read at the head. */
function requiredVersion(at: string | undefined): string {
  if (at === undefined) throw new ConfigVersionInvalidError('', 'readManifestAt needs a version');
  return versionAt(at)!;
}

/**
 * Every path of a change must name one file. The git writer drops a path that
 * normalizes to nothing and would save the rest, so the seam refuses the
 * whole change first.
 */
function assertChangePaths(write: ConfigWrite): void {
  for (const path of [...write.files.map((file) => file.path), ...write.removes]) {
    let normalized: string | null;
    try {
      normalized = normalizeTreePath(path);
    } catch {
      normalized = null;
    }
    if (normalized === null) throw new ConfigPathInvalidError(path);
  }
}

/**
 * What a manifest says about `config_validator`: `declared` when it parses
 * and has the key; `unreadable` when it does not parse and the word appears
 * anywhere in its text (it may declare one: fail closed); null otherwise.
 */
export type ManifestValidator = 'declared' | 'unreadable' | null;

/**
 * What the manifests at `ref` say about `config_validator`
 * ({@link ManifestValidator}). Every file a reader could take as the manifest
 * is read: the workspace's `manifestCandidatePaths(manifestPath)` and the
 * root `kortix.yaml` / `kortix.yml` (a `manifest_path` naming a missing file
 * must not hide the root one). `declared` from any file wins over
 * `unreadable` from another. A read that fails for another reason than a
 * missing file throws. The config git export (`config-git-export/`) checks
 * the default branch with it.
 */
export async function gitManifestValidator(project: GitBackedProject, manifestPath: string | null, ref: string): Promise<ManifestValidator> {
  const paths = [...new Set([...manifestCandidatePaths(manifestPath), 'kortix.yaml', 'kortix.yml'])];
  let found: ManifestValidator = null;
  for (const path of paths) {
    let text: string;
    try {
      if (!normalizeTreePath(path)) continue;
      text = await readRepoFile(project, path, ref);
    } catch (err) {
      // Absent, or a path no file can have (`manifest_path` with `..`): it declares nothing.
      if (isRepoFileNotFoundError(err) || (err instanceof Error && err.message === 'Invalid path')) continue;
      throw err;
    }
    const said = manifestTextValidator(text);
    if (said === 'declared') return said;
    found ??= said;
  }
  return found;
}

/** One manifest file's text: what it says about `config_validator` ({@link ManifestValidator}). */
export function manifestTextValidator(text: string): ManifestValidator {
  let raw: unknown;
  try {
    raw = parseManifestText(text);
  } catch {
    return text.includes('config_validator') ? 'unreadable' : null;
  }
  const declared = raw !== null && typeof raw === 'object' && !Array.isArray(raw) && (raw as Record<string, unknown>).config_validator !== undefined;
  return declared ? 'declared' : null;
}

/** Git refuses an author name with no usable character (`' '`, `'.'`): `commit-tree` exits 128. */
const NAMED = /[\p{L}\p{N}]/u;
export function gitAuthorName(label: string): string {
  return NAMED.test(label) ? label : 'Kortix';
}

export function gitConfigSource(project: ConfigStoreProject, resolveAuth: AuthResolver = withProjectGitAuth): ConfigSource {
  const git = lazyGitProject(project, resolveAuth);
  return {
    head: async () => resolveCommitSha(await git()),
    prefetchFiles: async (paths, opts) => {
      const at = versionAt(opts?.at);
      await prefetchRepoFiles(await git(), paths, at);
    },
    readFile: async (path, opts) => {
      const at = versionAt(opts?.at);
      return readRepoFile(await git(), path, at);
    },
    readFileBytes: async (path, opts) => {
      const at = versionAt(opts?.at);
      const bytes = await readRepoFileBytes(await git(), path, at);
      // A plain Uint8Array over the same memory, as the volume store returns.
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    },
    readTree: async (opts) => {
      const at = versionAt(opts?.at);
      return listRepoFiles(await git(), at, opts?.prefix);
    },
    readManifest: async (opts) => readManifest(await git(), opts),
    readManifestAt: async (at, opts) => {
      const version = requiredVersion(at);
      const authed = await git();
      return readManifestFromRepo(authed, manifestCandidatePaths(authed.manifestPath), version, opts);
    },
  };
}

/**
 * The git reads at `ref` (a branch or a commit; undefined: the default
 * branch), each the git function its caller ran before, with the same `ref`:
 * a workspace git serves runs the same git processes.
 */
export function gitRefReader(
  project: ConfigStoreProject,
  ref: string | undefined,
  resolveAuth: AuthResolver = withProjectGitAuth,
): ConfigRefReader {
  const git = lazyGitProject(project, resolveAuth);
  return {
    store: 'git',
    version: ref,
    readFile: async (path) => readRepoFile(await git(), path, ref),
    readFileBytes: async (path) => {
      const bytes = await readRepoFileBytes(await git(), path, ref);
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    },
    listFiles: async (prefix) => listRepoFiles(await git(), ref, prefix),
    listFolder: async (path, opts) => (await listRepoDirectory(await git(), ref, path, opts)).entries,
    prefetchFiles: async (paths) => prefetchRepoFiles(await git(), paths, ref),
    readManifestFile: async (opts) => {
      const authed = await git();
      return readManifestFromRepo(authed, manifestCandidatePaths(authed.manifestPath), ref, opts);
    },
    readServedManifest: async (opts) => readManifest(await git(), opts),
    gitProject: git,
  };
}

/**
 * The file paths of commit `at` of the repo (one `ls-tree`), or null when
 * `at` names no commit of it. A commit the mirror does not hold yet is looked
 * for again after one forced fetch. A fetch that fails throws.
 */
export async function gitCommitFiles(project: GitBackedProject, at: string): Promise<string[] | null> {
  const sha = versionAt(at)!;
  const isCommit = async (force: boolean) => (await resolveCommitShaAt(await refreshMirror(project, force), sha).catch(() => null)) === sha;
  if (!(await isCommit(false)) && !(await isCommit(true))) return null;
  return (await listRepoFiles(project, sha)).map((entry) => entry.path);
}

export function gitConfigWriter(project: ConfigStoreProject, resolveAuth: AuthResolver = withProjectGitAuth): ConfigWriter {
  const git = lazyGitProject(project, resolveAuth);
  return {
    async applyChange(write: ConfigWrite): Promise<ConfigWriteResult> {
      const base = versionAt(write.base);
      assertChangePaths(write);
      let commitSha: string;
      try {
        ({ commitSha } = await commitMultipleFilesToBranch(await git(), {
          files: write.files,
          deletes: write.removes,
          message: write.message,
          authorName: gitAuthorName(write.author.label),
          ...(base === undefined ? {} : { expectedCommit: base }),
        }));
      } catch (err) {
        if (err instanceof GitFileRevisionConflictError) return { status: 'head_moved' };
        throw err;
      }
      return {
        status: 'applied',
        version: { id: commitSha, author: write.author, message: write.message, created_at: new Date().toISOString() },
      };
    },
  };
}
