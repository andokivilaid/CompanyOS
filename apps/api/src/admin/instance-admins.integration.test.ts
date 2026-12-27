/**
 * Integration test (real local DB): instance admins granted by user id.
 *
 * The server-config allowlist never matches an SSO identity (KRTX-1715), so a
 * `platform_user_roles` row is the one way an SSO user becomes an instance
 * admin, and with it the one way an SSO user creates a workspace where
 * `KORTIX_RESTRICT_ACCOUNT_CREATION` is on.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { config } from '../config';
import { newWorkspaceRestriction } from '../projects/new-workspace';
import { db } from '../shared/db';
import { getPlatformRole } from '../shared/platform-roles';
import {
  canManageInstanceAdmins,
  grantInstanceAdmin,
  listInstanceAdmins,
  revokeInstanceAdmin,
  searchInstanceUsers,
} from './instance-admins';

const RUN = crypto.randomUUID().slice(0, 8);
const ORIGINAL_ALLOWLIST = process.env.KORTIX_PLATFORM_ADMIN_EMAILS;
const ORIGINAL_RESTRICT = config.KORTIX_RESTRICT_ACCOUNT_CREATION;
const created: string[] = [];

async function passwordUser(email: string): Promise<string> {
  const id = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, is_sso_user, raw_app_meta_data)
    values (${id}::uuid, ${email}, false, '{"provider":"email","providers":["email"]}'::jsonb)`);
  created.push(id);
  return id;
}

/**
 * An SSO user signed in through the IdP of a Kortix account named `accountName`.
 * `verified`: that account proved control of `example.test`, so the email is trusted.
 */
async function ssoUser(email: string, accountName: string, verified = false): Promise<string> {
  const id = crypto.randomUUID();
  const idp = crypto.randomUUID();
  const accountId = crypto.randomUUID();
  await db.execute(sql`insert into kortix.accounts (account_id, name) values (${accountId}::uuid, ${accountName})`);
  await db.execute(sql`
    insert into kortix.account_sso_providers (account_id, supabase_sso_provider_id, name, primary_domain, domain_verified_at)
    values (${accountId}::uuid, ${idp}::uuid, 'IdP', 'example.test', ${verified ? sql`now()` : sql`null`})`);
  await db.execute(sql`
    insert into auth.users (id, email, is_sso_user, raw_app_meta_data)
    values (${id}::uuid, ${email}, true, ${JSON.stringify({ provider: `sso:${idp}`, providers: [`sso:${idp}`] })}::jsonb)`);
  created.push(id);
  return id;
}

let operator: string;
let operatorEmail: string;

beforeAll(async () => {
  operatorEmail = `operator-${RUN}@example.test`;
  operator = await passwordUser(operatorEmail);
  process.env.KORTIX_PLATFORM_ADMIN_EMAILS = `${operatorEmail},not-signed-up-${RUN}@example.test`;
});

afterAll(async () => {
  if (ORIGINAL_ALLOWLIST === undefined) delete process.env.KORTIX_PLATFORM_ADMIN_EMAILS;
  else process.env.KORTIX_PLATFORM_ADMIN_EMAILS = ORIGINAL_ALLOWLIST;
  (config as { KORTIX_RESTRICT_ACCOUNT_CREATION: boolean }).KORTIX_RESTRICT_ACCOUNT_CREATION = ORIGINAL_RESTRICT;
  for (const id of created) {
    await db.execute(sql`delete from kortix.platform_user_roles where account_id = ${id}::uuid`);
    await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
  }
});

describe('instance admins', () => {
  test('an SSO user granted by id is an admin and creates workspaces on a restricted server', async () => {
    (config as { KORTIX_RESTRICT_ACCOUNT_CREATION: boolean }).KORTIX_RESTRICT_ACCOUNT_CREATION = true;
    const member = await ssoUser(`member-${RUN}@example.test`, `Acme ${RUN}`);

    expect(await getPlatformRole(member)).toBe('user');
    expect((await newWorkspaceRestriction(member))?.status).toBe(403);

    // An IdP that never proved the domain only asserted this email: one call never grants it.
    expect(await grantInstanceAdmin(member, operator)).toEqual({ ok: false, code: 'instance_admin_email_unverified' });
    expect(await getPlatformRole(member)).toBe('user');

    expect(await grantInstanceAdmin(member, operator, { allowUnverifiedEmail: true })).toMatchObject({
      ok: true,
      emailTrusted: false,
    });

    expect(await getPlatformRole(member)).toBe('admin');
    expect(await newWorkspaceRestriction(member)).toBeNull();
  });

  test('an SSO user whose account verified the domain is trusted and granted in one call', async () => {
    const member = await ssoUser(`verified-${RUN}@example.test`, `Verified ${RUN}`, true);
    expect(await grantInstanceAdmin(member, operator)).toMatchObject({ ok: true, emailTrusted: true });
    expect(await getPlatformRole(member)).toBe('admin');
  });

  test('the list shows config and granted admins, with whose SSO signs each in', async () => {
    const member = await ssoUser(`listed-${RUN}@example.test`, `Listed ${RUN}`);
    await grantInstanceAdmin(member, operator, { allowUnverifiedEmail: true });

    const admins = await listInstanceAdmins();
    expect(admins.find((a) => a.user_id === member)).toMatchObject({
      email: `listed-${RUN}@example.test`,
      sso: true,
      sso_account_name: `Listed ${RUN}`,
      email_trusted: false,
      role: 'admin',
      from_config: false,
      granted: true,
      granted_by_email: operatorEmail,
    });
    expect(admins.find((a) => a.user_id === operator)).toMatchObject({ from_config: true, granted: false, sso: false });
    expect(admins.find((a) => a.email === `not-signed-up-${RUN}@example.test`)).toMatchObject({
      user_id: null,
      from_config: true,
    });
  });

  test('the picker finds SSO and password users by part of their email', async () => {
    const sso = await ssoUser(`picker-${RUN}@example.test`, `Picker ${RUN}`);
    const users = await searchInstanceUsers(`picker-${RUN}`);
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({
      user_id: sso,
      email: `picker-${RUN}@example.test`,
      sso: true,
      sso_account_name: `Picker ${RUN}`,
      email_trusted: false,
      is_admin: false,
    });
    expect(users[0].sso_account_id).toMatch(/^[0-9a-f-]{36}$/);
    expect((await searchInstanceUsers(`operator-${RUN}`))[0]).toMatchObject({ user_id: operator, is_admin: true });
    // LIKE wildcards in the query match themselves only.
    expect(await searchInstanceUsers(`%${RUN}%`)).toEqual([]);
  });

  test('every admin manages admins on a self-host; only a super admin with billing on', () => {
    const mutable = config as { KORTIX_BILLING_INTERNAL_ENABLED: boolean };
    const original = mutable.KORTIX_BILLING_INTERNAL_ENABLED;
    try {
      mutable.KORTIX_BILLING_INTERNAL_ENABLED = false;
      expect([canManageInstanceAdmins('admin'), canManageInstanceAdmins('super_admin')]).toEqual([true, true]);
      mutable.KORTIX_BILLING_INTERNAL_ENABLED = true;
      expect([canManageInstanceAdmins('admin'), canManageInstanceAdmins('super_admin')]).toEqual([false, true]);
    } finally {
      mutable.KORTIX_BILLING_INTERNAL_ENABLED = original;
    }
  });

  test('granting an unknown user is refused', async () => {
    expect(await grantInstanceAdmin(crypto.randomUUID(), operator)).toEqual({ ok: false, code: 'user_not_found' });
  });

  test('revoke refuses the caller, a config admin and, for an admin, a super admin', async () => {
    const admin = await passwordUser(`admin-${RUN}@example.test`);
    await grantInstanceAdmin(admin, operator, { allowUnverifiedEmail: true });
    const superAdmin = await passwordUser(`super-${RUN}@example.test`);
    await db.execute(sql`insert into kortix.platform_user_roles (account_id, role) values (${superAdmin}::uuid, 'super_admin')`);

    expect(await revokeInstanceAdmin(admin, { userId: admin, role: 'admin' })).toEqual({
      ok: false,
      code: 'instance_admin_self',
    });
    expect(await revokeInstanceAdmin(operator, { userId: admin, role: 'admin' })).toEqual({
      ok: false,
      code: 'instance_admin_from_config',
    });
    expect(await revokeInstanceAdmin(superAdmin, { userId: admin, role: 'admin' })).toEqual({
      ok: false,
      code: 'instance_admin_super_admin',
    });
    // Granting never demotes a super admin.
    await grantInstanceAdmin(superAdmin, operator, { allowUnverifiedEmail: true });
    expect(await getPlatformRole(superAdmin)).toBe('super_admin');

    expect(await revokeInstanceAdmin(admin, { userId: operator, role: 'admin' })).toEqual({ ok: true });
    expect(await getPlatformRole(admin)).toBe('user');
    expect(await revokeInstanceAdmin(admin, { userId: operator, role: 'admin' })).toEqual({
      ok: false,
      code: 'instance_admin_not_found',
    });
  });
});
