/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * an agent named after a JavaScript object key (Drive-style Access Plan A7.8).
 *
 * The import merge indexed entries by name in plain objects, so a manifest
 * with `imports:` and an agent named `constructor` did not load ("declared
 * in both function Object() … and agents/constructor.yaml"), and every save
 * of such a workspace was refused. The merge now reads own keys only, and
 * the validator refuses a reserved agent name (`constructor`, `prototype`,
 * `__proto__`, any `Object.prototype` key) with a `newOnly` error: a save
 * that adds one is refused (422 `MANIFEST_INVALID`), and a workspace whose
 * head already declares one keeps running it and saves its other changes.
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { CONFIG, agentFile, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { eq } = await import('drizzle-orm');
const { configVolumes } = await import('@kortix/db');
const { db } = await import('../shared/db');

const world = pathAccessSeedWorld('kortix-reserved-agent-');
const { fx, workspaceAt } = world;

beforeAll(() => world.setup('integration-config-reserved-agent-name'));
afterAll(() => world.teardown());

const change = (w: Workspace, files: Array<{ path: string; content: string }>, message = 'synthetic: reserved agent name') =>
  call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: fx.headOf(w), message, files, removes: [] });

const RESERVED_MESSAGE = (name: string) => `"${name}" is reserved: it is a built-in JavaScript object key, which Kortix cannot use as an agent name. Rename the agent.`;
const issuePaths = (body: Record<string, unknown>) => ((body.issues ?? []) as Array<{ path: string }>).map((i) => i.path);

/** A workspace (`state`) whose head another writer (a sandbox, the import) landed with `files` beside CONFIG. */
async function headWith(state: 'off' | 'seeded', files: Record<string, string>) {
  const w = await workspaceAt(state);
  const id = world.fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, files);
  await db.update(configVolumes).set({ headVersionId: id }).where(eq(configVolumes.projectId, w.projectId));
  return w;
}

describe('flag off: a head that already declares agent constructor in an imported file (dev: the manifest did not load)', () => {
  let w: Workspace;
  beforeAll(async () => {
    w = await headWith('off', { 'agents/constructor.yaml': agentFile('constructor', ['project.read']) });
  });

  test('the agent reads: GET its config answers 200 with its block', async () => {
    const r = await call(w, 'GET', `/v1/projects/${w.projectId}/agents/constructor/config`);
    expect([r.status, r.body.error ?? null]).toEqual([200, null]);
    expect(JSON.stringify(r.body)).toContain('kortix_permissions');
  });

  test('an edit of another file saves (200), and the head keeps the agent', async () => {
    const r = await change(w, [{ path: 'skills/triage/SKILL.md', content: `${CONFIG['skills/triage/SKILL.md']}\nEdited.\n` }]);
    expect([r.status, r.body.status, r.body.code ?? null]).toEqual([200, 'applied', null]);
    expect(fx.fileAtHead(w, 'agents/constructor.yaml')).toBe(agentFile('constructor', ['project.read']));
  });

  test('an edit of that agent that keeps its name saves (200)', async () => {
    const r = await change(w, [{ path: 'agents/constructor.yaml', content: agentFile('constructor', ['project.read'], 'Edited.') }]);
    expect([r.status, r.body.status, r.body.code ?? null]).toEqual([200, 'applied', null]);
  });

  test('a second reserved name beside it is new: 422 MANIFEST_INVALID naming agents.prototype only, nothing saved', async () => {
    const head = fx.headOf(w);
    const r = await change(w, [{ path: 'agents/prototype.yaml', content: agentFile('prototype', ['project.read']) }]);
    expect([r.status, r.body.code]).toEqual([422, 'MANIFEST_INVALID']);
    expect(issuePaths(r.body).filter((p) => p.startsWith('agents.'))).toEqual(['agents.constructor', 'agents.prototype']);
    expect(((r.body.issues ?? []) as Array<{ path: string; message: string }>).find((i) => i.path === 'agents.prototype')!.message).toBe(RESERVED_MESSAGE('prototype'));
    expect([fx.headOf(w), fx.fileAtHead(w, 'agents/prototype.yaml')]).toEqual([head, null]);
  });
});

describe.each(['off', 'seeded'] as const)('%s: a change that adds an agent with a reserved name', (state) => {
  test.each(['constructor', 'prototype'])('an agent named %s in its own imported file: 422 MANIFEST_INVALID naming it, nothing saved', async (name) => {
    const w = await workspaceAt(state);
    const head = fx.headOf(w);
    const r = await change(w, [{ path: `agents/${name}.yaml`, content: agentFile(name, ['project.read']) }]);
    expect([r.status, r.body.code, issuePaths(r.body)]).toEqual([422, 'MANIFEST_INVALID', [`agents.${name}`]]);
    expect([fx.headOf(w), fx.fileAtHead(w, `agents/${name}.yaml`)]).toEqual([head, null]);
  });

  test('an agent with any other name saves (200)', async () => {
    const w = await workspaceAt(state);
    const r = await change(w, [{ path: 'agents/builder.yaml', content: agentFile('builder', ['project.read']) }]);
    expect([r.status, r.body.status, r.body.code ?? null]).toEqual([200, 'applied', null]);
  });
});
