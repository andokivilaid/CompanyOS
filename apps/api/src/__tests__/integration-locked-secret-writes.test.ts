import { afterAll, beforeAll, expect, test } from 'bun:test';
import { projectSecrets } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { encryptProjectSecret, writeSharedProjectSecret } from '../projects/secrets';
import { backfillLegacyCredentials } from '../secrets/legacy-credential-backfill';
import { mintSetupLink } from '../setup-links/token';
import { setupLinksPublicApp } from '../setup-links/public-app';
import { removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

let project: SeededProject;
beforeAll(async () => { project = await seedProject('locked-secret-writes'); });
afterAll(async () => { await removeSeeded([project]); });

async function seed(name: string, locked = true) {
  const [row] = await db.insert(projectSecrets).values({ projectId: project.project_id, name, identifier: name,
    valueEnc: encryptProjectSecret(project.project_id, 'synthetic-original'), scope: 'runtime',
    strategy: 'runtime', consumer: 'connector', strategyLocked: locked,
  }).returning();
  return row!;
}
const read = async (id: string) => (await db.select().from(projectSecrets).where(eq(projectSecrets.secretId, id)))[0]!;

for (const scope of ['runtime', 'connector'] as const) {
  test(`common ${scope} write refuses locked App-only credential without changing it`, async () => {
    const row = await seed(`LOCKED_${scope.toUpperCase()}`);
    await expect(writeSharedProjectSecret({ projectId: project.project_id, name: row.name, value: 'synthetic-replacement', scope })).rejects.toThrow();
    expect(JSON.stringify(await read(row.secretId)) === JSON.stringify(row)).toBe(true);
  });
  test(`${scope} setup link refuses locked App-only credential with controlled 409`, async () => {
    const row = await seed(`LINK_${scope.toUpperCase()}`);
    const { token } = mintSetupLink(project.project_id, { kind: 'secret', fields: [{ name: row.name }], scope });
    const response = await setupLinksPublicApp.request(`/secret/${token}`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ values: { [row.name]: 'synthetic-replacement' } }) });
    expect(response.status).toBe(409);
    expect(JSON.stringify(await read(row.secretId)) === JSON.stringify(row)).toBe(true);
  });
}

test('backfill ignores locked rows in dry run and apply but still moves legacy connector rows', async () => {
  const row = await seed('BACKFILL_LOCKED');
  const legacy = await seed('BACKFILL_LEGACY', false);
  for (const apply of [false, true]) {
    const seen: string[] = [];
    await backfillLegacyCredentials({ apply, projectId: project.project_id, concepts: ['connector_secret_strategy'],
      onResult: result => { seen.push(result.objectId); } });
    expect(seen.includes(row.secretId)).toBe(false);
    expect(seen.includes(legacy.secretId)).toBe(true);
    expect(JSON.stringify(await read(row.secretId)) === JSON.stringify(row)).toBe(true);
  }
  expect((await read(legacy.secretId)).strategy).toBe('broker');
});

test('legitimate broker connector secrets can still rotate', async () => {
  const name = 'BROKER_ROTATION';
  const id = await writeSharedProjectSecret({ projectId: project.project_id, name, value: 'synthetic-first', scope: 'connector' });
  const before = await read(id);
  expect(await writeSharedProjectSecret({ projectId: project.project_id, name, value: 'synthetic-second', scope: 'connector' })).toBe(id);
  const after = await read(id);
  expect(after).toMatchObject({ strategy: 'broker', consumer: 'connector', strategyLocked: false });
  expect(after.valueEnc !== before.valueEnc).toBe(true);
});

test('a link submit writes the value only: a runtime secret stays in the sandboxes that use it', async () => {
  const name = 'SYNTHETIC_RUNTIME_TOKEN';
  const id = await writeSharedProjectSecret({ projectId: project.project_id, name, value: 'synthetic-first' });
  const before = await read(id);
  expect([before.scope, before.strategy, before.consumer]).toEqual(['runtime', 'runtime', 'sandbox']);
  // A connector-scope link for the same name: the value changes, the delivery does not.
  expect(await writeSharedProjectSecret({ projectId: project.project_id, name, value: 'synthetic-second', scope: 'connector' })).toBe(id);
  const after = await read(id);
  expect([after.scope, after.strategy, after.consumer]).toEqual(['runtime', 'runtime', 'sandbox']);
  expect(after.valueEnc).not.toBe(before.valueEnc);
});
