/**
 * A workspace GET starts its project row read next to the gate's access reads
 * (`canonicalWorkspaceGate`, `startProjectRow`). The row decides nothing until
 * `loadProjectForUser` judges it. These tests hold what that must not change:
 * one read a request, fresh rows after a write, and every refusal.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { accountMembers } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { app } from '../index';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { projectRowOf, projectsView, startProjectRow, updateProjectRows } from '../workspaces/rows';
import { insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl, removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

let mine: SeededProject;
let theirs: SeededProject;
let token: string;

const get = (path: string) => app.request(path, { headers: { authorization: `Bearer ${token}` } });
const statementsOf = (res: Response) => Number(/\bdb;[^,]*desc="n=(\d+)/.exec(res.headers.get('server-timing') ?? '')?.[1] ?? 0);
const rename = (projectId: string, name: string) => updateProjectRows(eq(projectsView.projectId, projectId), { name });

beforeAll(async () => {
  localTestDatabaseUrl();
  mine = await seedProject('early-row');
  theirs = await seedProject('early-row-other');
  const userId = crypto.randomUUID();
  await insertIntoView(db, accountMembers, { accountId: mine.account_id, userId, accountRole: 'owner' });
  token = (await createAccountToken({ accountId: mine.account_id, userId, name: 'early-row' })).secretKey;
}, 60_000);

afterAll(async () => {
  await removeSeeded([mine, theirs]);
});

test('the read a request began is used once, and only for its own project', async () => {
  const request = {};
  await rename(mine.project_id, 'before');
  startProjectRow(request, mine.project_id);
  await db.execute(sql`select pg_sleep(0.05)`);
  await rename(mine.project_id, 'after');
  expect((await projectRowOf(mine.project_id, request))?.name).toBe('before');
  expect((await projectRowOf(mine.project_id, request))?.name).toBe('after');

  startProjectRow(request, mine.project_id);
  expect((await projectRowOf(theirs.project_id, request))?.projectId).toBe(theirs.project_id);
  expect((await projectRowOf(mine.project_id, {}))?.name).toBe('after');
});

test('a read that failed is made again, and one nobody takes rejects nothing', async () => {
  const request = {};
  // The early read fails once; the retry reads the row from the database.
  // `db` is the request-context Proxy; spyOn cannot install a spy through it,
  // so spy on the pooled database outside a request.
  const pooled = (globalThis as { __kortixApiDb?: typeof db }).__kortixApiDb;
  if (!pooled) throw new Error('the pooled database is not initialised');
  const early = spyOn(pooled, 'select').mockImplementationOnce(() => {
    throw new Error('early read failed');
  });
  try {
    startProjectRow(request, mine.project_id);
    expect((await projectRowOf(mine.project_id, request))?.projectId).toBe(mine.project_id);
    // One failed early read and the retry that returned the row.
    expect(early).toHaveBeenCalledTimes(2);
  } finally {
    early.mockRestore();
  }

  // Not a uuid: PostgreSQL refuses the statement, and a reader sees that failure.
  startProjectRow(request, 'not-a-uuid');
  await Bun.sleep(50);
  await expect(projectRowOf('not-a-uuid', request)).rejects.toThrow();
  // Nobody takes the failed read, so it rejects nothing.
  startProjectRow({}, 'not-a-uuid');
  await Bun.sleep(50);
});

test('a workspace GET reads its project row once, and answers as the legacy path does', async () => {
  const [canonical, legacy] = [`/v1/workspaces/${mine.project_id}/approvals/needs-input`, `/v1/projects/${mine.project_id}/approvals/needs-input`];
  await get(canonical);
  const [a, b] = [await get(canonical), await get(legacy)];
  expect([a.status, b.status]).toEqual([200, 200]);
  expect(await a.json()).toEqual(await b.json());
  // Measured on this fixture (2026-12-24), before the read moved: 17. Reading the row twice makes it 18.
  expect(statementsOf(a)).toBeGreaterThan(0);
  expect(statementsOf(a)).toBeLessThanOrEqual(17);
  expect((await get(canonical.replace(mine.project_id, mine.project_id.toUpperCase()))).status).toBe(200);
});

test('a refused, unknown and archived workspace answer as before', async () => {
  const at = async (id: string) => {
    const res = await get(`/v1/workspaces/${id}/approvals/needs-input`);
    return [res.status, ((await res.json()) as { code?: string }).code];
  };
  expect(await at(theirs.project_id)).toEqual([403, 'workspace_access_denied']);
  expect(await at(crypto.randomUUID())).toEqual([404, 'workspace_not_found']);
  await updateProjectRows(eq(projectsView.projectId, mine.project_id), { status: 'archived' });
  try {
    expect((await at(mine.project_id))[0]).not.toBe(200);
  } finally {
    await updateProjectRows(eq(projectsView.projectId, mine.project_id), { status: 'active' });
  }
  expect((await at(mine.project_id))[0]).toBe(200);
});
