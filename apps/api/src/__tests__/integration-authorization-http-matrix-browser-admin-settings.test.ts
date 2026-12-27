import { afterAll, beforeAll, expect } from 'bun:test';
import { platformSettings } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { PROVIDER_DISTRIBUTION_KEY } from '../platform/services/provider-balancer';
import { PROVIDER_FALLBACK_KEY, refreshRuntimeSettings } from '../platform/services/runtime-settings';
import { db } from '../shared/db';
import { projectsView, updateProjectRows } from '../workspaces/rows';
import { expectAdminMfaRefusals, expectOrdinaryAdminRefusal, seedMatrixOperator, type MatrixOperator } from './helpers/authorization-admin-fixture';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell as Cell } from './helpers/authorization-http-matrix';
import { localTestDatabaseUrl, removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

let target: SeededProject;
let operator: MatrixOperator;
let removeIdentity: (() => Promise<void>) | undefined;

beforeAll(async () => {
  localTestDatabaseUrl();
  target = await seedProject('admin-settings-matrix');
  operator = await seedMatrixOperator(target.account_id, cleanup => { removeIdentity = cleanup; });
});

afterAll(async () => {
  try {
    await db.delete(platformSettings).where(eq(platformSettings.key, PROVIDER_DISTRIBUTION_KEY));
    await db.delete(platformSettings).where(eq(platformSettings.key, PROVIDER_FALLBACK_KEY));
    await refreshRuntimeSettings();
    if (target) await removeSeeded([target]);
  } finally {
    await removeIdentity?.();
  }
});

const settings = {
  'admin.provider_distribution.set': { key: PROVIDER_DISTRIBUTION_KEY, before: { platinum: 37 }, after: { platinum: 73 }, body: { platinum: 73 } },
  'admin.provider_fallback.set': { key: PROVIDER_FALLBACK_KEY, before: { enabled: false }, after: { enabled: true }, body: { enabled: true } },
};

registerAuthorizationMatrix('admin-settings', Object.fromEntries([...Object.entries(settings).map(([id, setting]) => [id, async (cell: Cell) => {
  await db.insert(platformSettings).values({ key: setting.key, value: setting.before })
    .onConflictDoUpdate({ target: platformSettings.key, set: { value: setting.before } });
  const stored = async () => (await db.select({ value: platformSettings.value }).from(platformSettings).where(eq(platformSettings.key, setting.key)))[0]?.value;
  const input = { body: setting.body };
  await expectOrdinaryAdminRefusal(cell, id, input);
  expect(await stored(), id).toEqual(setting.before);
  if (cell.caller !== 'person' || cell.role !== 'owner' || cell.policy !== 'allow') return;
  await expectAdminMfaRefusals(cell, operator, id, input, async () => {
    expect(await stored(), id).toEqual(setting.before);
  });
  const allowed = await cell.request(id, { ...input, credential: operator.aal2 });
  expect(allowed.status, id).toBe(200);
  expect(await stored(), id).toEqual(setting.after);
}]), ...Object.entries({
  'admin.projects.features.set': { before: { experimental: { goals: false } }, after: { experimental: { goals: true } }, body: { feature: 'goals', enabled: true } },
  'admin.projects.restricted_models.set': { before: { restricted_models: [] }, after: { restricted_models: ['deepseek-v4.1-flash-abliterated'] }, body: { models: ['deepseek-v4.1-flash-abliterated'] } },
}).map(([id, setting]) => [id, async (cell: Cell) => {
  await updateProjectRows(eq(projectsView.projectId, cell.projectId), { metadata: sql`${JSON.stringify(setting.before)}::jsonb` });
  const stored = async () => (await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, cell.projectId)))[0]?.metadata;
  const input = { params: { id: cell.projectId }, body: setting.body };
  await expectOrdinaryAdminRefusal(cell, id, input);
  expect(await stored(), id).toEqual(setting.before);
  if (cell.caller !== 'person' || cell.role !== 'owner' || cell.policy !== 'allow') return;
  await expectAdminMfaRefusals(cell, operator, id, input, async () => {
    expect(await stored(), id).toEqual(setting.before);
  });
  const allowed = await cell.request(id, { ...input, credential: operator.aal2 });
  expect(allowed.status, id).toBe(200);
  expect(await stored(), id).toEqual(setting.after);
}])]), { browserAuth: true });
