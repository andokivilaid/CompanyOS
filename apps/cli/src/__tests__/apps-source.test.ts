/**
 * `kortix apps source` and the App source rule (Config Volume Plan P6.3). A
 * workspace keeps App source in its project folder (`/Project` of Files,
 * mounted in a box at `/drives/project`) only while the folder is live: the
 * flag `config_volume` is on AND the import made the folder
 * (`metadata.project_folder.made_at`), the API's `projectFolderLive`. Only
 * then is the session's `/Project` mount read. `kortix apps launch`:
 * apps-source-launch.test.ts. The fixtures are the states the API produces
 * (support/apps-source-harness.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { projectFolderPath } from '../commands/apps-source.ts';
import { api, archiveEntries, box, deployCall, drivesCalls, flagOff, MANIFEST, OTHER, projectFolder, runCli, setUp, sharedFolderAtProject, tearDown, writeFile } from './support/apps-source-harness.ts';

beforeEach(setUp);
afterEach(tearDown);

describe('the App path rule', () => {
  test('an App path lands where the project folder import puts its files; a config path is not on the Drive', () => {
    // project-folder-import.ts `projectFolderPath` (a file of the commit) and config-paths.ts (the config volume's files).
    const table: Record<string, string | null> = {
      'apps/storefront': '/Project/Apps/storefront',
      'apps/sales/crm': '/Project/Apps/sales/crm',
      './apps/storefront/dist/': '/Project/Apps/storefront/dist',
      'apps/storefront/site.tgz': '/Project/Apps/storefront/site.tgz',
      // A file directly in apps/ is no App's: it keeps its path.
      'apps/site.tgz': '/Project/apps/site.tgz',
      'apps/site.tar.gz': '/Project/apps/site.tar.gz',
      memory: '/Project/Memory',
      'memory/notes': '/Project/Memory/notes',
      'web/dist': '/Project/web/dist',
      'apps-old/x': '/Project/apps-old/x',
      'apps/../secrets': '/Project/secrets',
      'tools.tgz': '/Project/tools.tgz',
      '.kortix/build': '/Project/.kortix/build',
      'harnesses/other': '/Project/harnesses/other',
      // Config: the config volume holds it, and the checkout.
      'tools/linkcheck': null,
      'tools/site.tgz': null,
      agents: null,
      'skills/report': null,
      'workflows/x': null,
      'evals/x': null,
      'prompts/x': null,
      'commands/x': null,
      'connectors/x': null,
      'triggers/x': null,
      'harnesses/opencode/x': null,
      '.kortix/opencode': null,
    };
    expect(Object.fromEntries(Object.keys(table).map((path) => [path, projectFolderPath(path)]))).toEqual(table);
    expect(() => projectFolderPath('.')).toThrow('whole repository');
    expect(() => projectFolderPath('../x')).toThrow('outside the repository');
    // `apps` holds every App: the import puts each `apps/<x>/` in /Project/Apps and keeps only loose files at /Project/apps.
    for (const path of ['apps', 'apps/', './apps', 'apps/.', 'Apps', 'APPS/']) expect(() => projectFolderPath(path)).toThrow('not one App');
  });

  test('live: an App block whose path is apps itself is refused as not one App, before any copy or upload', async () => {
    writeFileSync(join(box.repo, 'kortix.yaml'), ['apps:', '  everything:', '    path: apps', '    type: static', ''].join('\n'));
    writeFile(join(box.mount, 'apps', 'loose.html'), 'a file directly in apps/');
    const source = await runCli(['apps', 'source', 'everything']);
    expect(source.code).not.toBe(0);
    expect(source.stdout).toBe('');
    expect(source.stderr).toContain('not one App');
    const deploy = await runCli(['apps', 'deploy', '--manifest-app', 'everything', '--no-wait']);
    expect(deploy.code).not.toBe(0);
    expect(deploy.stderr).toContain('not one App');
    expect(api.uploaded).toBeNull();
  });
});

describe('kortix apps source', () => {
  test('live (flag on, imported, mounted): <mount>/Apps/<slug>, though the checkout holds a copy beside it', async () => {
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), 'stale');
    const r = await runCli(['apps', 'source', 'storefront']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${join(box.mount, 'Apps', 'storefront')}\n`);
    expect(drivesCalls()).toHaveLength(1);
  });

  test('flag on, not imported, no mount: the checkout, and the drives route is not read', async () => {
    Object.assign(api, { imported: false, drives: [] });
    const r = await runCli(['apps', 'source', 'storefront']);
    expect({ code: r.code, stdout: r.stdout, stderr: r.stderr }).toEqual({ code: 0, stdout: `${join(box.repo, 'apps', 'storefront')}\n`, stderr: '' });
    expect(drivesCalls()).toHaveLength(0);
  });

  test('flag on, not imported, a person’s folder shared at /Project is mounted: the checkout; that folder is never read', async () => {
    Object.assign(api, { imported: false, drives: [sharedFolderAtProject()] });
    writeFile(join(box.mount, 'Apps', 'storefront', 'index.html'), 'a member’s file');
    const r = await runCli(['apps', 'source', 'storefront']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${join(box.repo, 'apps', 'storefront')}\n`);
    expect(drivesCalls()).toHaveLength(0);
  });

  test('flag off, a person’s folder shared at /Project is mounted: the checkout, and the drives route is not read', async () => {
    flagOff();
    api.drives = [sharedFolderAtProject()];
    const r = await runCli(['apps', 'source', 'storefront']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${join(box.repo, 'apps', 'storefront')}\n`);
    expect(drivesCalls()).toHaveLength(0);
  });

  test('a manifest path nested under apps/ keeps its nesting; a path outside apps/ is where the import put it', async () => {
    expect((await runCli(['apps', 'source', 'crm'])).stdout).toBe(`${join(box.mount, 'Apps', 'sales', 'crm')}\n`);
    expect((await runCli(['apps', 'source', 'site'])).stdout).toBe(`${join(box.mount, 'web', 'dist')}\n`);
  });

  test('an App whose path is config: the checkout, and the command says it is config', async () => {
    writeFileSync(join(box.repo, 'kortix.yaml'), `${MANIFEST}  linkcheck:\n    path: tools/linkcheck\n    type: static\n`);
    const r = await runCli(['apps', 'source', 'linkcheck']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${join(box.repo, 'tools', 'linkcheck')}\n`);
    expect(r.stderr).toContain('is config');
    const json = JSON.parse((await runCli(['apps', 'source', 'linkcheck', '--json'])).stdout);
    expect(json).toEqual({ slug: 'linkcheck', path: join(box.repo, 'tools', 'linkcheck'), location: 'config', read_only: false });
  });

  test('no slug: the Apps folder; a slug with no manifest block: apps/<slug>', async () => {
    expect((await runCli(['apps', 'source'])).stdout).toBe(`${join(box.mount, 'Apps')}\n`);
    expect((await runCli(['apps', 'source', 'newapp'])).stdout).toBe(`${join(box.mount, 'Apps', 'newapp')}\n`);
  });

  test.each([
    ['too_large', 'is larger than a folder mount allows', 'Move large files'],
    ['unavailable', 'is not mounted yet', 'storage'],
    ['region', 'another region', 'new session'],
    ['moving', 'moving', 'new session'],
  ])('live, /Project skipped as %s: an error that names the reason and the fix, never the checkout', async (reason, said, fix) => {
    Object.assign(api, { drives: [], skipped: [{ driveId: 'drive-1', name: '/Project', reason }] });
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), 'stale');
    const r = await runCli(['apps', 'source', 'storefront']);
    expect(r.code).not.toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain(reason);
    expect(r.stderr).toContain(said);
    expect(r.stderr).toContain(fix);
    expect(r.stderr).toContain('never read');
  });

  test('live, /Project in neither mounts nor skipped: an error that names the real causes, not the checkout', async () => {
    api.drives = [];
    const r = await runCli(['apps', 'source', 'storefront']);
    expect(r.code).not.toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('started before the import');
    expect(r.stderr).toContain('no access');
    expect(r.stderr).toContain('Start a new session');
  });

  test('live, the drives route fails: an error, never a quiet fall back', async () => {
    api.drivesStatus = 500;
    const r = await runCli(['apps', 'source', 'storefront']);
    expect(r.code).not.toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('folders');
  });

  test('the project read fails: the error says what was read, for which command', async () => {
    api.projectStatus = 500;
    const r = await runCli(['apps', 'source', 'storefront']);
    expect(r.code).not.toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('kortix apps source could not read workspace');
    expect(r.stderr).toContain('config_volume');
  });

  test('outside a box: the checkout, and the API is not called', async () => {
    const r = await runCli(['apps', 'source', 'storefront'], { inBox: false });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${join(box.repo, 'apps', 'storefront')}\n`);
    expect(api.calls.filter((c) => c.path.includes('/sessions/'))).toHaveLength(0);
  });

  test('another workspace than the box’s own: the checkout, and the box’s session is not looked up', async () => {
    const r = await runCli(['apps', 'source', 'storefront'], { project: OTHER });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${join(box.repo, 'apps', 'storefront')}\n`);
    expect(drivesCalls()).toHaveLength(0);
  });

  test('--json names the location and the access of the folder', async () => {
    expect(JSON.parse((await runCli(['apps', 'source', 'storefront', '--json'])).stdout)).toEqual({ slug: 'storefront', path: join(box.mount, 'Apps', 'storefront'), location: 'drive', read_only: false });
    api.drives = [projectFolder(true)];
    expect(JSON.parse((await runCli(['apps', 'source', 'storefront', '--json'])).stdout)).toMatchObject({ location: 'drive', read_only: true });
    flagOff();
    expect(JSON.parse((await runCli(['apps', 'source', 'storefront', '--json'])).stdout)).toEqual({ slug: 'storefront', path: join(box.repo, 'apps', 'storefront'), location: 'checkout', read_only: false });
  });

  test('a read-only project folder with an App folder shared at write (AD98): source names the App’s own read-write mount; another App stays read-only', async () => {
    const own = join(box.tmp, 'drives', 'storefront');
    mkdirSync(own, { recursive: true });
    mkdirSync(join(box.mount, 'Apps', 'storefront'), { recursive: true });
    api.drives = [projectFolder(true), { driveId: 'drive-1', name: 'storefront', kind: 'project', mountPath: own, readOnly: false, subdir: '/Project/Apps/storefront' }];
    expect(JSON.parse((await runCli(['apps', 'source', 'storefront', '--json'])).stdout)).toEqual({ slug: 'storefront', path: own, location: 'drive', read_only: false });
    const crm = await runCli(['apps', 'source', 'crm']);
    expect(crm.stdout).toBe(`${join(box.mount, 'Apps', 'sales', 'crm')}\n`);
    expect(crm.stderr).toContain('note: the project folder is read-only in this session');
    // The App's own mount holds the same shared files: no stage folder goes there.
    mkdirSync(join(box.mount, 'Apps', 'sales', 'crm'), { recursive: true });
    const staged = await runCli(['apps', 'stage', 'crm', '--to', join(own, 'build')]);
    expect(staged.code).not.toBe(0);
    expect(staged.stderr).toContain(`is inside the project folder ${own}`);
  });

  test('only an App folder shared at write is mounted (AD98, an agent that may not read /Project): source, stage and deploy use that mount; another App is refused, naming what is mounted', async () => {
    const own = join(box.tmp, 'drives', 'storefront');
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'index.html'), '<!doctype html>');
    api.drives = [{ driveId: 'drive-1', name: 'storefront', kind: 'project', mountPath: own, readOnly: false, subdir: '/Project/Apps/storefront' }];
    expect(JSON.parse((await runCli(['apps', 'source', 'storefront', '--json'])).stdout)).toEqual({ slug: 'storefront', path: own, location: 'drive', read_only: false });
    const staged = await runCli(['apps', 'stage', 'storefront', '--to', join(box.tmp, 'stage'), '--json']);
    expect(staged.code).toBe(0);
    expect(existsSync(join(box.tmp, 'stage', 'index.html'))).toBe(true);
    const deployed = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(deployed.code).toBe(0);
    expect(await archiveEntries()).toContain('index.html');
    expect(deployCall()?.body).toMatchObject({ source_ref: 'drive:/Project/Apps/storefront' });
    for (const args of [['apps', 'source', 'crm'], ['apps', 'source']]) {
      const r = await runCli(args);
      expect(r.code, args.join(' ')).not.toBe(0);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain(`of the project folder it mounts only /Project/Apps/storefront at ${own}`);
    }
  });

  test('resolves against the repository root, not the directory it runs in', async () => {
    flagOff();
    mkdirSync(join(box.repo, 'apps', 'web'), { recursive: true });
    const nested = join(box.repo, 'apps', 'web');
    expect((await runCli(['apps', 'source', 'crm'], { cwd: nested })).stdout).toBe(`${join(box.repo, 'apps', 'sales', 'crm')}\n`);
    expect((await runCli(['apps', 'source', 'web'], { cwd: nested })).stdout).toBe(`${join(box.repo, 'apps', 'web')}\n`);
  });

  test('no manifest and no git checkout above the directory (the project folder has neither): an error that says to run it from the checkout, which kortix config pull makes', async () => {
    const r = await runCli(['apps', 'source', 'storefront'], { cwd: join(box.mount, 'Apps') });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('kortix.yaml');
    expect(r.stderr).toContain('checkout');
    expect(r.stderr).toContain('kortix config pull <dir>');
  });
});
