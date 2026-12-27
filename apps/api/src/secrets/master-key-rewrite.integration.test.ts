/**
 * The master-key rewrite job on migrated PostgreSQL: values written under the
 * previous key are re-encrypted under the current one, values already on the
 * current key are untouched, a second run rewrites nothing, and once the
 * previous key is gone every value still decrypts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountSecretResources, accounts, captureTenants, platformSettings, projectSecrets, projects } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { decryptProjectSecret, encryptProjectSecret } from '../projects/secrets/envelope';
import { loadOrCreateVapidKeys, VAPID_SETTING_KEY } from '../notifications/vapid-keys';
import { decryptStorageSecret, encryptStorageSecret } from '../capture/storage-config';
import { decryptAccountSecret, encryptAccountSecret } from './account-resource';
import { rewriteMasterKeyValues } from './master-key-rewrite';

const accountId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const OLD_KEY = config.API_KEY_SECRET;
const NEW_KEY = `${OLD_KEY}-rotated-to-a-new-256-bit-key`;

beforeAll(async () => {
  await db.insert(accounts).values({ accountId, name: 'synthetic-master-key-rewrite' });
  await db.insert(projects).values({
    projectId, accountId, name: 'synthetic-master-key', splitPending: true, repoUrl: `file:///nonexistent/${projectId}.git`,
  });
});

afterAll(async () => {
  config.API_KEY_SECRET = OLD_KEY;
  config.API_KEY_SECRET_PREVIOUS = '';
  await db.delete(projectSecrets).where(eq(projectSecrets.projectId, projectId));
  await db.delete(accountSecretResources).where(eq(accountSecretResources.accountId, accountId));
  await db.delete(platformSettings).where(eq(platformSettings.key, VAPID_SETTING_KEY));
  await db.delete(captureTenants).where(eq(captureTenants.accountId, accountId));
  await db.delete(projects).where(eq(projects.projectId, projectId));
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
});

async function projectValue(identifier: string) {
  const [row] = await db.select({ valueEnc: projectSecrets.valueEnc }).from(projectSecrets).where(eq(projectSecrets.identifier, identifier));
  return row!.valueEnc;
}

describe('rewriteMasterKeyValues on migrated PostgreSQL', () => {
  test('moves every previous-key value to the current key, idempotently', async () => {
    // Before the rotation: two project secrets, one account secret, the VAPID pair.
    await db.insert(projectSecrets).values([
      { projectId, identifier: 'SYNTHETIC_OLD', name: 'SYNTHETIC_OLD', valueEnc: encryptProjectSecret(projectId, 'old-value') },
      { projectId, identifier: 'SYNTHETIC_BROKEN', name: 'SYNTHETIC_BROKEN', valueEnc: 'v1:not:a:value' },
    ]);
    const [resource] = await db.insert(accountSecretResources).values({
      accountId, name: 'synthetic-account-secret', label: 'Synthetic account secret', consumer: 'llm_gateway', strategy: 'broker', createdBy: crypto.randomUUID(), valueEnc: encryptAccountSecret(accountId, 'account-value'),
    } as typeof accountSecretResources.$inferInsert).returning({ valueEnc: accountSecretResources.valueEnc });
    const vapidBefore = await loadOrCreateVapidKeys(db);
    await db.insert(captureTenants).values({
      accountId, storage: { bucket: 'synthetic', secret_access_key_enc: encryptStorageSecret(accountId, 'storage-value') },
    } as typeof captureTenants.$inferInsert);

    // The rotation: a new current key, the old one kept as previous.
    config.API_KEY_SECRET = NEW_KEY;
    config.API_KEY_SECRET_PREVIOUS = OLD_KEY;
    await db.insert(projectSecrets).values({
      projectId, identifier: 'SYNTHETIC_NEW', name: 'SYNTHETIC_NEW', valueEnc: encryptProjectSecret(projectId, 'new-value'),
    });
    const newValueBefore = await projectValue('SYNTHETIC_NEW');

    const oldValueBefore = await projectValue('SYNTHETIC_OLD');
    const dry = await rewriteMasterKeyValues({ apply: false });
    expect(dry.report['project_secrets.value_enc']).toMatchObject({ rewritten: 1, current: 1, undecryptable: 1 });
    expect(await projectValue('SYNTHETIC_OLD')).toBe(oldValueBefore);

    const applied = await rewriteMasterKeyValues({ apply: true });
    expect(applied.report['project_secrets.value_enc']).toMatchObject({ rewritten: 1, current: 1, undecryptable: 1, changed: 0 });
    expect(applied.report['account_secret_resources.value_enc']!.rewritten).toBeGreaterThanOrEqual(1);
    expect(applied.report['platform_settings.web_push_vapid.private_key_enc']).toMatchObject({ rewritten: 1 });
    expect(applied.report['capture_workspaces.storage.secret_access_key_enc']).toMatchObject({ rewritten: 1 });
    expect(await projectValue('SYNTHETIC_NEW')).toBe(newValueBefore);
    expect(await projectValue('SYNTHETIC_OLD')).not.toBe(oldValueBefore);

    const again = await rewriteMasterKeyValues({ apply: true });
    for (const counts of Object.values(again.report)) expect(counts.rewritten).toBe(0);

    // The previous key is gone: everything still opens with the current key alone.
    config.API_KEY_SECRET_PREVIOUS = '';
    expect(decryptProjectSecret(projectId, await projectValue('SYNTHETIC_OLD'))).toBe('old-value');
    expect(decryptProjectSecret(projectId, await projectValue('SYNTHETIC_NEW'))).toBe('new-value');
    const [accountRow] = await db.select({ valueEnc: accountSecretResources.valueEnc }).from(accountSecretResources)
      .where(eq(accountSecretResources.accountId, accountId));
    expect(accountRow!.valueEnc).not.toBe(resource!.valueEnc);
    expect(decryptAccountSecret(accountId, accountRow!.valueEnc)).toBe('account-value');
    const [tenant] = await db.select({ storage: captureTenants.storage }).from(captureTenants).where(eq(captureTenants.accountId, accountId));
    expect(tenant!.storage.bucket).toBe('synthetic');
    expect(decryptStorageSecret(accountId, tenant!.storage.secret_access_key_enc as string)).toBe('storage-value');
    const vapidAfter = await loadOrCreateVapidKeys(db);
    expect(vapidAfter.publicKey).toBe(vapidBefore.publicKey);
    expect(vapidAfter.privateKey.export({ format: 'jwk' })).toEqual(vapidBefore.privateKey.export({ format: 'jwk' }));
  });

  test('refuses to run without a previous key', async () => {
    config.API_KEY_SECRET = NEW_KEY;
    config.API_KEY_SECRET_PREVIOUS = '';
    await expect(rewriteMasterKeyValues({ apply: false })).rejects.toThrow('API_KEY_SECRET_PREVIOUS is not set');
  });
});
