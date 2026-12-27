/**
 * What GitHub sync reads from git: who changed a path last and when, file
 * bytes, and the line merge of two copies. The commits it writes are built
 * and pushed by `config-git-export/writer.ts`.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isObjectFetchTooLarge } from '../../shared/over-limit-memo';
import { gitBlob } from '../config-volume/project-folder-import';
import { ensureCommitTrees, ensureRangeTrees, ensureStoreObjects, hostFromRepoUrl, runGitBuffer, runGitCapture } from '../git/mirror';
import { blobSizes } from '../git/object-store';
import type { GitBackedProject } from '../git/types';

/** The branch's newest commit, asked from the remote itself: null when it has none, undefined when it did not answer. */
export async function remoteTip(project: GitBackedProject, branch: string): Promise<string | null | undefined> {
  const asked = await runGitCapture(
    ['ls-remote', '--heads', project.repoUrl, `refs/heads/${branch}`],
    tmpdir(), project.gitAuthToken, undefined, hostFromRepoUrl(project.repoUrl), project.gitAuthHeaders, REMOTE_TIP_MS,
  );
  if (asked.exitCode !== 0) return undefined;
  const sha = asked.stdout.trim().split(/\s+/, 1)[0] ?? '';
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

const REMOTE_TIP_MS = 15_000;

/** Commits the history walk reads at most: past them, a change is GitHub's with the tip's time. */
const WALK_COMMITS = 500;
const WALK_MAX_BYTES = 64 * 1024 * 1024;
/** The bytes one fetch of file contents may bring. */
const FETCH_MAX_BYTES = 256 * 1024 * 1024;
const FETCH_FILES = 500;
/** The largest file whose lines are merged. */
const MERGE_MAX_BYTES = 1024 * 1024;

/** The commit that brought a path's newest change to the branch. */
export interface Landing {
  sha: string;
  at: Date;
  name: string;
  email: string;
  subject: string;
}

const RECORD = /\x01(?=[0-9a-f]{40}\x02)/;

/** `git log -z --name-only` output as each path's newest commit (the log is newest first). */
export function parseLandings(log: string): Map<string, Landing> {
  const out = new Map<string, Landing>();
  for (const record of log.split(RECORD).slice(1)) {
    const end = record.indexOf('\0');
    const [sha, at, name, email, subject] = (end < 0 ? record : record.slice(0, end)).split('\x02');
    if (!sha || !at) continue;
    const landing: Landing = { sha, at: new Date(Number(at) * 1000), name: name ?? '', email: email ?? '', subject: subject ?? '' };
    for (const path of end < 0 ? [] : record.slice(end + 1).replace(/^\n/, '').split('\0')) if (path && !out.has(path)) out.set(path, landing);
  }
  return out;
}

/**
 * Who brought each path's newest change to the branch after `from`, up to
 * `to`: the first-parent commits, so a merged pull request counts when it was
 * merged. With no `from` (or one that is not below `to`), the tip alone.
 */
export async function landingsBetween(repoPath: string, from: string | null, to: string): Promise<Map<string, Landing>> {
  const range = from && from !== to && (await isAncestor(repoPath, from, to)) ? [`--max-count=${WALK_COMMITS}`, `${from}..${to}`] : ['--max-count=1', to];
  await ensureCommitTrees(repoPath, from ? [from, to] : [to]);
  await ensureRangeTrees(repoPath, ['--first-parent', ...range]);
  const { stdout } = await runGitBuffer(
    ['log', '--first-parent', '--diff-merges=first-parent', '--no-renames', '--name-only', '-z', '--format=%x01%H%x02%ct%x02%an%x02%ae%x02%s', ...range, '--'],
    repoPath, false, undefined, undefined, undefined, undefined, undefined, WALK_MAX_BYTES,
  );
  return parseLandings(stdout.toString('utf8'));
}

/** The commit's own landing: the time and author of a path no walked commit names. */
export async function commitLanding(repoPath: string, sha: string): Promise<Landing> {
  const { stdout } = await runGitBuffer(['log', '-1', '--format=%x01%H%x02%ct%x02%an%x02%ae%x02%s%x00-', sha, '--'], repoPath, false);
  return parseLandings(stdout.toString('utf8').trimEnd()).get('-')!;
}

/** Whether `ancestor` is in the history of `of`; false also for a commit the store lacks (a rewritten branch). */
export async function isAncestor(repoPath: string, ancestor: string, of: string): Promise<boolean> {
  return (await runGitCapture(['merge-base', '--is-ancestor', ancestor, of], repoPath)).exitCode === 0;
}

/** File contents by blob id: what a pass needs is fetched in a few requests, then each file is one read. */
export class Blobs {
  private readonly sizes = new Map<string, number>();

  constructor(private readonly repoPath: string) {}

  /**
   * Make the contents of `oids` present and answer the sizes known. Fetched
   * in runs of {@link FETCH_FILES}; a run over {@link FETCH_MAX_BYTES} is
   * split, and one file over it alone has no size in the answer.
   */
  async load(oids: readonly string[]): Promise<ReadonlyMap<string, number>> {
    const wanted = [...new Set(oids)].filter((oid) => !this.sizes.has(oid));
    const fetch = async (run: readonly string[]): Promise<void> => {
      try {
        await ensureStoreObjects(this.repoPath, run, { maxBytes: FETCH_MAX_BYTES });
      } catch (err) {
        if (!isObjectFetchTooLarge(err)) throw err;
        if (run.length === 1) return;
        await fetch(run.slice(0, run.length >> 1));
        await fetch(run.slice(run.length >> 1));
      }
    };
    for (let i = 0; i < wanted.length; i += FETCH_FILES) await fetch(wanted.slice(i, i + FETCH_FILES));
    for (const [oid, size] of await blobSizes(this.repoPath, wanted)) this.sizes.set(oid, size);
    return this.sizes;
  }

  /** The bytes of one blob; null when git does not serve it. */
  async read(oid: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const size = this.sizes.get(oid) ?? (await this.load([oid])).get(oid);
    return size === undefined ? null : gitBlob(this.repoPath, oid, size);
  }
}

const decoder = new TextDecoder('utf-8', { fatal: true });

/** The bytes as text when a line merge may touch them: valid UTF-8, no NUL, at most {@link MERGE_MAX_BYTES}. */
export function mergeableText(bytes: Uint8Array): string | null {
  if (bytes.byteLength > MERGE_MAX_BYTES || bytes.includes(0)) return null;
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

/**
 * `ours` and `theirs` as one file, by git's own line merge against `base`:
 * null when they changed the same lines, or when one is not text.
 */
export async function mergeLines(base: Uint8Array, ours: Uint8Array, theirs: Uint8Array): Promise<Uint8Array | null> {
  if ([base, ours, theirs].some((bytes) => mergeableText(bytes) === null)) return null;
  const dir = await mkdtemp(join(tmpdir(), 'kortix-sync-'));
  try {
    const files = [join(dir, 'ours'), join(dir, 'base'), join(dir, 'theirs')];
    await Promise.all([ours, base, theirs].map((bytes, i) => writeFile(files[i]!, bytes)));
    const merged = await runGitCapture(['merge-file', '-p', '--quiet', ...files], dir);
    return merged.exitCode === 0 ? new TextEncoder().encode(merged.stdout) : null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
