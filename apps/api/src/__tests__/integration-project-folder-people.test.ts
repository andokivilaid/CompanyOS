/**
 * Integration test (real Postgres, the real Drive routes, Platinum faked at
 * `fetch`): who sees the project folder `/Project` through the Drive API, and
 * what nobody does to it (Config Volume Plan P6.1, drives/project-folder.ts).
 * The project's import made the folder. The world is
 * `helpers/project-folder-access.ts`.
 *
 * People (`GET /v1/drives/:id/files`, `GET …/files/content`, by their own token):
 * - `project.file.read`: sees the folder and reads its bytes, at `read`;
 * - `project.file.write` with `project.gitops.push`: `write`; without push: `read`;
 * - without `project.file.read`: never sees it, a project admin included;
 *   with the flag off nobody does, an account owner included.
 * `/Project`, `/Project/Memory` and `/Project/Apps` are never deleted, moved or
 * renamed (400); what is in them follows the rules above.
 * Sharing: `PUT /v1/drives/:id/access` answers 400 `project_folder_not_shareable`
 * for the folder and every path in it, `GET` answers `grantable: false` there,
 * and a shared folder never moves into it (409 `project_folder_not_shareable`).
 * Restore: a project admin who cannot write `/Project` gets 403
 * `restore_crosses_project_folder`. One who can restores once the account's
 * oversight is on: a restore rewrites people's own folders too (403
 * `restore_crosses_people_folders` before that). The oversight never lets
 * an account owner or admin who cannot write `/Project` (the flag is off)
 * restore: 403 `restore_crosses_project_folder`.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import {
  ACCOUNT,
  accessOf,
  ADMIN,
  codeOf,
  GUIDE,
  HALF,
  installProjectFolderAccessSuite,
  list,
  keys,
  MADE,
  MAINTAINER,
  PROJECT,
  SHARED,
  listed,
  MEMBER,
  move,
  OWNER,
  person,
  read,
  READER,
  remove,
  restore,
  setProject,
  share,
  upload,
  volumeName,
  WRITER,
} from './helpers/project-folder-access';

const { app } = await import('../index');
const { memoryStoreTurn } = await import('../memory/store-turn');
const { headOf, platinum, putFakeFile } = await import('./helpers/config-import');
const { accounts } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { invalidateSessionOversight } = await import('../iam/session-oversight');

/** The account's oversight policy: lets its admins open people's own folders. */
async function setOversight(on: boolean) {
  await db.update(accounts).set({ adminsSeeAllSessions: on }).where(eq(accounts.accountId, ACCOUNT));
  invalidateSessionOversight();
}

installProjectFolderAccessSuite('project-folder-people');

describe('a person sees /Project by their project rights', () => {
  test('project.file.read: sees the folder at read and reads its bytes', async () => {
    const res = await list(READER, '/Project');
    expect(res.status).toBe(200);
    const body = await listed(res);
    expect(body.access).toBe('read');
    expect(body.entries.map((e) => `${e.type} ${e.path}`).sort()).toEqual(['dir /Project/Memory', 'dir /Project/docs']);
    const file = await read(READER, '/Project/docs/guide.md');
    expect(file.status).toBe(200);
    expect(await file.text()).toBe(GUIDE);
    const root = await listed(await list(READER, '/'));
    expect(root.entries.map((e) => e.path)).toContain('/Project');
  });

  test('file write with git push: write; file write without git push: read', async () => {
    expect((await listed(await list(WRITER, '/Project'))).access).toBe('write');
    expect((await listed(await list(HALF, '/Project'))).access).toBe('read');
  });

  test('without project.file.read: never sees it, a project admin included', async () => {
    for (const who of [MEMBER, ADMIN]) {
      expect((await list(who, '/Project')).status).toBe(404);
      expect((await read(who, '/Project/docs/guide.md')).status).toBe(404);
      const root = await listed(await list(who, '/'));
      expect(root.entries.map((e) => e.path)).not.toContain('/Project');
    }
    // The admin rule still reaches every other folder.
    expect(((await (await accessOf(ADMIN, '/Shared/Reports')).json()) as { access: string }).access).toBe('manage');
  });

  test('flag off: nobody sees it, an account owner included', async () => {
    await setProject({ configVolume: false, made: true });
    for (const who of [READER, OWNER]) {
      expect((await list(who, '/Project')).status).toBe(404);
      expect((await read(who, '/Project/docs/guide.md')).status).toBe(404);
    }
    await setProject({ configVolume: true, made: true });
  });
});

describe('the folder itself stays; its content follows its access', () => {
  test('/Project, /Project/Memory and /Project/Apps are never deleted, moved or renamed', async () => {
    for (const path of ['/Project', '/Project/Memory', '/Project/Apps']) {
      expect((await remove(WRITER, path, true)).status).toBe(400);
      expect((await move(WRITER, path, `${path}-renamed`)).status).toBe(400);
    }
    expect((await move(OWNER, '/Project', '/Elsewhere')).status).toBe(400);
    const files = headOf(platinum.volumes.get(volumeName)!).files;
    expect([...files.keys()].filter((p) => p.startsWith('/Project/')).sort()).toEqual(['/Project/Memory/notes.md', '/Project/docs/guide.md']);
  });

  test('what is in them is written, renamed and deleted by a person who may write it', async () => {
    expect((await upload(WRITER, '/Project/Memory/drafts/today.md', 'today\n')).status).toBe(200);
    expect((await move(WRITER, '/Project/Memory/drafts', '/Project/Memory/notes-2026')).status).toBe(200);
    expect((await read(WRITER, '/Project/Memory/notes-2026/today.md')).status).toBe(200);
    expect((await remove(WRITER, '/Project/Memory/notes-2026', true)).status).toBe(204);
    // Read-only people do none of it.
    expect((await upload(HALF, '/Project/Memory/drafts/today.md', 'today\n')).status).toBe(403);
    expect((await remove(READER, '/Project/Memory/notes.md')).status).toBe(403);
  });
});

test('a plain Markdown Files edit reaches the real memory CLI and next-turn index', async () => {
  await setProject({ configVolume: true, made: true, memoryV2: true });
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
  const path = '/Project/Memory/manual-files-note.md';
  const project = { accountId: ACCOUNT, projectId: PROJECT, metadata: { experimental: { memory_v2: true, config_volume: true }, project_folder: MADE } };
  const index = () => memoryStoreTurn(project, SHARED, MAINTAINER, 'helper', undefined, 5_000).then((parts) => parts.join('\n'));
  const cli = async () => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, '../../../cli/src/index.ts'), 'memory', 'ls', '--store', 'workspace', '--json'], {
      cwd: '/tmp', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, KORTIX_TOKEN: keys[WRITER], KORTIX_PROJECT_ID: PROJECT,
        KORTIX_API_URL: `${server.url.origin}/v1`, KORTIX_FEATURE_FLAGS: 'memory_v2', KORTIX_NO_UPDATE_CHECK: '1',
        KORTIX_DISABLE_SANDBOX_ENV_FILE: '1', KORTIX_CONFIG_FILE: `/tmp/${PROJECT}.json`, KORTIX_AUTH_FILE: `/tmp/${PROJECT}-auth.json` },
    });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(exit, stderr).toBe(0);
    return JSON.parse(stdout);
  };
  const wasShared = platinum.sharedDrives;
  platinum.sharedDrives = true;
  try {
    expect(await index()).not.toContain('manual-files-note');
    expect((await cli()).entries.some((entry: { name: string }) => entry.name === 'manual-files-note')).toBe(false);
    expect((await upload(WRITER, path, '# Manual Files note\n\nFirst synthetic text.')).status).toBe(200);
    expect(await cli()).toMatchObject({ entries: expect.arrayContaining([expect.objectContaining({ name: 'manual-files-note', title: 'Manual Files note', type: 'note', path })]) });
    expect(await index()).toContain('manual-files-note — First synthetic text.');
    // Same-size edits: even an unchanged/coarse mtime cannot hide a new file version.
    expect((await upload(WRITER, path, '# Manual Files note\n\nAfter synthetic text.')).status).toBe(200);
    expect(await cli()).toMatchObject({ entries: expect.arrayContaining([expect.objectContaining({ name: 'manual-files-note', description: 'After synthetic text.' })]) });
    expect(await index()).toContain('manual-files-note — After synthetic text.');
    // The mounted writer does not go through the Files route to signal an invalidation.
    putFakeFile(volumeName, path, Buffer.from('# Manual Files note\n\nMount synthetic text.'));
    expect(await index()).toContain('manual-files-note — Mount synthetic text.');
  } finally {
    await remove(WRITER, path);
    platinum.sharedDrives = wasShared;
    await setProject({ configVolume: true, made: true });
    await server.stop(true);
  }
});

describe('nobody shares /Project', () => {
  test('PUT /access answers 400 project_folder_not_shareable for the folder and paths in it; a folder outside it is shared', async () => {
    for (const path of ['/Project', '/Project/docs']) {
      const res = await share(OWNER, path);
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe('project_folder_not_shareable');
    }
    expect((await share(OWNER, '/Shared/Notes')).status).toBe(200);
  });

  test('GET /access answers grantable: false for the folder and paths in it', async () => {
    for (const [path, grantable] of [
      ['/Project', false],
      ['/Project/docs', false],
      ['/Shared/Reports', true],
    ] as const) {
      const res = await accessOf(OWNER, path);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { grantable: boolean }).grantable).toBe(grantable);
    }
  });

  test('a shared folder never moves into it (409 project_folder_not_shareable); an unshared one does', async () => {
    const res = await move(OWNER, '/Shared/Reports', '/Project/Reports');
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe('project_folder_not_shareable');
    expect((await upload(OWNER, '/Shared/Plain/a.md', 'a\n')).status).toBe(200);
    expect((await move(OWNER, '/Shared/Plain', '/Project/Plain')).status).toBe(200);
  });
});

describe('a restore rewrites /Project', () => {
  test('a project admin who cannot write /Project gets 403 restore_crosses_project_folder; one who can restores once the account oversight is on', async () => {
    const head = headOf(platinum.volumes.get(volumeName)!).id;
    const refused = await restore(ADMIN, head);
    expect(refused.status).toBe(403);
    expect(await codeOf(refused)).toBe('restore_crosses_project_folder');
    // The restore also rewrites every person's own folder: private from the owner until oversight is on.
    const people = await restore(OWNER, head);
    expect(people.status).toBe(403);
    expect(await codeOf(people)).toBe('restore_crosses_people_folders');
    await setOversight(true);
    try {
      expect((await restore(OWNER, head)).status).toBe(204);
    } finally {
      await setOversight(false);
    }
  });

  test("an account owner or admin who cannot write /Project (the flag config_volume is off), with the account's oversight on: still 403 restore_crosses_project_folder", async () => {
    const accountAdmin = crypto.randomUUID();
    await person(accountAdmin, 'account-admin', 'admin');
    // The import made the folder, and nobody writes it while the flag is off: not even an account owner or admin.
    await setProject({ configVolume: false, made: true });
    await setOversight(true);
    try {
      const head = headOf(platinum.volumes.get(volumeName)!).id;
      for (const who of [OWNER, accountAdmin]) {
        const refused = await restore(who, head);
        expect(refused.status).toBe(403);
        expect(await codeOf(refused)).toBe('restore_crosses_project_folder');
      }
    } finally {
      await setOversight(false);
      await setProject({ configVolume: true, made: true });
    }
  });
});
