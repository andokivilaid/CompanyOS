import { afterAll, beforeAll, expect } from 'bun:test';
import { creditCodes, creditLedger } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { expectAdminMfaRefusals, expectOrdinaryAdminRefusal, seedMatrixOperator, type MatrixOperator } from './helpers/authorization-admin-fixture';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell as Cell } from './helpers/authorization-http-matrix';
import { localTestDatabaseUrl, removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

let target: SeededProject;
let operator: MatrixOperator;
let removeIdentity: (() => Promise<void>) | undefined;
const code = `MATRIX-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
const codeId = crypto.randomUUID();

beforeAll(async () => {
  localTestDatabaseUrl();
  target = await seedProject('admin-credits-matrix');
  operator = await seedMatrixOperator(target.account_id, cleanup => { removeIdentity = cleanup; });
});

afterAll(async () => {
  try {
    await db.delete(creditCodes).where(eq(creditCodes.codeId, codeId));
    await db.delete(creditCodes).where(eq(creditCodes.code, code));
    if (target) {
      await db.delete(creditLedger).where(eq(creditLedger.accountId, target.account_id));
      await removeSeeded([target]);
    }
  } finally {
    await removeIdentity?.();
  }
});

const creditWrites = {
  'admin.accounts.credits.grant': { amount: 7, type: 'admin_grant' },
  'admin.accounts.credits.debit': { amount: 3, type: 'admin_debit' },
};

registerAuthorizationMatrix('admin-credits', {
  ...Object.fromEntries(Object.entries(creditWrites).map(([id, value]) => [id, async (cell: Cell) => {
    const input = { params: { id: target.account_id }, body: { amount: value.amount, description: 'synthetic matrix' } };
    const stored = async () => db.select().from(creditLedger).where(eq(creditLedger.accountId, target.account_id));
    const before = await stored();
    await expectOrdinaryAdminRefusal(cell, id, input);
    expect(await stored(), id).toEqual(before);
    if (cell.caller !== 'person' || cell.role !== 'owner' || cell.policy !== 'allow') return;
    await expectAdminMfaRefusals(cell, operator, id, input, async () => {
      expect(await stored(), id).toEqual(before);
    });
    const allowed = await cell.request(id, { ...input, credential: operator.aal2 });
    expect(allowed.status, id).toBe(200);
    const after = await stored();
    expect(after).toHaveLength(before.length + 1);
    expect(after).toEqual(expect.arrayContaining([expect.objectContaining({ type: value.type, amount: expect.stringMatching(value.type === 'admin_grant' ? /^7\.0+$/ : /^-3\.0+$/) })]));
  }])),
  'admin.credit_codes.create': async cell => {
    const id = 'admin.credit_codes.create';
    await db.delete(creditCodes).where(eq(creditCodes.code, code));
    const input = { body: { code, amount_usd: 7, max_redemptions: 1 } };
    const stored = async () => db.select().from(creditCodes).where(eq(creditCodes.code, code));
    await expectOrdinaryAdminRefusal(cell, id, input);
    expect(await stored()).toEqual([]);
    if (cell.caller !== 'person' || cell.role !== 'owner' || cell.policy !== 'allow') return;
    await expectAdminMfaRefusals(cell, operator, id, input, async () => {
      expect(await stored()).toEqual([]);
    });
    const allowed = await cell.request(id, { ...input, credential: operator.aal2 });
    expect(allowed.status, id).toBe(201);
    expect(await stored()).toEqual([expect.objectContaining({ code, active: true, maxRedemptions: 1 })]);
  },
  'admin.credit_codes.update': async cell => {
    const id = 'admin.credit_codes.update';
    await db.insert(creditCodes).values({ codeId, code: `${code}-UPDATE`, amountUsd: '4', active: true })
      .onConflictDoUpdate({ target: creditCodes.codeId, set: { active: true } });
    const input = { params: { id: codeId }, body: { active: false } };
    const stored = async () => (await db.select({ active: creditCodes.active }).from(creditCodes).where(eq(creditCodes.codeId, codeId)))[0]?.active;
    await expectOrdinaryAdminRefusal(cell, id, input);
    expect(await stored()).toBe(true);
    if (cell.caller !== 'person' || cell.role !== 'owner' || cell.policy !== 'allow') return;
    await expectAdminMfaRefusals(cell, operator, id, input, async () => {
      expect(await stored()).toBe(true);
    });
    const allowed = await cell.request(id, { ...input, credential: operator.aal2 });
    expect(allowed.status, id).toBe(200);
    expect(await stored()).toBe(false);
  },
}, { browserAuth: true });
