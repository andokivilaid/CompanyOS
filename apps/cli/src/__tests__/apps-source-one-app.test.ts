/**
 * An App's `path` in kortix.yaml names one App's folder. Any member who
 * commits kortix.yaml writes the path, and a teammate's `kortix apps deploy`
 * uploads the folder it names. The CLI refuses a path that is not one App's
 * folder: the whole repository (`.`, or a block with no path), the folder of
 * every App and the memory folder (in any case), and a path through a file or
 * folder that no App uploads (`.git`, `.kortix`, `node_modules`, `.env*`). It refuses
 * them by name and by the real path a link leads to, in `source`, `stage` and
 * `deploy`, before it copies or uploads anything. The CLI runs as a process
 * (support/apps-source-harness.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { api, box, commitCheckout, deployCall, expectAllRefused, flagOff, live, runCli, setUp, tearDown, writeFile, writeManifest } from './support/apps-source-harness.ts';

beforeEach(setUp);
afterEach(tearDown);

describe('an App that names no folder of its own', () => {
  test('`path: .` (the whole repository) is refused, with the project folder off and live', async () => {
    writeFile(join(box.repo, 'notes.txt'), 'a teammate’s working file');
    writeManifest({ web: '.' });
    flagOff();
    await expectAllRefused('web', 'is the whole repository');
    live();
    await expectAllRefused('web', 'is the whole repository');
  });

  test('a block with no path: a deploy that names no path refuses it, never uploads the repository root, with the project folder off and live', async () => {
    writeFile(join(box.repo, 'notes.txt'), 'a teammate’s working file');
    writeFileSync(join(box.repo, 'kortix.yaml'), 'apps:\n  web:\n    type: static\n');
    flagOff();
    for (const state of ['flag off', 'live']) {
      if (state === 'live') live();
      // The only block is the default, and --manifest-app names it.
      for (const args of [['apps', 'deploy', '--no-wait'], ['apps', 'deploy', '--manifest-app', 'web', '--no-wait']]) {
        const r = await runCli(args);
        expect(r.code, `${state}: ${args.join(' ')}`).not.toBe(0);
        expect(r.stderr, `${state}: ${args.join(' ')}`).toContain('apps.web in kortix.yaml names no path');
      }
    }
    expect(deployCall()).toBeUndefined();
    expect(api.uploaded).toBeNull();
  });
});

describe('an App path that names more than one App, or a file or folder that no App uploads', () => {
  test.each([
    ['Apps', 'is the folder of every App'],
    ['APPS/', 'is the folder of every App'],
    ['./apps', 'is the folder of every App'],
    ['Memory', 'is the memory folder'],
    ['.git', 'names .git, which no App uploads'],
    ['.GIT/objects', 'names .GIT, which no App uploads'],
    ['.kortix', 'names .kortix, which no App uploads'],
    ['apps/web/node_modules', 'names node_modules, which no App uploads'],
    ['apps/.env.local', 'names .env.local, which no App uploads'],
  ])('`path: %s` is refused, with the project folder off and live', async (path, message) => {
    writeManifest({ evil: path });
    flagOff();
    await expectAllRefused('evil', message);
    live();
    await expectAllRefused('evil', message);
  });

  test('flag off: a committed link to .git, or to the folder of every App, is refused by real path', async () => {
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), '<!doctype html>');
    symlinkSync('../.git', join(box.repo, 'apps', 'web'));
    symlinkSync('.', join(box.repo, 'apps', 'all'));
    writeManifest({ web: 'apps/web', all: 'apps/all' });
    commitCheckout();
    flagOff();
    await expectAllRefused('web', 'names .git, which no App uploads');
    await expectAllRefused('all', 'is the folder of every App');
  });

  test('live: a link in the project folder to the folder of every App, or to the project folder itself, is refused by real path', async () => {
    writeFile(join(box.mount, 'Apps', 'shop', 'index.html'), '<!doctype html>');
    symlinkSync('.', join(box.mount, 'Apps', 'storefront'));
    symlinkSync('..', join(box.mount, 'Apps', 'crm'));
    writeManifest({ storefront: 'apps/storefront', crm: 'apps/crm' });
    await expectAllRefused('storefront', 'is the folder of every App');
    await expectAllRefused('crm', 'is the whole project folder');
  });
});
