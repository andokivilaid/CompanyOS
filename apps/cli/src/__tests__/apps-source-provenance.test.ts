/**
 * Where a deploy says it came from (Config Volume Plan P6.3). Only
 * `kortix apps deploy --manifest-app <slug>` with no path, with the project
 * folder live (flag `config_volume` on AND the import made the folder), sends
 * `source_ref: drive:<path>`, which the CLI computes from kortix.yaml. A
 * deploy of a path sends no `drive:` ref, and no file on disk (a
 * `.kortix-stage` marker) changes where a deploy says it came from. The
 * fixtures are the states the API produces (support/apps-source-harness.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  api, archiveEntries, box, deployCall, deployment, commitCheckout, flagOff, git, PROJECT, runCli, sentRef, setUp, tearDown, writeFile,
} from './support/apps-source-harness.ts';

beforeEach(setUp);
afterEach(tearDown);

describe('Drive provenance: only `--manifest-app <slug>` with no path, with the project folder live', () => {
  test.each([
    ['live (flag on, imported)', 'drive:/Project/Apps/storefront', {}],
    ['flag off', null, { flag: false, imported: false }],
    ['flag on, no made_at (not imported)', null, { imported: false }],
  ] as const)('%s: kortix apps deploy --manifest-app storefront sends source_ref %p', async (_state, ref, state) => {
    // The session mounts a folder at /Project in every state: before the import it is a person's shared folder (sharedFolderAtProject).
    Object.assign(api, state);
    writeFile(join(box.mount, 'Apps', 'storefront', 'index.html'), '<!doctype html>');
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(sentRef()).toBe(ref);
  });

  test('live: a folder that kortix config pull made (kortix.yaml and its state file, no git, no apps/) is the checkout: source prints the Drive folder, and the deploy uploads it and records it', async () => {
    // A config-volume box has no clone in /workspace: the kortix-apps skill makes the checkout with `kortix config pull /workspace`.
    writeFile(join(box.repo, '.kortix', 'config-state.json'), '{"version":"vc_pulled","files":{}}');
    writeFile(join(box.mount, 'Apps', 'storefront', 'from-drive.html'), '<!doctype html>');
    expect(existsSync(join(box.repo, '.git'))).toBe(false);
    expect(existsSync(join(box.repo, 'apps'))).toBe(false);
    const source = await runCli(['apps', 'source', 'storefront']);
    expect(source.code).toBe(0);
    expect(source.stdout).toBe(`${join(box.mount, 'Apps', 'storefront')}\n`);
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(sentRef()).toBe('drive:/Project/Apps/storefront');
    expect(await archiveEntries()).toContain('from-drive.html');
  });

  test('live: an App folder that is a link to another folder of the project folder records that folder, whose files it uploads, and says so', async () => {
    writeFile(join(box.mount, 'Apps', 'shop', 'from-shop.html'), '<!doctype html>');
    symlinkSync('shop', join(box.mount, 'Apps', 'storefront'));
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(sentRef()).toBe('drive:/Project/Apps/shop');
    expect(await archiveEntries()).toContain('from-shop.html');
    expect(r.stderr).toContain(`${join(box.mount, 'Apps', 'storefront')} is a link to ${join(box.mount, 'Apps', 'shop')}`);
  });
});

describe('no file on disk decides where a deploy came from', () => {
  // A `.kortix-stage` file the deploy found at or above its path used to set source_ref and skip the git check.
  const marker = (slug: string, drivePath: string) => JSON.stringify({ project_id: PROJECT, slug, drive_path: drivePath });

  test('flag off, a committed apps/<slug>/.kortix-stage, a live deployment HEAD does not contain: refused as without the marker', async () => {
    flagOff();
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), 'old');
    writeFile(join(box.repo, 'apps', 'storefront', '.kortix-stage'), marker('storefront', '/Project/Apps/storefront'));
    commitCheckout();
    git(box.repo, 'checkout', '-q', '-b', 'other');
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), 'newer');
    git(box.repo, 'commit', '-qam', 'newer');
    const newer = git(box.repo, 'rev-parse', 'HEAD');
    git(box.repo, 'checkout', '-q', 'main');
    api.liveDeployment = deployment({ deployment_id: 'dep-live', version: 7, source_ref: 'other', source_commit: newer });
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(`Live v7 (${newer})`);
    expect(r.stderr).toContain('is not contained in HEAD');
    expect(api.uploaded).toBeNull();
  });

  test('live: the stage folder of App storefront, deployed with --manifest-app crm, records no drive: ref', async () => {
    writeFile(join(box.mount, 'Apps', 'storefront', 'index.html'), 'x');
    const build = (await runCli(['apps', 'stage', 'storefront'])).stdout.trim();
    const r = await runCli(['apps', 'deploy', build, '--manifest-app', 'crm', '--no-wait']);
    expect(r.code).toBe(0);
    expect(sentRef()).toBeNull();
    expect(deployCall()?.body).not.toHaveProperty('source_commit');
  });

  test('live: stage does not copy a marker planted in the Drive source, and the deploy of the build records no drive: ref', async () => {
    writeFile(join(box.mount, 'Apps', 'storefront', 'dist', '.kortix-stage'), marker('x', '/Project/Memory'));
    writeFile(join(box.mount, 'Apps', 'storefront', 'dist', 'index.html'), 'x');
    const build = (await runCli(['apps', 'stage', 'storefront'])).stdout.trim();
    expect(existsSync(join(build, 'dist', 'index.html'))).toBe(true);
    expect(existsSync(join(build, 'dist', '.kortix-stage'))).toBe(false);
    // Planted in the build folder after the stage: still nothing.
    writeFileSync(join(build, 'dist', '.kortix-stage'), marker('storefront', '/Project/Memory'));
    const r = await runCli(['apps', 'deploy', join(build, 'dist'), '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(await archiveEntries()).toContain('index.html');
    expect(await archiveEntries()).not.toContain('.kortix-stage');
    expect(sentRef()).toBeNull();
  });
});
