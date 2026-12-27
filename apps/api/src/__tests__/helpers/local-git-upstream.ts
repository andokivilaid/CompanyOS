// A project git upstream that never leaves the machine.
//
// A seeded project's `repoUrl` is what the API's git mirror clones and
// `ls-remote`s. An external URL makes every request that reads the repo wait on
// DNS, TLS, and the mirror's retries before it fails. A bare repository on disk
// answers in milliseconds, and the suite then exercises the real git path.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export interface LocalGitUpstream {
  /** Absolute path of the bare repository. Seed it as the project's `repoUrl`. */
  repoUrl: string;
  /**
   * Commits `files` (path → whole new content) on top of `main` directly on
   * the upstream, as a push made outside Kortix, and returns the commit. No
   * Kortix process hears of it until it reads the upstream.
   */
  push(files: Record<string, string>, message: string): string;
  /** The commit `main` names on the upstream now. */
  tip(): string;
  /** Deletes the upstream and the mirror cache, and restores `KORTIX_GIT_CACHE_DIR`. */
  remove(): void;
}

/**
 * Creates a bare repository with one commit on `main` containing `files`
 * (path → content, text or bytes, e.g. a `kortix.yaml` manifest for suites
 * that need one),
 * and points the API's mirror cache (`KORTIX_GIT_CACHE_DIR`) into the same
 * temporary directory, so the suite writes nothing under the shared
 * `/tmp/kortix`.
 */
export function createLocalGitUpstream(label: string, files: Record<string, string | Uint8Array> = {}): LocalGitUpstream {
  const root = mkdtempSync(join(tmpdir(), `kortix-${label}-`));
  const repoUrl = join(root, 'upstream.git');
  const work = join(root, 'work');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], {
      cwd,
      stdio: 'pipe',
    });

  git(root, 'init', '-q', '--bare', '--initial-branch=main', repoUrl);
  // A push starts detached maintenance, which repacks while the next clone hard-links
  // the same objects: "fatal: hardlink different from source".
  git(repoUrl, 'config', 'receive.autogc', 'false');
  git(repoUrl, 'config', 'maintenance.auto', 'false');
  git(root, 'init', '-q', '--initial-branch=main', work);
  writeFileSync(join(work, 'README.md'), `# ${label}\n`);
  for (const [path, content] of Object.entries(files)) {
    const target = join(work, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'seed');
  git(work, 'push', '-q', repoUrl, 'main');

  const previousCacheDir = process.env.KORTIX_GIT_CACHE_DIR;
  process.env.KORTIX_GIT_CACHE_DIR = join(root, 'git-cache');

  return {
    repoUrl,
    push(changes, message) {
      const clone = mkdtempSync(join(root, 'push-'));
      git(root, 'clone', '-q', '--branch', 'main', repoUrl, clone);
      for (const [path, content] of Object.entries(changes)) {
        const target = join(clone, path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content);
      }
      git(clone, 'add', '.');
      git(clone, 'commit', '-q', '-m', message);
      git(clone, 'push', '-q', 'origin', 'main');
      return git(clone, 'rev-parse', 'HEAD').toString().trim();
    },
    tip() {
      return git(root, '--git-dir', repoUrl, 'rev-parse', 'main').toString().trim();
    },
    remove() {
      if (previousCacheDir === undefined) delete process.env.KORTIX_GIT_CACHE_DIR;
      else process.env.KORTIX_GIT_CACHE_DIR = previousCacheDir;
      rmSync(root, { recursive: true, force: true });
    },
  };
}
