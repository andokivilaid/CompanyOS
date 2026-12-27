import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { billingCustomers, enterpriseContracts } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { expectAdminMfaRefusals, expectOrdinaryAdminRefusal, seedMatrixOperator, type MatrixOperator } from './helpers/authorization-admin-fixture';
import { localTestDatabaseUrl, removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

const calls: Array<{ method: string; input: unknown }> = [];
const stripeAdapter = await import('../shared/stripe');
mock.module('../shared/stripe', () => ({ ...stripeAdapter, getStripe: () => ({
  customers: { retrieve: async (id: string) => { calls.push({ method: 'customer.retrieve', input: id }); return { id }; } },
  products: { search: async (input: unknown) => { calls.push({ method: 'product.search', input }); return { data: [{ id: 'prod_synthetic' }] }; } },
  checkout: { sessions: { create: async (input: unknown) => { calls.push({ method: 'checkout.create', input }); return { id: 'cs_synthetic', url: 'https://checkout.example.test/session' }; } } },
}) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

let target: SeededProject;
let operator: MatrixOperator;
let removeIdentity: (() => Promise<void>) | undefined;
const contractId = crypto.randomUUID();
const ownerId = crypto.randomUUID();

beforeAll(async () => {
  localTestDatabaseUrl();
  target = await seedProject('admin-checkout-matrix');
  operator = await seedMatrixOperator(target.account_id, cleanup => { removeIdentity = cleanup; });
  await db.execute(sql`insert into auth.users (id, email) values (${ownerId}::uuid, 'owner@example.test')`);
  const { accountMembers } = await import('@kortix/db');
  const { insertIntoView } = await import('./helpers/compat-views');
  await insertIntoView(db, accountMembers, { accountId: target.account_id, userId: ownerId, accountRole: 'owner' });
  await db.insert(billingCustomers).values({ accountId: target.account_id, id: 'cus_synthetic', active: true, provider: 'stripe' });
});

afterAll(async () => {
  try {
    if (target) {
      await db.delete(enterpriseContracts).where(eq(enterpriseContracts.accountId, target.account_id));
      await db.delete(billingCustomers).where(eq(billingCustomers.accountId, target.account_id));
      await removeSeeded([target]);
    }
    await db.execute(sql`delete from auth.users where id = ${ownerId}::uuid`);
  } finally {
    await removeIdentity?.();
  }
});

registerAuthorizationMatrix('admin-checkout', {
  'admin.accounts.enterprise_contracts.checkout_link.create': async (cell: AuthorizationMatrixCell) => {
    const id = 'admin.accounts.enterprise_contracts.checkout_link.create';
    await db.delete(enterpriseContracts).where(eq(enterpriseContracts.accountId, target.account_id));
    await db.insert(enterpriseContracts).values({ id: contractId, accountId: target.account_id, status: 'offered', licenseUsd: '17', creditsUsd: '0', termMonths: 12, collection: 'checkout' });
    calls.length = 0;
    const stored = async () => (await db.select().from(enterpriseContracts).where(eq(enterpriseContracts.id, contractId)))[0];
    const before = await stored();
    const input = { params: { id: target.account_id } };
    await expectOrdinaryAdminRefusal(cell, id, input);
    expect(await stored()).toEqual(before);
    expect(calls).toEqual([]);
    if (cell.caller !== 'person' || cell.role !== 'owner' || cell.policy !== 'allow') return;
    await expectAdminMfaRefusals(cell, operator, id, input, async () => {
      expect(await stored()).toEqual(before);
      expect(calls).toEqual([]);
    });
    const allowed = await cell.request(id, { ...input, credential: operator.aal2 });
    expect(allowed.status, id).toBe(200);
    expect(await allowed.json()).toEqual({ checkout_url: 'https://checkout.example.test/session', contract_id: contractId });
    expect(await stored()).toMatchObject({ stripeCheckoutSessionId: 'cs_synthetic', status: 'offered' });
    expect(calls).toEqual([
      { method: 'customer.retrieve', input: 'cus_synthetic' },
      { method: 'product.search', input: { query: "metadata['kortix_product']:'enterprise_license'", limit: 1 } },
      { method: 'checkout.create', input: expect.objectContaining({ customer: 'cus_synthetic', mode: 'subscription', metadata: { account_id: target.account_id, plan_key: 'enterprise', contract_id: contractId }, line_items: [{ quantity: 1, price_data: { currency: 'usd', product: 'prod_synthetic', unit_amount: 1700, recurring: { interval: 'month', interval_count: 12 } } }] }) },
    ]);
  },
}, { browserAuth: true });
