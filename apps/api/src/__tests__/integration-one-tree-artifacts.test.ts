/**
 * Integration test (real Postgres, the real artifact routes, Platinum faked at
 * `fetch`): an artifact whose row names a path in `/Project`, in a workspace
 * that switched to one tree (One Tree Plan P7). It opens where its file is
 * now: `/Memory`, or `/Config/<path>` read-only. Who may not read that place
 * does not find it, and nothing in either is shared as an artifact.
 */
import { expect, test } from 'bun:test';
import { artifactFolders, artifacts } from '@kortix/db';
import { movedArtifact } from '../artifacts/moved';
import { listFiles, readArtifactFile } from '../artifacts/service';
import { setConfigGrant } from '../iam/path-access';
import { app } from '../index';
import { db } from '../shared/db';
import { type Caller, folderWorkspace, installOneTreeSuite, person, switchOn } from './helpers/one-tree-switch';

installOneTreeSuite('integration-one-tree-artifacts');

test('an artifact of /Project opens at its new place, for whoever reads it there', async () => {
  const ws = await folderWorkspace({ 'Reports/index.md': '# Report\n', 'Reports/data.csv': 'a,b\n', 'Memory/plan/index.md': '# Plan\n', 'one.md': '# One\n' });
  const owner = await person(ws, 'owner');
  // Holds the artifact rights and no file right.
  const artifactsOnly = await person(ws, ['project.read', 'project.artifact.read', 'project.artifact.write', 'project.artifact.manage']);
  const [library] = await db.insert(artifactFolders).values({ projectId: ws.projectId, name: 'Docs', createdByUserId: owner.id }).returning();
  const base = { projectId: ws.projectId, accountId: ws.accountId, driveId: ws.driveId, entry: 'index.md', folder: true, type: 'doc', visibility: 'project', createdByUserId: artifactsOnly.id, galleryFolderId: library!.folderId };
  const rows = await db.insert(artifacts).values([
    { ...base, root: '/Project/Reports', title: 'Report' },
    { ...base, root: '/Project/Memory/plan', title: 'Plan', editUserIds: [owner.id] },
    { ...base, root: '/Project', entry: 'one.md', folder: false, title: 'One' },
  ]).returning();
  const idOf = (title: string) => rows.find((r) => r.title === title)!.artifactId;
  const call = async (who: Caller, method: string, path: string, body?: unknown) => {
    const res = await app.request(`/v1/projects/${ws.projectId}/artifacts${path}`, { method, headers: { Authorization: `Bearer ${who.token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, body: (() => { try { return JSON.parse(text); } catch { return text; } })() };
  };
  await switchOn(ws);

  const listed = await call(owner, 'GET', '');
  expect(Object.fromEntries(listed.body.artifacts.map((a: { title: string; path: string }) => [a.title, a.path]))).toEqual({ Report: '/Config/Reports', Plan: '/Memory/plan', One: '/Config/one.md' });
  const report = await call(owner, 'GET', `/${idOf('Report')}`);
  expect(report.status).toBe(200);
  expect(report.body).toMatchObject({ path: '/Config/Reports', can_edit: false });
  expect(report.body.version.files.map((f: { path: string }) => f.path)).toEqual(['data.csv', 'index.md']);
  for (const [title, entry, text] of [['Report', 'index.md', '# Report\n'], ['Plan', 'index.md', '# Plan\n'], ['One', 'one.md', '# One\n']] as const) {
    const content = await call(owner, 'GET', `/${idOf(title)}/content?path=${entry}`);
    expect([title, content.status, typeof content.body === 'string' ? content.body : content.body.content]).toEqual([title, 200, text]);
  }
  // It shows there and is not written through the artifact.
  expect((await call(owner, 'PUT', `/${idOf('Report')}`, { files: { 'index.md': { content: 'x' } } })).status).toBe(403);
  // Artifact rights alone open neither place, not even for the person who shared it.
  expect((await call(artifactsOnly, 'GET', '')).body.artifacts).toEqual([]);
  for (const title of ['Report', 'Plan', 'One']) expect((await call(artifactsOnly, 'GET', `/${idOf(title)}`)).status).toBe(404);
  // Nothing in the workspace's own folders is shared as an artifact.
  expect(await call(owner, 'POST', '/share', { path: '/Memory/plan' })).toMatchObject({ status: 400, body: { code: 'project_folder_not_shareable' } });
  expect(await call(owner, 'PATCH', `/${idOf('Report')}`, { visibility: 'public' })).toMatchObject({ status: 400 });
});

test('an artifact of a whole folder shows each reader only the files they read in Files', async () => {
  const ws = await folderWorkspace({ 'index.md': '# Home\n', 'Reports/index.md': '# Report\n', 'Reports/closed.md': 'CLOSED-MARKER\n' });
  const owner = await person(ws, 'owner');
  const reader = await person(ws, ['project.read', 'project.artifact.read']);
  const base = { projectId: ws.projectId, accountId: ws.accountId, driveId: ws.driveId, entry: 'index.md', folder: true, type: 'doc', visibility: 'project', createdByUserId: owner.id };
  const rows = await db.insert(artifacts).values([{ ...base, root: '/Project/Reports', title: 'Report' }]).returning();
  await switchOn(ws);
  // Read on one file of the folder only.
  await setConfigGrant({ accountId: ws.accountId, projectId: ws.projectId, path: '/Config/Reports/index.md', principal: { type: 'user', id: reader.id }, level: 'read', source: 'manual', grantedBy: null });
  const row = movedArtifact(rows[0]!, async (path) => (path === '/Config/Reports/closed.md' ? 'none' : 'read'));
  expect((await listFiles(row)).map((f) => f.path)).toEqual(['index.md']);
  expect(await (await readArtifactFile(row, 'index.md')).text()).toBe('# Report\n');
  await expect(readArtifactFile(row, 'closed.md')).rejects.toMatchObject({ status: 404 });
  // A row nobody asked a level for opens nothing.
  await expect(readArtifactFile({ ...rows[0]!, root: row.root }, 'index.md')).rejects.toMatchObject({ status: 404 });
  const get = async (path: string) => (await app.request(`/v1/projects/${ws.projectId}/artifacts/${rows[0]!.artifactId}${path}`, { headers: { Authorization: `Bearer ${reader.token}` } })).status;
  expect(await get('/content?path=closed.md')).toBe(404);
  expect((await app.request(`/v1/projects/${ws.projectId}/artifacts/${rows[0]!.artifactId}/content?path=closed.md`, { headers: { Authorization: `Bearer ${owner.token}` } })).status).toBe(200);
});
