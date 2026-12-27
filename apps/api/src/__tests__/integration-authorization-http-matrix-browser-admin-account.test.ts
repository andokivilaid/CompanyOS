import { afterAll, beforeAll, expect } from 'bun:test';
import { accountMembers, accountSsoProviders, creditAccounts } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { accountRoleFor } from '../iam/read-models';
import { assignRole, SYSTEM_ACTOR } from '../iam/assignments';
import { db } from '../shared/db';
import { expectAdminMfaRefusals, expectOrdinaryAdminRefusal, seedMatrixOperator, type MatrixOperator } from './helpers/authorization-admin-fixture';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell as Cell } from './helpers/authorization-http-matrix';
import { insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl, removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

let target: SeededProject;
let operator: MatrixOperator;
let removeIdentity: (() => Promise<void>) | undefined;
const memberId = crypto.randomUUID();
const ssoId = crypto.randomUUID();

beforeAll(async () => {
  localTestDatabaseUrl();
  target = await seedProject('admin-account-matrix');
  operator = await seedMatrixOperator(target.account_id, cleanup => { removeIdentity = cleanup; });
  await db.execute(sql`insert into auth.users (id, email) values (${memberId}::uuid, ${`${memberId}@example.test`})`);
  await insertIntoView(db, accountMembers, { accountId: target.account_id, userId: memberId, accountRole: 'member' });
  await db.insert(accountSsoProviders).values({ ssoProviderId: ssoId, accountId: target.account_id, supabaseSsoProviderId: crypto.randomUUID(), name: 'synthetic', primaryDomain: 'matrix.example.test' });
});

afterAll(async () => {
  try {
    if (target) {
      await db.delete(accountSsoProviders).where(eq(accountSsoProviders.ssoProviderId, ssoId));
      await removeSeeded([target]);
    }
    await db.execute(sql`delete from auth.users where id = ${memberId}::uuid`);
  } finally {
    await removeIdentity?.();
  }
});

const actions = {
  'admin.accounts.tier.set': { body: { tier: 'credits', monthly_usd: 13 }, field: 'tier', expected: 'credits' },
  'admin.accounts.overrides.update': { body: { driveProjectBytes: { value: 12345 } }, field: 'entitlementOverrides', expected: { driveProjectBytes: { value: 12345 } } },
};

registerAuthorizationMatrix('admin-account', {
  ...Object.fromEntries(Object.entries(actions).map(([id, action]) => [id, async (cell: Cell) => {
    const input = { params: { id: target.account_id }, body: action.body };
    await db.delete(creditAccounts).where(eq(creditAccounts.accountId, target.account_id));
    const stored = async () => (await db.select().from(creditAccounts).where(eq(creditAccounts.accountId, target.account_id)))[0];
    const before = await stored();
    await expectOrdinaryAdminRefusal(cell, id, input);
    expect(await stored(), id).toEqual(before);
    if (cell.caller !== 'person' || cell.role !== 'owner' || cell.policy !== 'allow') return;
    await expectAdminMfaRefusals(cell, operator, id, input, async () => {
      expect(await stored(), id).toEqual(before);
    });
    const allowed = await cell.request(id, { ...input, credential: operator.aal2 });
    expect(allowed.status, id).toBe(200);
    expect(await stored(), id).toMatchObject({ [action.field]: action.expected });
  }])),
  'admin.accounts.sso_domain_verification.set': async cell => {
    const id = 'admin.accounts.sso_domain_verification.set';
    await db.update(accountSsoProviders).set({ domainVerifiedAt: null }).where(eq(accountSsoProviders.ssoProviderId, ssoId));
    const input = { params: { id: target.account_id }, body: { verified: true } };
    const stored = async () => (await db.select({ domainVerifiedAt: accountSsoProviders.domainVerifiedAt }).from(accountSsoProviders).where(eq(accountSsoProviders.ssoProviderId, ssoId)))[0]?.domainVerifiedAt;
    await expectOrdinaryAdminRefusal(cell, id, input);
    expect(await stored()).toBeNull();
    if (cell.caller !== 'person' || cell.role !== 'owner' || cell.policy !== 'allow') return;
    await expectAdminMfaRefusals(cell, operator, id, input, async () => {
      expect(await stored()).toBeNull();
    });
    const allowed = await cell.request(id, { ...input, credential: operator.aal2 });
    expect(allowed.status, id).toBe(200);
    expect(await stored()).toBeInstanceOf(Date);
  },
  'admin.accounts.members.role.set': async cell => {
    const id = 'admin.accounts.members.role.set';
    const input = { params: { id: target.account_id, userId: memberId }, body: { role: 'admin' } };
    await assignRole(SYSTEM_ACTOR, target.account_id, { principal: { type: 'user', id: memberId }, roleKey: 'member', scope: { type: 'account' }, source: 'system', exclusive: true });
    const stored = () => accountRoleFor(target.account_id, memberId);
    await expectOrdinaryAdminRefusal(cell, id, input);
    expect(await stored()).toBe('member');
    if (cell.caller !== 'person' || cell.role !== 'owner' || cell.policy !== 'allow') return;
    await expectAdminMfaRefusals(cell, operator, id, input, async () => {
      expect(await stored()).toBe('member');
    });
    const allowed = await cell.request(id, { ...input, credential: operator.aal2 });
    expect(allowed.status, id).toBe(200);
    expect(await stored()).toBe('admin');
  },
}, { browserAuth: true });
