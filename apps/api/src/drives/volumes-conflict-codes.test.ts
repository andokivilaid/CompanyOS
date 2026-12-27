/** Storage's 409 codes: only a taken name is told as a taken name, and every code stays on the error. */
import { afterAll, expect, mock, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let code = '';
const realPlatinum = await import('../shared/platinum');
mock.module('../shared/platinum', () => ({
  ...realPlatinum,
  isPlatinumConfigured: () => true,
  platinumRegionControlPlane: () => null,
  platinumFetch: async () => Response.json({ error: 'refused', ...(code ? { code } : {}) }, { status: 409 }),
}));
const { DriveStorageError, detachSandboxVolume, guestHoldersScript, removeVolumeFile } = await import('./volumes');
const dir = mkdtempSync(join(tmpdir(), 'guest-holders-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const refused = async (run: () => Promise<unknown>): Promise<InstanceType<typeof DriveStorageError>> => {
  const err = await run().then(() => null, (e) => e);
  expect(err).toBeInstanceOf(DriveStorageError);
  return err;
};
const volume = { name: 'kd-synthetic', region: null, unfenced: true as const };
const TAKEN = 'A file or folder with that name already exists';

test('a taken name says so', async () => {
  for (const c of ['path_exists', 'already_exists', 'is_a_directory', '']) {
    code = c;
    expect((await refused(() => removeVolumeFile(volume, '/a.txt', false))).message).toBe(TAKEN);
  }
});

test('any other refusal does not say the name is taken, and keeps its code', async () => {
  for (const c of ['mount_state_changed', 'directory_not_empty', 'conflict', 'a_code_of_tomorrow']) {
    code = c;
    const err = await refused(() => removeVolumeFile(volume, '/a.txt', false));
    expect(err.message).not.toBe(TAKEN);
    expect(err.status).toBe(409);
    expect(err.code).toBe(c);
  }
});

test('a folder a program in the box still uses says that at its detach', async () => {
  code = 'volume_busy';
  const err = await refused(() => detachSandboxVolume('box', '/drives/a'));
  expect(err.message).toContain('program in the session');
  expect(err.code).toBe('volume_busy');
});

test('the holders of a folder are found through every path of its mount, and the box’s own daemons are left alone', () => {
  const proc = join(dir, 'proc');
  const table = [
    '20 1 0:20 / / rw - overlay o rw',
    '31 20 0:31 / /drives/my\\040video rw - fuse drive rw',
    '32 20 0:31 /notes /workspace/notes rw - fuse drive rw',
    '33 20 0:33 / /drives/audio rw - fuse drive rw',
  ].join('\n');
  const program = (pid: number, comm: string, links: { cwd?: string; fd?: string[] }, maps = '') => {
    const base = join(proc, String(pid));
    mkdirSync(join(base, 'fd'), { recursive: true });
    writeFileSync(join(base, 'comm'), `${comm}\n`);
    writeFileSync(join(base, 'mountinfo'), `${table}\n`);
    writeFileSync(join(base, 'maps'), maps);
    symlinkSync(links.cwd ?? '/', join(base, 'cwd'));
    (links.fd ?? []).forEach((to, i) => symlinkSync(to, join(base, 'fd', String(i))));
  };
  program(1, 'init', { cwd: '/drives/my video' });
  program(10, 'bash', { cwd: '/drives/my video/raw' });
  program(11, 'node', { fd: ['/dev/null', '/workspace/notes/a.md'] });
  program(12, 'node', { cwd: '/drives/audio', fd: ['/drives/my videos/a'] });
  program(13, 'kortixd', { fd: ['/drives/my video/a'] });
  program(14, 'ffmpeg', {}, '7f00-7f01 r--p 00000000 00:1f 12 /drives/my video/x.so\n');
  program(15, 'tail', { fd: ['/drives/my video/gone.log (deleted)'] });
  mkdirSync(join(proc, 'self'), { recursive: true });
  writeFileSync(join(proc, 'self', 'mountinfo'), `${table}\n`);
  const run = Bun.spawnSync(['bash', '-c', guestHoldersScript('/drives/my video', proc)]);
  expect(run.stderr.toString()).toBe('');
  expect(run.stdout.toString().split('\n').filter(Boolean).sort()).toEqual(['10', '11', '14', '15']);
});
