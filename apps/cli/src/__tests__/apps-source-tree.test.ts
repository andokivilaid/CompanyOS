/**
 * App source with the flag `config_one_tree` on (One Tree Plan P4): the
 * session's workspace files hold `apps/<slug>`, edited, built and deployed in
 * place. The project folder is never used, also while its mount and its import
 * record are still there. A deploy records `tree:<path>@<version>`.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  api, archiveEntries, box, commitCheckout, deployCall, deployment, drivesCalls, MANIFEST, PROJECT, runCli, sentRef, SESSION, setUp, tearDown, writeFile,
} from './support/apps-source-harness.ts';

const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const PAGE = '<!doctype html>tree';

/** The state the box keeps of the files it laid out: `files` at version `n`. */
function layOut(n: number, files: Record<string, string>, owner: { workspace_id?: string; session_id?: string } = {}): void {
  const entries = Object.entries(files).map(([path, text]) => {
    const full = join(box.repo, path);
    writeFile(full, text);
    const { size, mtimeMs } = statSync(full);
    return [path, [createHash('sha256').update(text).digest('hex'), size, mtimeMs]];
  });
  writeFile(join(box.repo, '.kortix', 'tree', 'state.json'), JSON.stringify({
    format: 1, workspace_id: PROJECT, session_id: SESSION, version: V(n), view: 'a'.repeat(64), files: Object.fromEntries(entries), behind: {}, ...owner,
  }));
}
const deploySite = (...more: string[]) => runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait', ...more]);

beforeEach(() => {
  setUp();
  api.oneTree = true;
  writeFile(join(box.mount, 'Apps', 'storefront', 'from-drive.html'), 'old');
  layOut(5, { 'kortix.yaml': MANIFEST, 'apps/storefront/index.html': PAGE });
});
afterEach(tearDown);

describe('one tree: an App is the folder in the workspace files', () => {
  test('source and stage print that folder, and no folder mount is read', async () => {
    const folder = join(box.repo, 'apps', 'storefront');
    for (const command of ['source', 'stage']) {
      const r = await runCli(['apps', command, 'storefront'], { cwd: folder });
      expect(r.stderr).toBe('');
      expect(r.stdout).toBe(`${folder}\n`);
    }
    expect((await runCli(['apps', 'source'])).stdout).toBe(`${join(box.repo, 'apps')}\n`);
    expect(drivesCalls()).toEqual([]);
  });

  test('an agent that may not read kortix.yaml still finds its App', async () => {
    rmSync(join(box.repo, 'kortix.yaml'));
    const r = await runCli(['apps', 'source', 'storefront'], { cwd: join(box.repo, 'apps') });
    expect(r.stdout).toBe(`${join(box.repo, 'apps', 'storefront')}\n`);
  });

  test('deploy sends the files of the tree and records their path and version', async () => {
    const r = await deploySite();
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain('not saved');
    expect(sentRef()).toBe(`tree:apps/storefront@${V(5)}`);
    expect(await archiveEntries()).toContain('index.html');
    expect(await archiveEntries()).not.toContain('from-drive.html');
    expect(drivesCalls()).toEqual([]);
  });

  test('a build folder records its own path; edits of the App that are not saved are named', async () => {
    writeFile(join(box.repo, '.gitignore'), 'dist/\n');
    writeFile(join(box.repo, 'apps', 'storefront', 'dist', 'index.html'), 'built');
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), `${PAGE} edited`);
    const r = await runCli(['apps', 'deploy', 'apps/storefront/dist', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(sentRef()).toBe(`tree:apps/storefront/dist@${V(5)}`);
    expect(r.stderr).toContain('1 file(s) of apps/storefront are not saved');
    expect(r.stderr).toContain('kortix config push');
  });
});

describe('one tree: what is live decides', () => {
  const live = (extra: Record<string, unknown>) => { api.liveDeployment = deployment({ deployment_id: 'dep-live', version: 7, ...extra }); };

  test('a live deployment from a newer version is not replaced without --force', async () => {
    live({ source_ref: `tree:apps/storefront@${V(6)}` });
    const r = await deploySite();
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(`version ${V(6)}`);
    expect(r.stderr).toContain('kortix config pull');
    expect(api.uploaded).toBeNull();
    expect((await deploySite('--force')).code).toBe(0);
  });

  test.each([
    ['the same version', `tree:apps/storefront@${V(5)}`],
    ['an older version', `tree:apps/storefront@${V(4)}`],
    ['the project folder, before the change to one tree', 'drive:/Project/Apps/storefront'],
  ])('a live deployment from %s is replaced', async (_name, source_ref) => {
    live({ source_ref });
    expect((await deploySite()).code).toBe(0);
    expect(sentRef()).toBe(`tree:apps/storefront@${V(5)}`);
  });

  test('a git clone does not replace what the workspace files deployed, and says why', async () => {
    rmSync(join(box.repo, '.kortix'), { recursive: true });
    commitCheckout();
    for (const [ref, words] of [[`tree:apps/storefront@${V(5)}`, "workspace's files"], ['drive:/Project/Apps/storefront', 'project folder']] as const) {
      live({ source_ref: ref });
      const r = await deploySite();
      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain(words);
      expect(r.stderr).not.toContain('config_volume is off');
    }
    expect(api.uploaded).toBeNull();
  });
});

describe('one tree: a state file alone proves nothing', () => {
  test.each([
    ['the flag is off', () => { api.oneTree = false; Object.assign(api, { flag: false, imported: false, drives: [] }); }],
    ['another session wrote it', () => layOut(5, {}, { session_id: 'another-session' })],
    ['another workspace wrote it', () => layOut(5, {}, { workspace_id: 'another-workspace' })],
  ])('%s: no tree source is recorded', async (_name, change) => {
    change();
    expect((await deploySite()).code).toBe(0);
    expect(deployCall()).toBeDefined();
    expect(sentRef()).toBeNull();
  });

  test('in a git clone that carries another session\'s state file, the commit is the source', async () => {
    layOut(5, {}, { session_id: 'another-session' });
    const head = commitCheckout();
    expect((await deploySite()).code).toBe(0);
    expect(sentRef()).toBe('main');
    expect((deployCall()!.body as { source_commit?: string }).source_commit).toBe(head);
  });
});
