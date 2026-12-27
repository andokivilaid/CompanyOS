import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// Execute the real route callbacks with isolated collaborators. No global module
// mocks: importing the full router would also boot its provider/config graph.
const transpiler = new Bun.Transpiler({ loader: 'ts' });
const source = readFileSync(new URL('./routes.ts', import.meta.url), 'utf8');
const access = transpiler.transformSync(readFileSync(new URL('./route-access.ts', import.meta.url), 'utf8'));
const helper = access.match(/^(?:export )?async function withVisibleApp\([\s\S]*?^}/m)?.[0].replace(/^export /, '') ?? '';
const callbacks = [...source.matchAll(/^( +)async \(c: any\) => \{\n([\s\S]*?)^\1},/gm)]
  .filter(match => /visibleApp\(|withVisibleApp\(/.test(match[2] ?? ''));
const modes = [
  ['write', 'manage'], ['write', 'manage'], ['read', 'open'], ['read', 'open'],
  ['read', 'open'], ['write', 'manage'], ['write', 'manage'], ['deploy', 'manage'],
  ['deploy', 'manage'], ['deploy', 'manage'], ['deploy', 'manage'], ['write', 'manage'],
  ['deploy', 'manage'], ['deploy', 'manage'],
];

function fixture(index: number, options: { refused?: boolean; hidden?: boolean; volumes?: boolean; adminRefused?: boolean; fail?: string } = {}) {
  const calls: unknown[][] = [];
  const loaded = { userId: 'user', actor: { kind: 'agent' }, row: { accountId: 'account', defaultBranch: null } };
  const row = { slug: 'app', externalUrl: 'https://example.test', accessMode: 'public' };
  const refusal = Response.json({ error: 'project refusal' }, { status: 404 });
  const stop = new Error('callback reached');
  const deps = {
    authorizedProject: async (_c: unknown, project: string, permission = 'read') => {
      calls.push(['project', project, permission]);
      if (options.fail === 'project') throw stop;
      return options.refused || (options.adminRefused && permission === 'admin') ? refusal : loaded;
    },
    visibleApp: async (project: string, app: string, viewer: unknown, use = 'manage') => {
      calls.push(['app', project, app, viewer, use]);
      if (options.fail === 'app') throw stop;
      return options.hidden ? null : row;
    },
    serializeAppAccessPolicy: async (app: unknown) => { expect(app).toBe(row); return { policy: true }; },
    appJson: async (app: unknown, user: string) => { expect(app).toBe(row); expect(user).toBe('user'); return { app: true }; },
    accessSessionSubject: async (_c: unknown, app: unknown, project: unknown) => {
      expect(app).toBe(row); expect(project).toBe(loaded); return { subjectUserId: 'user' };
    },
    listAppVolumes: async (id: string) => { calls.push(['volumes', id]); return options.volumes ? [{}] : []; },
    projectCapabilityAllowed: async () => { throw stop; },
    PROJECT_ACTIONS: { PROJECT_TRIGGER_DELETE: 'trigger.delete' },
  };
  const callback = callbacks[index];
  if (!callback) throw new Error(`Missing callback ${index}`);
  const run = new Function(...Object.keys(deps), `${helper}\n${transpiler.transformSync('const callback = ' + callback[0].trim().replace(/,$/, '') + '; return callback;')}`)(...Object.values(deps));
  const c = { req: { param: () => ({ workspaceId: 'project', appId: 'app', deploymentId: 'deployment' }), valid: () => { throw stop; } },
    json: (body: unknown, status = 200) => Response.json(body, { status }) };
  return { run: () => run(c), calls, loaded, row, refusal, stop };
}

test('all fourteen independent route sites are characterized', () => expect(callbacks).toHaveLength(14));
for (let index = 0; index < modes.length; index++) {
  test(`site ${index}: project refusal is returned unchanged before App lookup`, async () => {
    const f = fixture(index, { refused: true });
    expect(await f.run()).toBe(f.refusal);
    expect(f.calls).toEqual([['project', 'project', modes[index]?.[0]]]);
  });
  test(`site ${index}: hidden/missing App is a 404 with original actor and exact permission/use`, async () => {
    const f = fixture(index, { hidden: true });
    const response = await f.run();
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Not found' });
    expect(f.calls).toEqual([['project', 'project', modes[index]?.[0]], ['app', 'project', 'app', f.loaded, modes[index]?.[1]]]);
    expect(f.calls[1]?.[3]).toBe(f.loaded);
  });
  for (const fail of ['project', 'app']) test(`site ${index}: ${fail} exceptions propagate`, async () => {
    const f = fixture(index, { fail });
    await expect(f.run()).rejects.toBe(f.stop);
  });
}
for (const [index, expected] of [[0, { policy: true }], [4, { app: true }]]) {
  test(`site ${index}: GET forwards the original App and user`, async () => {
    const f = fixture(Number(index));
    expect(await (await f.run()).json()).toEqual(expected);
  });
}
test('access-session passes original loaded project/actor and App to its subject resolver', async () => {
  const f = fixture(3);
  expect(await (await f.run()).json()).toMatchObject({ url: 'https://example.test' });
});
for (const volumes of [false, true]) test(`deletion: volumes=${volumes}, admin only after volume read; callback exceptions propagate`, async () => {
  const f = fixture(6, { volumes });
  await expect(f.run()).rejects.toBe(f.stop);
  expect(f.calls).toEqual([
    ['project', 'project', 'write'], ['app', 'project', 'app', f.loaded, 'manage'], ['volumes', 'app'],
    ...(volumes ? [['project', 'project', 'admin']] : []),
  ]);
});

test('deletion: conditional admin refusal returns unchanged after volume lookup', async () => {
  const f = fixture(6, { volumes: true, adminRefused: true });
  expect(await f.run()).toBe(f.refusal);
  expect(f.calls.map(call => call[0])).toEqual(['project', 'app', 'volumes', 'project']);
});
