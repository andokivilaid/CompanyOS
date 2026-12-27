/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * who reaches what across the switch to one tree (One Tree Plan P5). Every
 * person and agent keeps the level they had on each file: a file of
 * `/Project` at `/Config/<path>`, one of `/Project/Memory` in `/Memory`, and
 * each config file. Nobody gains a level, not even where the config volume
 * gives them more around the file.
 */
import { describe, expect, test } from 'bun:test';
import { findProjectDrive, setFolderGrant, shareFolderWithPeople } from '../drives/service';
import { listConfigRows, setConfigGrant, withConfigGrantLock } from '../iam/path-access';
import { type Caller, folderWorkspace, installOneTreeSuite, levelOf, type OneTreeWorkspace, person, request, session, switchOn } from './helpers/one-tree-switch';
import { refusalOf } from './helpers/config-import';

installOneTreeSuite('integration-one-tree-access');

const FILES: Record<string, string> = {
  '/Project/Apps/site/index.html': '/Config/apps/site/index.html',
  '/Project/Apps/other/index.html': '/Config/apps/other/index.html',
  '/Project/scripts/sync.py': '/Config/scripts/sync.py',
  '/Project/scripts/deep/tool.py': '/Config/scripts/deep/tool.py',
  '/Project/README.md': '/Config/README.md',
  '/Project/Memory/notes.md': '/Memory/notes.md',
  '/Config/workflows/daily.md': '/Config/workflows/daily.md',
  '/Config/agents/writer.yaml': '/Config/agents/writer.yaml',
  '/Config/kortix.yaml': '/Config/kortix.yaml',
};
const FOLDER = Object.fromEntries(Object.keys(FILES).filter((p) => p.startsWith('/Project/')).map((p) => [p.slice('/Project/'.length), `${p}\n`]));

async function world() {
  const ws = await folderWorkspace(FOLDER);
  const people: Record<string, Caller> = {
    owner: await person(ws, 'owner'),
    admin: await person(ws, 'admin'),
    manager: await person(ws, 'manager'),
    member: await person(ws, 'member'),
    shared: await person(ws, 'member'),
    fileReader: await person(ws, ['project.read', 'project.file.read']),
    fileWriter: await person(ws, ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.push']),
    configEditor: await person(ws, ['project.read', 'project.file.read', 'project.file.write', 'project.skill.write']),
  };
  const callers: Record<string, Caller> = { ...people };
  for (const agent of ['writer', 'reader', 'blind']) callers[agent] = await session(ws, agent, people.owner!.id);
  const drive = (await findProjectDrive(ws.projectId))!;
  const by = people.owner!.id;
  await withConfigGrantLock(ws.projectId, async () => {
    await setConfigGrant({ accountId: ws.accountId, projectId: ws.projectId, path: '/Config/workflows', principal: { type: 'user', id: people.configEditor!.id }, level: 'write', source: 'manual', grantedBy: null });
  });
  await shareFolderWithPeople({ drive, path: '/Project/Apps/site', principal: { type: 'user', id: people.shared!.id }, level: 'write', grantedBy: by });
  await setFolderGrant({ drive, path: '/Project/scripts', principal: { type: 'agent', id: callers.reader!.id }, level: 'write', grantedBy: by });
  return { ws, callers, people, drive };
}

const levels = async (ws: OneTreeWorkspace, callers: Record<string, Caller>, side: 0 | 1) =>
  Object.fromEntries(
    await Promise.all(
      Object.entries(callers).map(async ([name, who]) => [name, Object.fromEntries(await Promise.all(Object.entries(FILES).map(async (pair) => [pair[1], await levelOf(ws, who, pair[side])])))]),
    ),
  );

describe('the switch keeps everybody’s level on every file', () => {
  test('owner, admin, manager, member, custom roles, a share, and agents with and without project.file.read', async () => {
    const { ws, callers } = await world();
    const before = await levels(ws, callers, 0);
    // The world says something: a level of each kind, and a file kept from somebody.
    expect(before.owner['/Config/scripts/sync.py']).toBe('manage');
    expect(before.member['/Config/scripts/sync.py']).toBe('none');
    expect(before.shared).toMatchObject({ '/Config/apps/site/index.html': 'write', '/Config/apps/other/index.html': 'none' });
    expect(before.fileReader['/Config/README.md']).toBe('read');
    expect(before.fileWriter['/Config/README.md']).toBe('write');
    expect(before.configEditor).toMatchObject({ '/Config/README.md': 'read', '/Config/workflows/daily.md': 'write' });
    expect(before.writer).toMatchObject({ '/Config/README.md': 'read', '/Config/workflows/daily.md': 'write' });
    expect(before.reader).toMatchObject({ '/Config/scripts/deep/tool.py': 'write', '/Config/README.md': 'read' });
    expect(before.blind['/Config/README.md']).toBe('none');
    await switchOn(ws);
    expect(await levels(ws, callers, 1)).toEqual(before);
  });

  test('a new file beside a shared one is not opened to the person it was not shared with; one inside the shared folder is', async () => {
    const { ws, callers } = await world();
    await switchOn(ws);
    for (const path of ['/Config/apps/site/new.html', '/Config/apps/new.html']) {
      expect((await request(ws, callers.owner!, 'PUT', `/content?path=${encodeURIComponent(path)}`, 'new\n')).status).toBe(200);
    }
    expect(await levelOf(ws, callers.shared!, '/Config/apps/site/new.html')).toBe('write');
    expect(await levelOf(ws, callers.shared!, '/Config/apps/new.html')).toBe('none');
  });

  test('a person edits a moved file as before, and one who read it still changes nothing directly', async () => {
    const { ws, callers } = await world();
    await switchOn(ws);
    const put = (who: Caller, text: string) => request(ws, who, 'PUT', `/content?path=${encodeURIComponent('/Config/apps/site/index.html')}`, text);
    expect((await put(callers.shared!, 'edited\n')).status).toBe(200);
    // Config's rule for a reader: the edit is a change request, and the file stays as it is.
    expect((await put(callers.fileReader!, 'by a reader\n')).status).toBe(202);
    expect([403, 404]).toContain((await put(callers.member!, 'by a member\n')).status);
    expect((await request(ws, callers.owner!, 'GET', `/content?path=${encodeURIComponent('/Config/apps/site/index.html')}`)).text).toBe('edited\n');
  });
});

test('a share of a person stays theirs to change: it is a person’s row on the matching folder', async () => {
  const { ws, people } = await world();
  await switchOn(ws);
  const row = (await listConfigRows(ws.projectId)).grants.find((g) => g.principalId === people.shared!.id);
  expect(row).toMatchObject({ path: '/Config/apps/site', level: 'write', source: 'manual' });
});

test('the rows of a person who edits all of /Config are narrowed around the moved files, and widen nothing else', async () => {
  const { ws, callers, people } = await world();
  await withConfigGrantLock(ws.projectId, async () => {
    await setConfigGrant({ accountId: ws.accountId, projectId: ws.projectId, path: '/Config', principal: { type: 'user', id: people.member!.id }, level: 'write', source: 'manual', grantedBy: null });
  });
  const before = await levels(ws, callers, 0);
  expect(before.member).toMatchObject({ '/Config/workflows/daily.md': 'write', '/Config/README.md': 'none' });
  await switchOn(ws);
  expect(await levels(ws, callers, 1)).toEqual(before);
});

test('a member still finds /Config in Files and sees no name they did not see', async () => {
  const { ws, callers } = await world();
  await switchOn(ws);
  const names = async (path: string) => {
    const res = await request(ws, callers.member!, 'GET', `?path=${encodeURIComponent(path)}`);
    return res.status === 200 ? (JSON.parse(res.text) as { entries: Array<{ path: string }> }).entries.map((e) => e.path) : [res.status];
  };
  expect(await names('/')).toContain('/Config');
  expect(await names('/Config')).toContain('/Config/workflows');
  expect(await names('/Config')).not.toContain('/Config/README.md');
  expect(await refusalOf(names('/Config/apps'))).toBeNull();
});
