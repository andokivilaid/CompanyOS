/**
 * A tool a release adds to a Kortix agent connector (Browser, Vault, Payments)
 * is in the code at once but in a project's stored actions only after the
 * connector sweep: the first call that finds it missing syncs that connector
 * and calls again (dev 2026-12-07: `kortix-browser wait_captcha` was
 * `action_not_found` in 2 of 3 runs minutes after its deploy).
 */
import { beforeEach, expect, mock, test } from 'bun:test';

const synced: Array<{ projectId: string; slugs: string[]; materializeOnly?: true }> = [];
// The connector rows of the project under test, as the platform-row read sees them. One project per test.
let rows: string[] = [];
let syncFails = false;
let registryInstalled = true;
mock.module('../sync', () => ({
  syncProjectConnectors: async (projectId: string, _accountId: string, opts: { onlySlugs?: ReadonlySet<string>; materializeOnly?: boolean }) => {
    const slugs = [...(opts.onlySlugs ?? [])].sort();
    synced.push({ projectId, slugs, ...(opts.materializeOnly ? { materializeOnly: true as const } : {}) });
    await Promise.resolve();
    if (syncFails) throw new Error('git read timed out');
    rows = [...rows, ...slugs];
    return { synced: 1, errors: [] };
  },
}));
mock.module('./kortix', () => ({ kortixToolsReady: () => registryInstalled }));
mock.module('../../shared/db', () => ({
  db: { select: () => ({ from: () => ({ where: async () => rows.map((slug) => ({ slug })) }) }) },
}));

const { ensurePlatformConnectors, lacksKortixConnector, withPlatformConnector } = await import('./ensure');

const missing = { status: 'denied', reason: 'action_not_found', message: 'no such action' } as const;
const ok = { status: 'ok', data: { done: true } } as never;

beforeEach(() => {
  synced.length = 0;
  syncFails = false;
  registryInstalled = true;
});

test('a Kortix agent connector missing a new action syncs that connector once and calls again', async () => {
  const answers = [missing, ok];
  let calls = 0;
  const result = await withPlatformConnector('p1', 'a1', 'kortix-browser', async () => answers[calls++] as never, 'wait_captcha');
  expect(result).toBe(ok);
  expect(calls).toBe(2);
  expect(synced).toEqual([{ projectId: 'p1', slugs: ['kortix-browser', 'kortix_browser'] }]);
});

test('a connector whose sync left the action missing is not synced again for 5 minutes, whatever action is named; other connectors and answers never sync', async () => {
  let calls = 0;
  const always = async () => {
    calls++;
    return missing as never;
  };
  expect(await withPlatformConnector('p2', 'a1', 'kortix-browser', always, 'no_such_tool')).toBe(missing as never);
  expect(await withPlatformConnector('p2', 'a1', 'kortix-browser', always, 'no_such_tool')).toBe(missing as never);
  expect(await withPlatformConnector('p2', 'a1', 'kortix-browser', always, 'another_made_up_name')).toBe(missing as never);
  expect(synced).toHaveLength(1);
  expect(calls).toBe(4);

  // Not a Kortix agent connector, or not a missing action: answered as is.
  expect(await withPlatformConnector('p3', 'a1', 'github', always, 'list_repos')).toBe(missing as never);
  const notFound = { status: 'denied', reason: 'connector_not_found', message: 'x' } as never;
  expect(await withPlatformConnector('p3', 'a1', 'kortix-browser', async () => notFound, 'status')).toBe(notFound);
  expect(await withPlatformConnector('p3', 'a1', 'kortix-browser', async () => ok, 'status')).toBe(ok);
  expect(synced).toHaveLength(1);
});

// Prod 2026-12-10: the worker's connector sweep cannot make the `kortix` row, so
// 4 of 6 workspaces had none and the agent page's Agents view loaded forever.
// The connector list and the agent access view now make it on read.
// A read only makes the row (`materializeOnly`): it never deletes a connector
// kortix.yaml does not declare. The release suite for v0.18.6 caught the full
// sync deleting connector rows a flow had just seeded.
test('a read makes a missing kortix row once and changes nothing else; concurrent reads share that one sync', async () => {
  rows = ['kortix_toolbox'];
  expect(lacksKortixConnector([{ slug: 'kortix_toolbox' }])).toBe(true);
  await Promise.all([ensurePlatformConnectors('p4', ['kortix']), ensurePlatformConnectors('p4', ['kortix'])]);
  expect(synced).toEqual([{ projectId: 'p4', slugs: ['kortix'], materializeOnly: true }]);
  expect(lacksKortixConnector(rows.map((slug) => ({ slug })))).toBe(false);

  // The row is there: the next read syncs nothing.
  await ensurePlatformConnectors('p4', ['kortix']);
  expect(synced).toHaveLength(1);
});

test('a process without the route registry (the worker) never tries to make the kortix row', async () => {
  registryInstalled = false;
  rows = [];
  await ensurePlatformConnectors('p5', ['kortix']);
  expect(synced).toEqual([]);
});

test('a sync that throws does not fail the read, and the project is not synced again for 5 minutes', async () => {
  syncFails = true;
  rows = [];
  await ensurePlatformConnectors('p6', ['kortix']);
  await ensurePlatformConnectors('p6', ['kortix']);
  expect(synced).toEqual([{ projectId: 'p6', slugs: ['kortix'], materializeOnly: true }]);
});
