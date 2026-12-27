import { afterAll, beforeAll, expect } from 'bun:test';
import { enterpriseContracts } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { expectAdminMfaRefusals, expectOrdinaryAdminRefusal, seedMatrixOperator, type MatrixOperator } from './helpers/authorization-admin-fixture';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell as Cell } from './helpers/authorization-http-matrix';
import { localTestDatabaseUrl, removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

let target: SeededProject;
let operator: MatrixOperator;
let removeIdentity: (() => Promise<void>) | undefined;
const contractId = crypto.randomUUID();

beforeAll(async () => {
  localTestDatabaseUrl();
  target = await seedProject('admin-contract-matrix');
  operator = await seedMatrixOperator(target.account_id, cleanup => { removeIdentity = cleanup; });
});

afterAll(async () => {
  try {
    if (target) {
      await db.delete(enterpriseContracts).where(eq(enterpriseContracts.accountId, target.account_id));
      await removeSeeded([target]);
    }
  } finally {
    await removeIdentity?.();
  }
});

const actions = {
  'admin.accounts.enterprise_contracts.create': { initial: null, result: 'offered', body: { license_usd: 17, term_months: 12, collection: 'checkout' } },
  'admin.accounts.enterprise_offer.withdraw': { initial: 'offered', result: 'withdrawn' },
  'admin.accounts.enterprise_contracts.end': { initial: 'active', result: 'ended' },
};

registerAuthorizationMatrix('admin-contracts', Object.fromEntries(Object.entries(actions).map(([id, action]) => [id, async (cell: Cell) => {
  await db.delete(enterpriseContracts).where(eq(enterpriseContracts.accountId, target.account_id));
  if (action.initial) await db.insert(enterpriseContracts).values({ id: contractId, accountId: target.account_id, status: action.initial, licenseUsd: '17', creditsUsd: '0', collection: 'manual' });
  const stored = async () => db.select().from(enterpriseContracts).where(eq(enterpriseContracts.accountId, target.account_id));
  const before = await stored();
  const input = { params: { id: target.account_id }, ...('body' in action ? { body: action.body } : {}) };
  await expectOrdinaryAdminRefusal(cell, id, input);
  expect(await stored(), id).toEqual(before);
  if (cell.caller !== 'person' || cell.role !== 'owner' || cell.policy !== 'allow') return;
  await expectAdminMfaRefusals(cell, operator, id, input, async () => {
    expect(await stored(), id).toEqual(before);
  });
  const allowed = await cell.request(id, { ...input, credential: operator.aal2 });
  expect(allowed.status, id).toBe(200);
  expect(await stored(), id).toEqual([expect.objectContaining({ status: action.result, accountId: target.account_id })]);
}])), { browserAuth: true });
