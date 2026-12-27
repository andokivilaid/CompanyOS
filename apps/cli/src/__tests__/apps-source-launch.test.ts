/**
 * `kortix apps launch` and the App source rule (Config Volume Plan P6.3).
 * With the project folder live (flag `config_volume` on AND the import made
 * the folder), the template's files go to the App's folder in the project
 * folder, which every session of the workspace mounts. `launch` creates each
 * file only in the folder it checked, keeps a file that is there, never
 * leaves a half-written file, and runs only from the checkout. A folder
 * replaced while `launch` runs: apps-source-swaps.test.ts. The steps it
 * prints: apps-source-launch-steps.test.ts. The CLI runs as a process
 * (support/apps-source-harness.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { APP_TEMPLATES } from '@kortix/shared/app-templates';
import { api, box, drivesCalls, flagOff, projectFolder, runCli, setUp, sharedFolderAtProject, tearDown, writeFile } from './support/apps-source-harness.ts';

beforeEach(setUp);
afterEach(tearDown);

const watcherFiles = APP_TEMPLATES.watcher!.files!('pricewatch');
const launchWatcher = (opts: Parameters<typeof runCli>[1] = {}) => runCli(['apps', 'launch', '--template', 'watcher', '--name', 'pricewatch', '--no-deploy'], opts);

describe('kortix apps launch: where the files go', () => {
  test('live: the template files go to the Drive, kortix.yaml keeps path: apps/<slug>, the steps name the Drive folder', async () => {
    const r = await launchWatcher();
    expect(r.code).toBe(0);
    const dir = join(box.mount, 'Apps', 'pricewatch');
    for (const file of ['Dockerfile', 'runner.js', 'watch.js']) expect(existsSync(join(dir, file))).toBe(true);
    expect(existsSync(join(box.repo, 'apps', 'pricewatch'))).toBe(false);
    expect(readFileSync(join(box.repo, 'kortix.yaml'), 'utf8')).toContain('path: apps/pricewatch');
    expect(r.stdout).toContain(`wrote ${join(dir, 'watch.js')}`);
    expect(r.stdout).toContain('kortix apps deploy --manifest-app pricewatch');
    expect(r.stdout).not.toMatch(/(^|[\s'"])apps\/pricewatch/m);
  });

  test('live, /Project skipped: refuses before it writes anything', async () => {
    Object.assign(api, { drives: [], skipped: [{ driveId: 'drive-1', name: '/Project', reason: 'too_large' }] });
    const before = readFileSync(join(box.repo, 'kortix.yaml'), 'utf8');
    const r = await launchWatcher();
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('too_large');
    expect(readFileSync(join(box.repo, 'kortix.yaml'), 'utf8')).toBe(before);
    expect(existsSync(join(box.repo, 'apps', 'pricewatch'))).toBe(false);
  });

  test('live, /Project read-only: refuses before it writes anything', async () => {
    api.drives = [projectFolder(true)];
    const before = readFileSync(join(box.repo, 'kortix.yaml'), 'utf8');
    const r = await launchWatcher();
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('read-only');
    expect(readFileSync(join(box.repo, 'kortix.yaml'), 'utf8')).toBe(before);
    expect(existsSync(join(box.mount, 'Apps', 'pricewatch'))).toBe(false);
  });

  test.each([
    ['flag off', { flag: false, imported: false }],
    ['flag on, not imported', { flag: true, imported: false }],
  ])('%s, a person’s folder shared at /Project is mounted: the files go to apps/<slug> in the checkout', async (_state, state) => {
    Object.assign(api, state, { drives: [sharedFolderAtProject()] });
    const r = await launchWatcher();
    expect(r.code).toBe(0);
    expect(existsSync(join(box.repo, 'apps', 'pricewatch', 'watch.js'))).toBe(true);
    expect(existsSync(join(box.mount, 'Apps', 'pricewatch'))).toBe(false);
    expect(r.stdout).toContain('wrote apps/pricewatch/watch.js');
    expect(r.stdout).toContain('kortix apps deploy apps/pricewatch');
    expect(drivesCalls()).toHaveLength(0);
  });

  test.each([
    ['live', () => {}, () => join(box.mount, 'Apps', 'pricewatch'), (file: string) => join(box.mount, 'Apps', 'pricewatch', file)],
    ['flag off', flagOff, () => join(box.repo, 'apps', 'pricewatch'), (file: string) => `apps/pricewatch/${file}`],
  ])('%s: a file of the template’s name that is already in the App folder is kept byte for byte, and no "wrote" line names it', async (_state, state, folder, shown) => {
    state();
    const mine = '// my own check(), shorter than the template’s\n';
    writeFile(join(folder(), 'watch.js'), mine);
    const r = await launchWatcher();
    expect(r.code).toBe(0);
    expect(readFileSync(join(folder(), 'watch.js'), 'utf8')).toBe(mine);
    expect(r.stdout).not.toContain(`wrote ${shown('watch.js')}`);
    expect(r.stdout).toContain(`wrote ${shown('runner.js')}`);
    expect(readFileSync(join(folder(), 'runner.js'), 'utf8')).toBe(watcherFiles['apps/pricewatch/runner.js']!);
  });

  test('live: an App folder that is a link to another folder of the project folder: the files go there, and each "wrote" line names that folder', async () => {
    mkdirSync(join(box.mount, 'Apps', 'other'));
    symlinkSync('other', join(box.mount, 'Apps', 'pricewatch'));
    const r = await launchWatcher();
    expect(r.code).toBe(0);
    for (const file of ['Dockerfile', 'runner.js', 'watch.js']) {
      expect(existsSync(join(box.mount, 'Apps', 'other', file))).toBe(true);
      expect(r.stdout).toContain(`wrote ${join(box.mount, 'Apps', 'other', file)}`);
    }
    expect(r.stdout).not.toContain(`wrote ${join(box.mount, 'Apps', 'pricewatch')}`);
  });

  test('live: launch run inside the project folder is refused: it writes kortix.yaml in the folder it runs in, which every session shares; nothing is written', async () => {
    const before = readFileSync(join(box.repo, 'kortix.yaml'), 'utf8');
    for (const cwd of [box.mount, join(box.mount, 'Apps')]) {
      const r = await launchWatcher({ cwd });
      expect(r.code, cwd).not.toBe(0);
      expect(r.stderr, cwd).toContain('inside the project folder');
      expect(r.stderr, cwd).toContain('Run it from the checkout');
      expect(existsSync(join(cwd, 'kortix.yaml')), cwd).toBe(false);
    }
    expect(readdirSync(join(box.mount, 'Apps'))).toEqual([]);
    expect(readFileSync(join(box.repo, 'kortix.yaml'), 'utf8')).toBe(before);
  });

  test('live: a file that launch fails to write in full (the disk refuses part way) is removed, so the next launch writes it in full', async () => {
    const dir = join(box.mount, 'Apps', 'pricewatch');
    const runner = watcherFiles['apps/pricewatch/runner.js']!;
    // A file size limit of 2 blocks (1-2 KB): the Dockerfile fits, runner.js does not. SIGXFSZ ignored: write(2) fails with EFBIG.
    expect(Buffer.byteLength(runner)).toBeGreaterThan(2048);
    const failed = await launchWatcher({ shellSetup: "trap '' XFSZ; ulimit -f 2", env: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' } });
    expect(failed.code).not.toBe(0);
    expect(existsSync(join(dir, 'runner.js'))).toBe(false);
    expect(failed.stderr).toContain(`Writing ${join(dir, 'runner.js')} failed`);
    expect(readFileSync(join(box.repo, 'kortix.yaml'), 'utf8')).not.toContain('pricewatch');
    const again = await launchWatcher();
    expect(again.code).toBe(0);
    expect(again.stdout).toContain(`wrote ${join(dir, 'runner.js')}`);
    expect(readFileSync(join(dir, 'runner.js'), 'utf8')).toBe(runner);
  });

  test.each([
    ['another file takes the name', 'file'],
    ['nothing is at the name', 'none'],
  ])('live: a write fails part way and the half file was replaced before the cleanup (%s): the cleanup removes only the file this launch made, and the write error is the one reported', async (_swap, put) => {
    const dir = join(box.mount, 'Apps', 'pricewatch');
    const failed = await launchWatcher({
      shellSetup: "trap '' XFSZ; ulimit -f 2",
      env: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0', WRITE_RACE_NAME: 'runner.js', WRITE_RACE_PUT: put },
      preload: join(import.meta.dir, 'support', 'write-race.ts'),
    });
    expect(failed.code).not.toBe(0);
    expect(failed.stderr).toContain(`Writing ${join(dir, 'runner.js')} failed`);
    // The half file this launch made was renamed away: it is not at the name any more, so it is not removed by name.
    expect(existsSync(join(dir, 'runner.js.half'))).toBe(true);
    if (put === 'file') expect(readFileSync(join(dir, 'runner.js'), 'utf8')).toBe('another member’s file');
    else expect(existsSync(join(dir, 'runner.js'))).toBe(false);
    expect(readFileSync(join(box.repo, 'kortix.yaml'), 'utf8')).not.toContain('pricewatch');
  });
});

describe('kortix apps launch: kortix.yaml a link out of the checkout', () => {
  test.each([
    ['to a file', true],
    ['dangling', false],
  ])('a kortix.yaml link %s outside the checkout: refused before any write, the link target untouched', async (_shape, exists) => {
    flagOff();
    const target = join(box.tmp, 'outside.yaml');
    if (exists) writeFile(target, 'name: outside\n');
    rmSync(join(box.repo, 'kortix.yaml'));
    symlinkSync(target, join(box.repo, 'kortix.yaml'));
    const r = await launchWatcher();
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('outside the folder of the manifest');
    expect(exists ? readFileSync(target, 'utf8') : existsSync(target)).toBe(exists ? 'name: outside\n' : false);
    expect(existsSync(join(box.repo, 'apps', 'pricewatch'))).toBe(false);
  });
});
