/**
 * Values that another member controls never reach the terminal as control
 * sequences (CWE-150): a folder or file name in the project folder, a stage
 * marker, a live deployment's source, an App name in kortix.yaml. An App's
 * `path` in kortix.yaml: apps-source-escapes-path.test.ts. The CLI runs as a
 * process (support/apps-source-harness.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { api, box, commitCheckout, deployment, expectPlain, flagOff, git, PROJECT, runCli, setUp, tearDown, writeFile } from './support/apps-source-harness.ts';

beforeEach(setUp);
afterEach(tearDown);

describe('values from the project folder, a stage folder and a live deployment', () => {
  test.each([
    ['live, in the project folder', () => join(box.mount, 'Apps'), () => {}],
    ['flag off, in the checkout', () => join(box.repo, 'apps'), flagOff],
  ])('%s: an App folder that is a link to a folder whose name holds a control character is refused in source, stage and deploy, before any copy or upload, and the refusal prints none of it', async (_, apps, state) => {
    state();
    // The deploy records the folder a link leads to (drive:<path>), and launch prints it.
    writeFile(join(apps(), 'shop\u001b]0;owned\u0007', 'index.html'), '<!doctype html>');
    symlinkSync('shop\u001b]0;owned\u0007', join(apps(), 'storefront'));
    for (const args of [['apps', 'source', 'storefront'], ['apps', 'stage', 'storefront'], ['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']]) {
      const r = await runCli(args);
      expect(r.code, args.join(' ')).not.toBe(0);
      expect(r.stdout, args.join(' ')).toBe('');
      expect(r.stderr, args.join(' ')).toContain('control character');
      expectPlain(r);
    }
    expect(existsSync(join(box.home, '.cache'))).toBe(false);
    expect(api.uploaded).toBeNull();
  });

  test('the note on a skipped symlink prints its project folder file name without control characters', async () => {
    const source = join(box.mount, 'Apps', 'storefront');
    writeFile(join(source, 'index.html'), '<!doctype html>');
    symlinkSync('/etc/hosts', join(source, 'link\u001b]0;owned\u0007'));
    const r = await runCli(['apps', 'stage', 'storefront']);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('1 symlink(s)');
    expectPlain(r);
  });

  test('a stage marker that names another App with control characters: the folder is refused, kept, and the refusal prints none of them', async () => {
    writeFile(join(box.mount, 'Apps', 'storefront', 'index.html'), '<!doctype html>');
    const to = join(box.tmp, 'planted');
    writeFile(join(to, 'important.txt'), 'keep me');
    writeFileSync(join(to, '.kortix-stage'), JSON.stringify({ project_id: PROJECT, slug: 'crm\u001b[2J', drive_path: '/Project/Apps/crm' }));
    const r = await runCli(['apps', 'stage', 'storefront', '--to', to]);
    expect(r.code).not.toBe(0);
    expect(readFileSync(join(to, 'important.txt'), 'utf8')).toBe('keep me');
    expectPlain(r);
  });

  test('the kill-switch refusal prints a live drive: source without control characters', async () => {
    Object.assign(api, { flag: false, drives: [] });
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), 'x');
    commitCheckout();
    api.liveDeployment = deployment({ deployment_id: 'dep-live', version: 4, source_ref: 'drive:/Project/Apps/storefront\u001b]0;owned\u0007' });
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('--force');
    expectPlain(r);
    expect(api.uploaded).toBeNull();
  });

  test('the git ancestry warning and refusal print a live deployment’s commit and session without control characters', async () => {
    flagOff();
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), 'x');
    commitCheckout();
    // A live commit git does not know: the warning names it.
    api.liveDeployment = deployment({ deployment_id: 'dep-live', version: 3, source_ref: 'main', source_commit: 'ffffffff\u001b[2J' });
    const warned = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(warned.code).toBe(0);
    expect(warned.stderr).toContain('unknown locally');
    expectPlain(warned);
    // A live commit HEAD does not contain: the refusal names the session that deployed it.
    git(box.repo, 'checkout', '-q', '-b', 'other');
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), 'newer');
    git(box.repo, 'commit', '-qam', 'newer');
    const newer = git(box.repo, 'rev-parse', 'HEAD');
    git(box.repo, 'checkout', '-q', 'main');
    api.liveDeployment = deployment({ deployment_id: 'dep-live', version: 4, source_ref: 'other', source_commit: newer, source_session_id: 'session\u001b]0;owned\u0007' });
    api.uploaded = null;
    const refused = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain('is not contained in HEAD');
    expectPlain(refused);
    expect(api.uploaded).toBeNull();
  });

  test('kortix apps deploy of every App prints the skipped and the deployed App names (kortix.yaml keys) without control characters', async () => {
    flagOff();
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), '<!doctype html>');
    writeFileSync(join(box.repo, 'kortix.yaml'), [
      'apps:',
      '  "web\\x1b]0;owned\\x07":', '    path: apps/storefront', '    type: static',
      '  "settings\\x1b[2J":', '    type: static',
      '',
    ].join('\n'));
    commitCheckout();
    const r = await runCli(['apps', 'deploy', '--no-wait']);
    expect(r.stderr).toContain('Skipping apps.settings');
    expect(r.stderr).toContain('Deploying apps.web');
    expectPlain(r);
  });

  test('a cycle of uses between Apps is refused, and the refusal prints the App names without control characters', async () => {
    writeFileSync(join(box.repo, 'kortix.yaml'), [
      'apps:',
      '  "a\\x1b[31m":', '    path: apps/a', '    uses: ["b\\x1b]0;owned\\x07"]',
      '  "b\\x1b]0;owned\\x07":', '    path: apps/b', '    uses: ["a\\x1b[31m"]',
      '',
    ].join('\n'));
    const r = await runCli(['apps', 'deploy', '--no-wait']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('use each other in a cycle');
    expectPlain(r);
    expect(api.uploaded).toBeNull();
  });

  test('the ancestry warning of a Drive deploy prints a live source_commit without control characters', async () => {
    writeFile(join(box.mount, 'Apps', 'storefront', 'index.html'), '<!doctype html>');
    commitCheckout();
    api.liveDeployment = deployment({ deployment_id: 'dep-live', version: 3, source_ref: 'main', source_commit: 'ffffffff\u001b[2J' });
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('could not check');
    expectPlain(r);
  });
});
