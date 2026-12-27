/**
 * `kortix apps stage` (Config Volume Plan P6.3): with the project folder live
 * it copies the App's Drive source to a stage folder to install and build in,
 * so node_modules and build output never land in the shared folder. The stage
 * folder is outside every git work tree (a box's checkout is /workspace, and
 * kortixd and `kortix ship` commit it with `git add -A`), carries a marker,
 * and `stage` never deletes a folder that has no marker. The CLI runs as a
 * process; HOME is the test's own folder (support/apps-source-harness.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { api, box, commitCheckout, git, projectFolder, runCli, setUp, tearDown, writeFile } from './support/apps-source-harness.ts';

beforeEach(setUp);
afterEach(tearDown);

const source = () => join(box.mount, 'Apps', 'storefront');

describe('kortix apps stage', () => {
  test('the default stage folder is outside every git work tree: after a stage, git status of the checkout is empty', async () => {
    writeFile(join(source(), 'index.html'), '<!doctype html>');
    commitCheckout();
    // TMPDIR inside the checkout: a stage folder under it would show in git status.
    const r = await runCli(['apps', 'stage', 'storefront'], { env: { TMPDIR: join(box.repo, 'tmp') } });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${join(box.home, '.cache', 'kortix', 'build', 'storefront')}\n`);
    expect(readFileSync(join(r.stdout.trim(), 'index.html'), 'utf8')).toBe('<!doctype html>');
    expect(git(box.repo, 'status', '--porcelain', '--untracked-files=all')).toBe('');
  });

  test('HOME inside a git work tree that does not ignore it: the default stage folder is in the temp directory, never in HOME', async () => {
    writeFile(join(source(), 'index.html'), '<!doctype html>');
    const home = join(box.tmp, 'home-under-git');
    writeFile(join(home, 'README.md'), 'a home folder that is a git checkout');
    git(home, 'init', '-q', '-b', 'main');
    git(home, 'add', '-A');
    git(home, 'commit', '-q', '-m', 'home');
    const tmp = join(box.tmp, 'tmpdir');
    mkdirSync(tmp);
    const r = await runCli(['apps', 'stage', 'storefront'], { env: { HOME: home, TMPDIR: tmp } });
    expect(r.code).toBe(0);
    const root = join(tmp, `kortix-build-${process.getuid!()}`);
    expect(r.stdout).toBe(`${join(root, 'storefront')}\n`);
    expect(readFileSync(join(root, 'storefront', 'index.html'), 'utf8')).toBe('<!doctype html>');
    expect(statSync(root).mode & 0o777).toBe(0o700);
    // Bun keeps its own cache in HOME, so git status there is not empty: the check is that stage wrote nothing in HOME.
    expect(existsSync(join(home, '.cache', 'kortix'))).toBe(false);
  });

  test('a temp directory stage folder another user could reach is refused: open to others, or a link', async () => {
    writeFile(join(source(), 'index.html'), '<!doctype html>');
    const home = join(box.tmp, 'home-under-git');
    writeFile(join(home, 'README.md'), 'home');
    git(home, 'init', '-q', '-b', 'main');
    git(home, 'add', '-A');
    git(home, 'commit', '-q', '-m', 'home');
    const tmp = join(box.tmp, 'shared-tmp');
    const root = join(tmp, `kortix-build-${process.getuid!()}`);
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o777);
    const open = await runCli(['apps', 'stage', 'storefront'], { env: { HOME: home, TMPDIR: tmp } });
    expect(open.code).not.toBe(0);
    expect(open.stderr).toContain('not private to you');
    expect(existsSync(join(root, 'storefront'))).toBe(false);

    rmSync(root, { recursive: true });
    const elsewhere = join(box.tmp, 'planted');
    mkdirSync(elsewhere, { mode: 0o700 });
    symlinkSync(elsewhere, root);
    const linked = await runCli(['apps', 'stage', 'storefront'], { env: { HOME: home, TMPDIR: tmp } });
    expect(linked.code).not.toBe(0);
    expect(existsSync(join(elsewhere, 'storefront'))).toBe(false);
  });

  test('a mount path that is a symlink: a --to inside the real source folder is refused, and nothing is made there', async () => {
    writeFile(join(source(), 'index.html'), 'x');
    const link = join(box.tmp, 'mount-link');
    symlinkSync(box.mount, link);
    api.drives = [{ ...projectFolder(), mountPath: link }];
    const r = await runCli(['apps', 'stage', 'storefront', '--to', join(source(), 'build')]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('overlap');
    expect(existsSync(join(source(), 'build'))).toBe(false);
  });

  test('a --to inside a git work tree is refused unless git ignores it', async () => {
    writeFile(join(source(), 'index.html'), '<!doctype html>');
    commitCheckout();
    const tracked = await runCli(['apps', 'stage', 'storefront', '--to', join(box.repo, '.kortix', 'build', 'storefront')]);
    expect(tracked.code).not.toBe(0);
    expect(tracked.stderr).toContain('git work tree');
    expect(existsSync(join(box.repo, '.kortix'))).toBe(false);
    writeFileSync(join(box.repo, '.git', 'info', 'exclude'), '.kortix/\n');
    const ignored = await runCli(['apps', 'stage', 'storefront', '--to', join(box.repo, '.kortix', 'build', 'storefront')]);
    expect(ignored.code).toBe(0);
    expect(existsSync(join(box.repo, '.kortix', 'build', 'storefront', 'index.html'))).toBe(true);
    expect(git(box.repo, 'status', '--porcelain', '--untracked-files=all')).toBe('');
  });

  test('a --to that exists, is not empty and was not made by stage is refused, and nothing in it is deleted', async () => {
    writeFile(join(source(), 'index.html'), '<!doctype html>');
    const victim = join(box.tmp, 'victim');
    writeFile(join(victim, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFile(join(victim, 'important.txt'), 'keep me');
    const r = await runCli(['apps', 'stage', 'storefront', '--to', victim]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(victim);
    expect(r.stderr).toContain('empty or new folder');
    expect(readFileSync(join(victim, '.git', 'HEAD'), 'utf8')).toBe('ref: refs/heads/main\n');
    expect(readFileSync(join(victim, 'important.txt'), 'utf8')).toBe('keep me');
    expect(existsSync(join(victim, 'index.html'))).toBe(false);
    // The stage folder of another App is not this App's either.
    const crm = join(box.tmp, 'crm-build');
    writeFile(join(box.mount, 'Apps', 'sales', 'crm', 'index.html'), 'crm');
    expect((await runCli(['apps', 'stage', 'crm', '--to', crm])).code).toBe(0);
    const other = await runCli(['apps', 'stage', 'storefront', '--to', crm]);
    expect(other.code).not.toBe(0);
    expect(other.stderr).toContain('stage folder of crm');
    expect(readFileSync(join(crm, 'index.html'), 'utf8')).toBe('crm');
  });

  test('a second stage replaces the copy: files deleted from the source go, the stage folder keeps its node_modules', async () => {
    writeFile(join(source(), 'package.json'), '{}');
    writeFile(join(source(), 'src', 'main.ts'), 'v1');
    writeFile(join(source(), 'src', 'old.ts'), 'old');
    writeFile(join(source(), 'node_modules', 'big', 'index.js'), 'in the Drive');
    const stage = join(box.tmp, 'stage', 'storefront');
    expect((await runCli(['apps', 'stage', 'storefront', '--to', stage])).code).toBe(0);
    writeFile(join(stage, 'node_modules', 'kept', 'index.js'), 'installed here');
    writeFile(join(stage, 'dist', 'index.html'), 'built');
    writeFile(join(source(), 'src', 'main.ts'), 'v2');
    rmSync(join(source(), 'src', 'old.ts'));
    const r = await runCli(['apps', 'stage', 'storefront', '--to', stage]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${stage}\n`);
    expect(readFileSync(join(stage, 'src', 'main.ts'), 'utf8')).toBe('v2');
    expect(existsSync(join(stage, 'src', 'old.ts'))).toBe(false);
    expect(existsSync(join(stage, 'dist'))).toBe(false);
    expect(existsSync(join(stage, 'node_modules', 'big'))).toBe(false);
    expect(readFileSync(join(stage, 'node_modules', 'kept', 'index.js'), 'utf8')).toBe('installed here');
    // Nothing was written to the Drive.
    expect(existsSync(join(source(), 'dist'))).toBe(false);
  });

  test('a relative symlink stays relative; a link that points out of the stage folder is not copied', async () => {
    writeFile(join(source(), 'lib', 'a.txt'), 'a');
    writeFile(join(box.tmp, 'outside.txt'), 'outside');
    symlinkSync('lib/a.txt', join(source(), 'link'));
    symlinkSync('../../../../outside.txt', join(source(), 'up'));
    symlinkSync(join(source(), 'lib', 'a.txt'), join(source(), 'abs'));
    const stage = join(box.tmp, 'stage', 'storefront');
    const r = await runCli(['apps', 'stage', 'storefront', '--to', stage]);
    expect(r.code).toBe(0);
    expect(readlinkSync(join(stage, 'link'))).toBe('lib/a.txt');
    expect(readFileSync(join(stage, 'link'), 'utf8')).toBe('a');
    expect(() => lstatSync(join(stage, 'up'))).toThrow();
    expect(() => lstatSync(join(stage, 'abs'))).toThrow();
    expect(r.stderr).toContain('up');
    expect(r.stderr).toContain('abs');
  });

  test('a file keeps its mode: a start script stays executable in the stage folder', async () => {
    writeFile(join(source(), 'start.sh'), '#!/bin/sh\n');
    chmodSync(join(source(), 'start.sh'), 0o755);
    writeFile(join(source(), 'index.html'), 'x');
    chmodSync(join(source(), 'index.html'), 0o640);
    const stage = join(box.tmp, 'stage', 'storefront');
    expect((await runCli(['apps', 'stage', 'storefront', '--to', stage])).code).toBe(0);
    expect(statSync(join(stage, 'start.sh')).mode & 0o777).toBe(0o755);
    expect(statSync(join(stage, 'index.html')).mode & 0o777).toBe(0o640);
  });

  test('the overlap check follows symlinks: a --to that reaches the source through a link is refused', async () => {
    writeFile(join(source(), 'index.html'), 'x');
    symlinkSync(join(box.mount, 'Apps'), join(box.tmp, 'alias'));
    const r = await runCli(['apps', 'stage', 'storefront', '--to', join(box.tmp, 'alias', 'storefront', 'build')]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('overlap');
    expect(existsSync(join(source(), 'build'))).toBe(false);
  });

  test('a stage folder inside the source, or the source inside the stage folder, is refused', async () => {
    writeFile(join(source(), 'index.html'), 'x');
    const inside = await runCli(['apps', 'stage', 'storefront', '--to', join(source(), 'build')]);
    expect(inside.code).not.toBe(0);
    expect(inside.stderr).toContain('overlap');
    const around = await runCli(['apps', 'stage', 'storefront', '--to', join(box.mount, 'Apps')]);
    expect(around.code).not.toBe(0);
  });

  test('a --to inside the project folder is refused: by name, by real path, through a link out of it, and with a mount path that is a link; nothing is made', async () => {
    writeFile(join(source(), 'index.html'), 'x');
    symlinkSync(box.mount, join(box.tmp, 'alias'));
    // A link in the project folder, made by any member, that leads out of it.
    mkdirSync(join(box.tmp, 'outside-build'));
    symlinkSync(join(box.tmp, 'outside-build'), join(box.mount, 'escape'));
    const tos = [join(box.mount, 'Builds', 'storefront'), join(box.tmp, 'alias', 'Builds', 'storefront'), join(box.mount, 'escape', 'storefront')];
    for (const to of tos) {
      const r = await runCli(['apps', 'stage', 'storefront', '--to', to]);
      expect(r.code, to).not.toBe(0);
      expect(r.stderr, to).toContain('is inside the project folder');
    }
    api.drives = [{ ...projectFolder(), mountPath: join(box.tmp, 'alias') }];
    const viaLinkedMount = await runCli(['apps', 'stage', 'storefront', '--to', join(box.mount, 'Builds', 'storefront')]);
    expect(viaLinkedMount.code).not.toBe(0);
    expect(viaLinkedMount.stderr).toContain('is inside the project folder');
    expect(existsSync(join(box.mount, 'Builds'))).toBe(false);
    expect(existsSync(join(box.tmp, 'outside-build', 'storefront'))).toBe(false);
  });

  test('an App folder that is a link to another folder of the project folder: stage copies that folder and says so', async () => {
    writeFile(join(box.mount, 'Apps', 'shop', 'index.html'), 'the shop’s page');
    symlinkSync('shop', source());
    const stage = join(box.tmp, 'stage', 'storefront');
    const r = await runCli(['apps', 'stage', 'storefront', '--to', stage]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${stage}\n`);
    expect(r.stderr).toContain(`${source()} is a link to ${join(box.mount, 'Apps', 'shop')}`);
    expect(readFileSync(join(stage, 'index.html'), 'utf8')).toBe('the shop’s page');
  });

  test('read-only project folder: it still stages', async () => {
    api.drives = [projectFolder(true)];
    writeFile(join(source(), 'index.html'), 'x');
    const stage = join(box.tmp, 'stage', 'storefront');
    const r = await runCli(['apps', 'stage', 'storefront', '--to', stage]);
    expect(r.code).toBe(0);
    expect(existsSync(join(stage, 'index.html'))).toBe(true);
  });

  test.each([
    ['flag off', { flag: false, imported: false, drives: [] }],
    ['flag on, not imported', { flag: true, imported: false, drives: [] }],
  ])('%s: the checkout source is the build folder; nothing is copied', async (_state, state) => {
    Object.assign(api, state);
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), 'x');
    const r = await runCli(['apps', 'stage', 'storefront', '--to', join(box.tmp, 'stage')]);
    expect({ code: r.code, stdout: r.stdout, stderr: r.stderr }).toEqual({ code: 0, stdout: `${join(box.repo, 'apps', 'storefront')}\n`, stderr: '' });
    expect(existsSync(join(box.tmp, 'stage'))).toBe(false);
  });

  test('live, /Project skipped: an error', async () => {
    Object.assign(api, { drives: [], skipped: [{ driveId: 'drive-1', name: '/Project', reason: 'too_large' }] });
    const r = await runCli(['apps', 'stage', 'storefront', '--to', join(box.tmp, 'stage')]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('too_large');
  });
});
