import { afterAll, beforeAll, expect } from 'bun:test';
import { impersonationGrants, platformUserRoles } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { expectAdminMfaRefusals, expectOrdinaryAdminRefusal, seedMatrixOperator, type MatrixOperator } from './helpers/authorization-admin-fixture';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { localTestDatabaseUrl, removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

let target: SeededProject;
let operator: MatrixOperator;
let removeIdentity: (() => Promise<void>) | undefined;
const memberId = crypto.randomUUID();
const grantId = crypto.randomUUID();

beforeAll(async () => {
  localTestDatabaseUrl();
  target = await seedProject('admin-identity-matrix');
  operator = await seedMatrixOperator(target.account_id, cleanup => { removeIdentity = cleanup; });
  await db.execute(sql`insert into auth.users (id, email) values (${memberId}::uuid, ${`${memberId}@example.test`})`);
});

afterAll(async () => {
  try {
    await db.delete(platformUserRoles).where(eq(platformUserRoles.accountId, memberId));
    if (target) {
      await db.delete(impersonationGrants).where(eq(impersonationGrants.targetAccountId, target.account_id));
      await removeSeeded([target]);
    }
    await db.execute(sql`delete from auth.users where id = ${memberId}::uuid`);
  } finally {
    await removeIdentity?.();
  }
});

registerAuthorizationMatrix('admin-identity', {
  ...Object.fromEntries(['set', 'remove'].map(verb => {
    const id = `admin.instance_admins.${verb}`;
    return [id, async (cell: import('./helpers/authorization-http-matrix').AuthorizationMatrixCell) => {
      await db.delete(platformUserRoles).where(eq(platformUserRoles.accountId, memberId));
      if (verb === 'remove') await db.insert(platformUserRoles).values({ accountId: memberId, role: 'admin' });
      const input = { params: { userId: memberId }, ...(verb === 'set' ? { body: { allow_unverified_email: true } } : {}) };
      const stored = async () => db.select().from(platformUserRoles).where(eq(platformUserRoles.accountId, memberId));
      const before = await stored();
      await expectOrdinaryAdminRefusal(cell, id, input);
      expect(await stored()).toEqual(before);
      if (cell.caller !== 'person' || cell.role !== 'owner' || cell.policy !== 'allow') return;
      await expectAdminMfaRefusals(cell, operator, id, input, async () => {
        expect(await stored()).toEqual(before);
      });
      const allowed = await cell.request(id, { ...input, credential: operator.aal2 });
      expect(allowed.status, id).toBe(200);
      expect(await stored()).toEqual(verb === 'set' ? [expect.objectContaining({ accountId: memberId, role: 'admin' })] : []);
    }];
  })),
  'admin.impersonations.start': async cell => {
    const id = 'admin.impersonations.start';
    await db.delete(impersonationGrants).where(eq(impersonationGrants.targetAccountId, target.account_id));
    const input = { body: { account_id: target.account_id, reason: 'synthetic matrix' } };
    const stored = async () => db.select().from(impersonationGrants).where(eq(impersonationGrants.targetAccountId, target.account_id));
    await expectOrdinaryAdminRefusal(cell, id, input);
    expect(await stored()).toEqual([]);
    if (cell.caller !== 'person' || cell.role !== 'owner' || cell.policy !== 'allow') return;
    await expectAdminMfaRefusals(cell, operator, id, input, async () => {
      expect(await stored()).toEqual([]);
    });
    const allowed = await cell.request(id, { ...input, credential: operator.aal2 });
    expect(allowed.status, id).toBe(200);
    expect(await stored()).toEqual([expect.objectContaining({ adminUserId: operator.id, targetAccountId: target.account_id, reason: 'synthetic matrix', revokedAt: null })]);
  },
  'admin.impersonations.end': async cell => {
    const id = 'admin.impersonations.end';
    await db.insert(impersonationGrants).values({ id: grantId, adminUserId: operator.id, targetAccountId: target.account_id, expiresAt: new Date(Date.now() + 60_000) })
      .onConflictDoUpdate({ target: impersonationGrants.id, set: { revokedAt: null } });
    const input = { params: { grantId } };
    const stored = async () => (await db.select({ revokedAt: impersonationGrants.revokedAt }).from(impersonationGrants).where(eq(impersonationGrants.id, grantId)))[0]?.revokedAt;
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
}, { browserAuth: true });
