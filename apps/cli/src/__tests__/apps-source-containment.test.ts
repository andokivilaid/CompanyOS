/**
 * An App's `path` in kortix.yaml names a folder inside its root: the
 * checkout, or the project folder once it is live. Any member who commits
 * kortix.yaml writes the path, and a teammate's `kortix apps deploy` uploads
 * the folder it names. The CLI refuses what `kortix validate` refuses (an
 * absolute path, a `..` segment) and a folder that a link leads out of its
 * root, in `source`, `stage` and `deploy`, before it copies or uploads
 * anything. A link inside an App folder that leads out of it, also through
 * other links, is left out of a copy. A folder replaced by a link while a
 * command runs: apps-source-swaps.test.ts. A path that is not one App's
 * folder: apps-source-one-app.test.ts. The CLI runs as a process
 * (support/apps-source-harness.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { api, archiveEntries, box, commitCheckout, deployCall, expectAllRefused, flagOff, live, runCli, setUp, tearDown, writeFile, writeManifest } from './support/apps-source-harness.ts';

/** A folder outside the checkout and the project folder: a teammate's own files. */
const outside = () => join(box.tmp, 'outside');

/** The links a `stage` (`copied`) or `deploy` (`deployed`) note says it left out, sorted. */
function leftOut(stderr: string, verb: 'copied' | 'deployed'): string[] {
  const note = stderr.split('\n').find((line) => line.includes(`point out of the App's folder and were not ${verb}: `));
  return note ? note.split(`were not ${verb}: `)[1]!.split(', ').sort() : [];
}

beforeEach(() => {
  setUp();
  writeFile(join(outside(), 'secret.txt'), 'a teammate’s file');
});
afterEach(tearDown);

describe('an App path in kortix.yaml that leads out of its root', () => {
  test.each([
    ['a ".." segment', '../outside', 'must not contain ".." path segments'],
    ['an absolute path', '<outside>', 'must be a path relative to the repo root'],
  ])('%s is refused, with the project folder off and live', async (_, path, message) => {
    writeManifest({ evil: path === '<outside>' ? outside() : path });
    flagOff();
    await expectAllRefused('evil', message);
    live();
    await expectAllRefused('evil', message);
  });

  test('flag off: a committed link apps/evil to a folder outside the checkout is refused; a link that stays inside is not', async () => {
    flagOff();
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), '<!doctype html>');
    symlinkSync(outside(), join(box.repo, 'apps', 'evil'));
    symlinkSync('storefront', join(box.repo, 'apps', 'alias'));
    writeManifest({ evil: 'apps/evil', alias: 'apps/alias' });
    commitCheckout();
    await expectAllRefused('evil', 'leads out of the repository through a link');
    const alias = await runCli(['apps', 'deploy', '--manifest-app', 'alias', '--no-wait']);
    expect(alias.code).toBe(0);
    expect(deployCall()).toBeDefined();
    expect(await archiveEntries()).not.toContain('secret.txt');
  });

  test('live: a link in the project folder, Apps/storefront to a folder outside it, is refused', async () => {
    symlinkSync(outside(), join(box.mount, 'Apps', 'storefront'));
    await expectAllRefused('storefront', 'leads out of the project folder through a link');
  });

  test('live: an App path under a config folder (it stays in the checkout) that a link leads out of the checkout is refused', async () => {
    writeFile(join(box.repo, 'tools', 'README.md'), 'tools');
    symlinkSync(outside(), join(box.repo, 'tools', 'evil'));
    writeManifest({ evil: 'tools/evil' });
    await expectAllRefused('evil', 'leads out of the repository through a link');
  });
});

describe('a link inside an App folder of the project folder', () => {
  test.each([['', []], [' (--json: the note is on stderr)', ['--json']]])('live%s: a link that leads out of the App folder is left out of the deploy, and the deploy names it; a link that stays inside is deployed', async (_, json) => {
    const app = join(box.mount, 'Apps', 'storefront');
    writeFile(join(app, 'index.html'), '<!doctype html>');
    symlinkSync('index.html', join(app, 'home.html'));
    symlinkSync(join(outside(), 'secret.txt'), join(app, 'secret.txt'));
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait', ...json]);
    expect(r.code).toBe(0);
    if (json.length) expect(JSON.parse(r.stdout)).toBeObject();
    expect(r.stderr).toContain("1 symlink(s) point out of the App's folder and were not deployed: secret.txt");
    const entries = await archiveEntries();
    expect(entries).toContain('index.html');
    expect(entries).toContain('home.html');
    expect(entries).not.toContain('secret.txt');
  });

  /**
   * By its text alone, each link stays in the App folder. On disk `d/up` is the App folder, so `d/out`
   * (up/../..) is the folder two above it, and `x` reaches through `d/out` to any file below that.
   */
  function linkChain(app: string) {
    writeFile(join(app, 'index.html'), '<!doctype html>');
    mkdirSync(join(app, 'd'));
    symlinkSync('..', join(app, 'd', 'up'));
    symlinkSync('up/../..', join(app, 'd', 'out'));
    symlinkSync('d/out/outside/secret.txt', join(app, 'x'));
  }

  test('live: a chain of links that leads out of the App folder is left out of the stage folder, and stage names each link of it', async () => {
    linkChain(join(box.mount, 'Apps', 'storefront'));
    // Two folders above the stage folder is box.tmp, which holds outside/secret.txt.
    const stage = join(box.tmp, 'stage', 'storefront');
    const r = await runCli(['apps', 'stage', 'storefront', '--to', stage]);
    expect(r.code).toBe(0);
    expect(leftOut(r.stderr, 'copied')).toEqual(['d/out', 'x']);
    expect(lstatSync(join(stage, 'd', 'up')).isSymbolicLink()).toBe(true);
    expect(() => lstatSync(join(stage, 'd', 'out'))).toThrow();
    expect(() => lstatSync(join(stage, 'x'))).toThrow();
    expect(readFileSync(join(stage, 'index.html'), 'utf8')).toBe('<!doctype html>');
  });

  test('live: a chain of links that leads out of the App folder is left out of the deploy, and the deploy names each link of it', async () => {
    linkChain(join(box.mount, 'Apps', 'storefront'));
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(leftOut(r.stderr, 'deployed')).toEqual(['d/out', 'x']);
    const entries = await archiveEntries();
    expect(entries).toContain('index.html');
    expect(entries).toContain('d/up');
    expect(entries).not.toContain('d/out');
    expect(entries).not.toContain('x');
  });

  test('live: a link that comes back into the stage folder only through a link that leads out is left out too: once that link is gone, it leads out', async () => {
    const app = join(box.mount, 'Apps', 'storefront');
    writeFile(join(app, 'a', 'b', 'index.html'), '<!doctype html>');
    mkdirSync(join(app, 'd'));
    symlinkSync('..', join(app, 'd', 'up'));
    // In the stage folder: `d/out` is the folder above it. Through it, `m` reaches box.tmp/up, a link back into `a/b`.
    symlinkSync('up/..', join(app, 'd', 'out'));
    symlinkSync('d/out/../up/..', join(app, 'm'));
    symlinkSync(join('stage', 'storefront', 'a', 'b'), join(box.tmp, 'up'));
    const stage = join(box.tmp, 'stage', 'storefront');
    const r = await runCli(['apps', 'stage', 'storefront', '--to', stage]);
    expect(r.code).toBe(0);
    // Without `d/out`, `m` is d/up/.. : the folder above the stage folder.
    expect(leftOut(r.stderr, 'copied')).toEqual(['d/out', 'm']);
    expect(lstatSync(join(stage, 'd', 'up')).isSymbolicLink()).toBe(true);
    expect(() => lstatSync(join(stage, 'm'))).toThrow();
  });

  test('live: an absolute link is never kept, also when its text names a file inside the stage folder: stage leaves it out and names it; a relative link that stays inside is kept', async () => {
    const app = join(box.mount, 'Apps', 'storefront');
    writeFile(join(app, 'index.html'), '<!doctype html>');
    const stage = join(box.tmp, 'stage', 'storefront');
    symlinkSync(join(stage, 'index.html'), join(app, 'abs.html'));
    symlinkSync('index.html', join(app, 'home.html'));
    const r = await runCli(['apps', 'stage', 'storefront', '--to', stage]);
    expect(r.code).toBe(0);
    expect(leftOut(r.stderr, 'copied')).toEqual(['abs.html']);
    expect(() => lstatSync(join(stage, 'abs.html'))).toThrow();
    expect(readlinkSync(join(stage, 'home.html'))).toBe('index.html');
  });

  test('live: a loop of links leads nowhere: stage leaves it out and names it; a link to a file a build makes later stays', async () => {
    const app = join(box.mount, 'Apps', 'storefront');
    writeFile(join(app, 'index.html'), '<!doctype html>');
    symlinkSync('b', join(app, 'a'));
    symlinkSync('a', join(app, 'b'));
    symlinkSync('dist/app.js', join(app, 'latest.js'));
    const stage = join(box.tmp, 'stage', 'storefront');
    const r = await runCli(['apps', 'stage', 'storefront', '--to', stage]);
    expect(r.code).toBe(0);
    expect(leftOut(r.stderr, 'copied')).toEqual(['a', 'b']);
    expect(readdirSync(stage).sort()).toEqual(['.kortix-stage', 'index.html', 'latest.js']);
    expect(readlinkSync(join(stage, 'latest.js'))).toBe('dist/app.js');
  });
});

describe('a copy that would hold the App folder', () => {
  test('live: a deploy whose temp folder is inside the App folder (TMPDIR there) is refused before it copies, and nothing is copied or uploaded', async () => {
    const app = join(box.mount, 'Apps', 'storefront');
    writeFile(join(app, 'index.html'), '<!doctype html>');
    mkdirSync(join(app, 'tmp'));
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait'], { env: { TMPDIR: join(app, 'tmp') } });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(`and the App folder ${app} overlap`);
    expect(readdirSync(join(app, 'tmp'))).toEqual([]);
    expect(readdirSync(app).sort()).toEqual(['index.html', 'tmp']);
    expect(api.uploaded).toBeNull();
    expect(deployCall()).toBeUndefined();
  });
});
