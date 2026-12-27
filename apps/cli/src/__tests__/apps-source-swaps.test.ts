/**
 * Any member can change the shared project folder while a command runs, also
 * after the CLI checked an App folder: a link put in place of a folder can
 * lead to another App, another folder of the project folder, or out of it.
 * `stage` and `deploy` read only what they checked, and `launch` writes its
 * template files and makes folders only on the way to the App folder it
 * checked. Each test puts the link in place at a seam of the real CLI
 * process: an API call (deploy), a git call (stage), the open of kortix.yaml
 * (launch), or the chdir into a folder (support/chdir-race.ts). A path that
 * leads out by itself: apps-source-containment.test.ts. The CLI runs as a
 * process (support/apps-source-harness.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { api, box, deployCall, runCli, setUp, tearDown, writeFile, writeManifest } from './support/apps-source-harness.ts';

/** Loaded into the CLI process: puts a link in place of a folder just before the CLI enters it (support/chdir-race.ts). */
const CHDIR_RACE = join(import.meta.dir, 'support', 'chdir-race.ts');

beforeEach(setUp);
afterEach(tearDown);

describe('a folder of the project folder replaced by a link after the check', () => {
  /** The CLI checked `Apps/storefront`; then a member puts a link in place of `Apps`, so the same name leads to `elsewhere/storefront`, a teammate’s own files. */
  const swapped = () => join(box.tmp, 'swapped');
  function swapApps() {
    if (existsSync(swapped())) return;
    writeFileSync(swapped(), '');
    renameSync(join(box.mount, 'Apps'), join(box.mount, 'Apps.before'));
    symlinkSync(join(box.tmp, 'elsewhere'), join(box.mount, 'Apps'));
  }

  beforeEach(() => {
    writeFile(join(box.mount, 'Apps', 'storefront', 'index.html'), '<!doctype html>');
    writeFile(join(box.tmp, 'elsewhere', 'storefront', 'secret.txt'), 'a teammate’s file');
  });

  test('live: deploy reads what it checked: the link, put in place while the deploy talks to the API, is refused, and nothing is uploaded', async () => {
    api.onRequest = (method, path) => {
      if (method === 'POST' && path.endsWith('/apps')) swapApps();
    };
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(existsSync(swapped())).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('leads out of the project folder through a link');
    expect(api.uploaded).toBeNull();
    expect(deployCall()).toBeUndefined();
  });

  test('live: deploy reads the App folder it checked: a link to another App put in its place while the deploy talks to the API is refused, and nothing is uploaded', async () => {
    writeFile(join(box.mount, 'Apps', 'other', 'secret.txt'), 'another App’s file');
    api.onRequest = (method, path) => {
      if (method !== 'POST' || !path.endsWith('/apps') || existsSync(swapped())) return;
      writeFileSync(swapped(), '');
      renameSync(join(box.mount, 'Apps', 'storefront'), join(box.mount, 'Apps', 'storefront.before'));
      symlinkSync('other', join(box.mount, 'Apps', 'storefront'));
    };
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(existsSync(swapped())).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('changed after the check');
    expect(api.uploaded).toBeNull();
    expect(deployCall()).toBeUndefined();
  });

  test('live: deploy reads the archive it checked: a link to another folder put in place of its folder while the deploy talks to the API is refused, and nothing is uploaded', async () => {
    writeManifest({ site: 'web/site.tar.gz' });
    writeFile(join(box.mount, 'web', 'site.tar.gz'), 'the archive that was checked');
    writeFile(join(box.mount, 'other', 'site.tar.gz'), 'another archive');
    api.onRequest = (method, path) => {
      if (method !== 'POST' || !path.endsWith('/apps') || existsSync(swapped())) return;
      writeFileSync(swapped(), '');
      renameSync(join(box.mount, 'web'), join(box.mount, 'web.before'));
      symlinkSync('other', join(box.mount, 'web'));
    };
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'site', '--no-wait']);
    expect(existsSync(swapped())).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('changed after the check');
    expect(api.uploaded).toBeNull();
    expect(deployCall()).toBeUndefined();
  });

  /** `kortix apps stage storefront` with a git that runs the shell command `swap` when stage first asks about its stage folder. */
  async function stageWithSwap(swap: string) {
    // The CLI reads git config before the check; the stage folder's work-tree test (`rev-parse`) runs after it.
    const bin = join(box.tmp, 'bin');
    writeFile(join(bin, 'git'), [
      '#!/bin/sh',
      `case "$*" in *rev-parse*) if [ ! -e '${swapped()}' ]; then : > '${swapped()}'; ${swap}; fi ;; esac`,
      `exec '${Bun.which('git')}' "$@"`,
      '',
    ].join('\n'));
    chmodSync(join(bin, 'git'), 0o755);
    return runCli(['apps', 'stage', 'storefront'], { env: { PATH: `${bin}:${process.env.PATH}` } });
  }

  test('live: stage reads what it checked: the link, put in place when stage asks git about its stage folder (after the check), is refused, and nothing is copied', async () => {
    const r = await stageWithSwap(`mv '${join(box.mount, 'Apps')}' '${join(box.mount, 'Apps.before')}'; ln -s '${join(box.tmp, 'elsewhere')}' '${join(box.mount, 'Apps')}'`);
    expect(existsSync(swapped())).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('leads out of the project folder through a link');
    expect(existsSync(join(box.home, '.cache', 'kortix', 'build', 'storefront', 'secret.txt'))).toBe(false);
  });

  test('live: stage copies only the folders it listed: a folder of the App replaced by a link between the listing and the copy into it stops the copy, and nothing from the link is copied', async () => {
    const app = join(box.mount, 'Apps', 'storefront');
    writeFile(join(app, 'lib', 'main.js'), 'the App’s own code');
    const r = await runCli(['apps', 'stage', 'storefront'], {
      preload: CHDIR_RACE,
      env: { CHDIR_RACE_NAME: 'lib', CHDIR_RACE_IN: app, CHDIR_RACE_TO: join(box.tmp, 'elsewhere', 'storefront') },
    });
    // The race ran: `lib` is the link now.
    expect(lstatSync(join(app, 'lib')).isSymbolicLink()).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('lib in the App folder changed while it was copied');
    expect(existsSync(join(box.home, '.cache', 'kortix', 'build', 'storefront', 'lib', 'secret.txt'))).toBe(false);
  });

  test('live: stage reads the App folder it checked: a link to another App put in its place after the check is refused, and nothing is copied', async () => {
    writeFile(join(box.mount, 'Apps', 'other', 'secret.txt'), 'another App’s file');
    const storefront = join(box.mount, 'Apps', 'storefront');
    const r = await stageWithSwap(`mv '${storefront}' '${storefront}.before'; ln -s other '${storefront}'`);
    expect(existsSync(swapped())).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('changed after the check');
    expect(existsSync(join(box.home, '.cache', 'kortix', 'build', 'storefront', 'secret.txt'))).toBe(false);
  });

  /**
   * `kortix apps launch --template watcher --name pricewatch --no-deploy`, with kortix.yaml a FIFO. launch checks
   * where the template files go, then reads kortix.yaml: the shell that writes kortix.yaml puts a link to `target`
   * in place of the project folder's `swap` (`Apps/pricewatch`, or `Apps` on the way to it) when launch opens it.
   * It then puts a plain kortix.yaml at the path, so a later read or write of kortix.yaml finds the same text.
   */
  async function launchWithSwap(swap: string, target: string) {
    const yaml = join(box.repo, 'kortix.yaml');
    const text = readFileSync(yaml, 'utf8');
    writeFileSync(join(box.tmp, 'kortix.yaml.plain'), text);
    rmSync(yaml);
    expect(Bun.spawnSync(['mkfifo', yaml]).exitCode).toBe(0);
    const swapped = join(box.mount, swap);
    const writer = Bun.spawn(['sh', '-c', [
      `exec 3>'${yaml}'`,
      `mv '${swapped}' '${swapped}.before'`,
      `ln -s '${target}' '${swapped}'`,
      `mv '${join(box.tmp, 'kortix.yaml.plain')}' '${yaml}'`,
      `printf '%s' "$MANIFEST" >&3`,
    ].join('; ')], { env: { ...process.env, MANIFEST: text } });
    const r = await runCli(['apps', 'launch', '--template', 'watcher', '--name', 'pricewatch', '--no-deploy']);
    // A launch that never opens kortix.yaml leaves the shell waiting for a reader.
    writer.kill();
    await writer.exited;
    return { r, text, swapped };
  }

  test.each([
    ['Apps/pricewatch', 'another App’s folder', 'other', 'changed after the check'],
    ['Apps/pricewatch', 'a folder outside the project folder', '<elsewhere>', 'through a link, to'],
    ['Apps', 'a folder outside the project folder', '<elsewhere>', 'through a link, to'],
    ['Apps', 'another folder inside the project folder (Memory)', 'Memory', 'changed after the check'],
    ['Apps', 'the project folder itself, a folder above the App folder', '.', 'changed after the check'],
  ])('live: launch writes the template files only in the App folder it checked: a link in place of %s to %s, put there after the check, is refused, and nothing is written', async (swap, _, link, message) => {
    writeFile(join(box.mount, 'Apps', 'pricewatch', 'README.md'), 'the App folder that was checked');
    writeFile(join(box.mount, 'Apps', 'other', 'secret.txt'), 'another App’s file');
    writeFile(join(box.mount, 'Memory', 'notes.md'), 'the workspace’s memory');
    // A relative link leads from the folder that holds it; `elsewhere` (beforeEach) holds a teammate's own files.
    const target = link === '<elsewhere>' ? join(box.tmp, 'elsewhere') : join(box.mount, dirname(swap), link);
    const before = readdirSync(target).sort();
    const { r, text, swapped } = await launchWithSwap(swap, link === '<elsewhere>' ? target : link);
    expect(lstatSync(swapped).isSymbolicLink()).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(message);
    // No file and no folder in the folder the link leads to (but the swap's own `.before`).
    expect(readdirSync(swapped).filter((entry) => !entry.endsWith('.before')).sort()).toEqual(before);
    expect(readFileSync(join(box.repo, 'kortix.yaml'), 'utf8')).toBe(text);
  });
});
