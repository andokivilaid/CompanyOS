/**
 * A file editor save on a workspace served from git: the grant ceiling and the
 * commit see one revision (`file-save-grants.ts`). Synthetic repository only.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GitFileRevisionConflictError } from '../git/branches';
import { commitFileToBranch } from '../git/commit-writer';
import type { GitBackedProject } from '../git/types';
import { fileSaveGrants } from './file-save-grants';

let root: string;
let project: GitBackedProject;
let previousCache: string | undefined;
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim();
const tipOfMain = () => git('--git-dir', project.repoUrl, 'rev-parse', 'refs/heads/main');
const agentFile = (permissions: string) => `agents:\n  auditor:\n    prompt: x\n    kortix_permissions: ${permissions}\n`;

/** Another writer's commit, pushed straight to main. */
async function push(files: Record<string, string>, message: string): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, 'work', path)), { recursive: true });
    await writeFile(join(root, 'work', path), text);
  }
  git('-C', 'work', 'add', '-A');
  git('-C', 'work', '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', message);
  git('-C', 'work', 'push', project.repoUrl, 'main');
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'file-save-grants-'));
  previousCache = process.env.KORTIX_GIT_CACHE_DIR;
  process.env.KORTIX_GIT_CACHE_DIR = join(root, 'cache');
  git('init', '--bare', '--initial-branch=main', 'remote.git');
  project = { projectId: crypto.randomUUID(), repoUrl: join(root, 'remote.git'), defaultBranch: 'main', manifestPath: 'kortix.yaml', gitAuthToken: 'synthetic' };
  git('init', '--initial-branch=main', 'work');
  await push({ 'kortix.yaml': 'imports:\n  - agents/\n', 'agents/auditor.yaml': agentFile('[workspace.session.read]') }, 'seed');
});
afterEach(async () => {
  if (previousCache === undefined) delete process.env.KORTIX_GIT_CACHE_DIR;
  else process.env.KORTIX_GIT_CACHE_DIR = previousCache;
  await rm(root, { recursive: true, force: true });
});

test('a save is checked at one tip and commits on that tip only: an imported agent widened in between is a revision conflict, never an unchecked tree', async () => {
  const save = { path: 'README.md', content: 'notes\n' };
  const checked = await fileSaveGrants(project, 'main', save);
  expect(checked.tip).toBe(tipOfMain());
  // A file the manifest does not reach: the save compares equal grants.
  expect(checked.after.get('auditor')).toEqual(checked.before.get('auditor'));

  // Between the check and the commit, another writer gives auditor every action through its imported file.
  await push({ 'agents/auditor.yaml': agentFile('"*"') }, 'widen auditor');
  const widened = tipOfMain();
  expect((await fileSaveGrants(project, 'main', save)).before.get('auditor')).not.toEqual(checked.before.get('auditor'));

  await expect(
    commitFileToBranch(project, { ...save, branch: 'main', message: 'Edit README.md', expectedCommit: checked.tip }),
  ).rejects.toBeInstanceOf(GitFileRevisionConflictError);
  expect(tipOfMain()).toBe(widened);

  // Checked again at the new tip, the same save commits.
  const again = await fileSaveGrants(project, 'main', save);
  const landed = await commitFileToBranch(project, { ...save, branch: 'main', message: 'Edit README.md', expectedCommit: again.tip });
  expect(landed.parentSha).toBe(widened);
  expect(tipOfMain()).toBe(landed.commitSha);
});
