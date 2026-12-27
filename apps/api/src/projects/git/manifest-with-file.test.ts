/**
 * `readManifestFromRepo` with `withFile`: the manifest a file editor save on a
 * workspace served from git would land (`projects/lib/file-save-grants.ts`
 * compares its agent grants with the tip's). Synthetic repository only.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseManifestText } from '@kortix/manifest-schema';
import { readManifestFromRepo } from './files';
import type { GitBackedProject } from './types';

let root: string;
let project: GitBackedProject;
let previousCache: string | undefined;
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });

async function seed(files: Record<string, string>): Promise<void> {
  git('init', '--initial-branch=main', 'work');
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, 'work', path)), { recursive: true });
    await writeFile(join(root, 'work', path), text);
  }
  git('-C', 'work', 'add', '-A');
  git('-C', 'work', '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'seed');
  git('-C', 'work', 'push', project.repoUrl, 'main');
}

const agentFile = (name: string, permissions: string) => `agents:\n  ${name}:\n    prompt: x\n    kortix_permissions: ${permissions}\n`;
const agentsOf = async (withFile?: { path: string; content: string }) => {
  const read = await readManifestFromRepo(project, ['kortix.yaml'], 'main', { strictRef: true, ...(withFile ? { withFile } : {}) });
  return read ? (parseManifestText(read.content).agents as Record<string, { kortix_permissions?: unknown }>) : null;
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'manifest-with-file-'));
  previousCache = process.env.KORTIX_GIT_CACHE_DIR;
  process.env.KORTIX_GIT_CACHE_DIR = join(root, 'cache');
  git('init', '--bare', '--initial-branch=main', 'remote.git');
  project = { projectId: crypto.randomUUID(), repoUrl: join(root, 'remote.git'), defaultBranch: 'main', manifestPath: 'kortix.yaml', gitAuthToken: 'synthetic' };
});
afterEach(async () => {
  if (previousCache === undefined) delete process.env.KORTIX_GIT_CACHE_DIR;
  else process.env.KORTIX_GIT_CACHE_DIR = previousCache;
  await rm(root, { recursive: true, force: true });
});

test('an imported agent file, changed or added, reads in place; the stored manifest is unchanged after', async () => {
  await seed({ 'kortix.yaml': 'imports:\n  - agents/\n', 'agents/auditor.yaml': agentFile('auditor', '[workspace.session.read]') });
  expect((await agentsOf())?.auditor?.kortix_permissions).toEqual(['workspace.session.read']);
  const changed = await agentsOf({ path: 'agents/auditor.yaml', content: agentFile('auditor', '"*"') });
  expect(changed?.auditor?.kortix_permissions).toBe('*');
  const added = await agentsOf({ path: 'agents/scout.yaml', content: agentFile('scout', '"*"') });
  expect(Object.keys(added ?? {}).sort()).toEqual(['auditor', 'scout']);
  // The merged manifest of the commit is cached; a read with a file in place never is, and never writes it.
  expect((await agentsOf())?.auditor?.kortix_permissions).toEqual(['workspace.session.read']);
  expect(Object.keys((await agentsOf()) ?? {})).toEqual(['auditor']);
});

test('the root itself, a root that adds an import, and a file the manifest does not reach', async () => {
  await seed({ 'kortix.yaml': agentFile('auditor', '[workspace.session.read]'), 'team/extra.yaml': agentFile('extra', '"*"'), 'README.md': 'x\n' });
  expect((await agentsOf({ path: 'kortix.yaml', content: agentFile('auditor', '"*"') }))?.auditor?.kortix_permissions).toBe('*');
  const importing = `${agentFile('auditor', '[workspace.session.read]')}imports:\n  - team/extra.yaml\n`;
  expect(Object.keys((await agentsOf({ path: 'kortix.yaml', content: importing })) ?? {}).sort()).toEqual(['auditor', 'extra']);
  expect(await agentsOf({ path: 'README.md', content: 'y\n' })).toEqual(await agentsOf());
});

test('a repository with no manifest: the root a save creates is read', async () => {
  await seed({ 'README.md': 'x\n' });
  expect(await agentsOf()).toBeNull();
  expect((await agentsOf({ path: 'kortix.yaml', content: agentFile('auditor', '"*"') }))?.auditor?.kortix_permissions).toBe('*');
});

test('a legacy manifest: the conversion reads the saved file in place, an agent prompt file added or changed', async () => {
  const legacy = 'kortix_version: 2\nagents:\n  boss:\n    kortix_permissions: "*"\n';
  await seed({ 'kortix.yaml': legacy, 'agents/boss.md': '---\ndisable: true\n---\nYou are boss.\n' });
  type Block = { enabled?: boolean; kortix_permissions?: unknown; description?: string };
  const blocks = async (withFile?: { path: string; content: string }) => (await agentsOf(withFile)) as Record<string, Block> | null;
  expect((await blocks())?.boss?.enabled).toBe(false);
  // The prompt file's frontmatter disabled the agent; the saved file enables it.
  expect((await blocks({ path: 'agents/boss.md', content: 'You are boss.\n' }))?.boss?.enabled).not.toBe(false);
  // A file the tree does not hold yet is read too: an OpenCode folder agent the save adds.
  expect(Object.keys((await blocks({ path: 'harnesses/opencode/agents/ghost.md', content: 'You are ghost.\n' })) ?? {}).sort()).toEqual(['boss', 'ghost']);
  // The tree as stored is unchanged after.
  expect((await blocks())?.boss?.enabled).toBe(false);
});
