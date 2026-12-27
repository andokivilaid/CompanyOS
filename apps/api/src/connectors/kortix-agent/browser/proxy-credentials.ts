/**
 * A Browser account's custom proxy credentials live ON the account row
 * (`browser_accounts.proxy_credentials_enc`), sealed with the project secret
 * envelope. They are not a project secret:
 *
 *   - Written only by the Browser account routes (`POST`/`PATCH
 *     /browser-accounts`), which enforce the account's manage gate. The generic
 *     secrets routes cannot reach the column, so holding `project.secret.write`
 *     does not let anyone repoint an account's network exit.
 *   - Read only here, for the browser server path that opens that account
 *     (`ensureBrowser`). No secrets list, no secret handle, no connector
 *     binding and no `kortix.yaml` entry names it, so no other connector can
 *     resolve it and no member can enumerate it.
 *   - Never in `settings`, the API view or a log. Platinum receives it in the
 *     create body only, stores it encrypted and never returns it.
 *
 * Older rows kept the credentials in a connector-scoped project secret named
 * `BROWSER_PROXY_<id>` (and its name in `settings.custom_proxy.secret`).
 * `migrateLegacyProxySecrets` moves each into the column, deletes the secret,
 * then clears the name. Every step is idempotent, so a crash between them is
 * finished by the next pass.
 */
import { and, eq, isNull, sql } from 'drizzle-orm';
import { browserAccounts, projectSecrets } from '@kortix/db';
import { logger } from '../../../lib/logger';
import { decryptProjectSecret, encryptProjectSecret } from '../../../projects/surface';
import { db } from '../../../shared/db';
import { type CustomProxyCredentials, readCustomProxySecret } from './settings';

type AccountRow = typeof browserAccounts.$inferSelect;

/** The legacy project secret's name for one account: stable, uppercase, no PII. */
export function legacyProxySecretName(browserAccountId: string): string {
  return `BROWSER_PROXY_${browserAccountId.replace(/-/g, '').slice(0, 12).toUpperCase()}`;
}

/** The credentials sealed for storage in `proxy_credentials_enc`. */
export function sealProxyCredentials(projectId: string, credentials: CustomProxyCredentials): string {
  return encryptProjectSecret(projectId, JSON.stringify(credentials));
}

/** The account's credentials, or null when none are stored or they cannot be opened. */
export function openProxyCredentials(row: Pick<AccountRow, 'projectId' | 'proxyCredentialsEnc'>): CustomProxyCredentials | null {
  if (!row.proxyCredentialsEnc) return null;
  try {
    return readCustomProxySecret(decryptProjectSecret(row.projectId, row.proxyCredentialsEnc));
  } catch {
    return null;
  }
}

/** The legacy secret name a row still carries, only when it is the one Kortix generated for that account. */
function legacySecretOf(row: Pick<AccountRow, 'browserAccountId' | 'settings'>): string | null {
  const custom = (row.settings as { custom_proxy?: { secret?: unknown } | null } | null)?.custom_proxy;
  return custom && typeof custom.secret === 'string' && custom.secret === legacyProxySecretName(row.browserAccountId) ? custom.secret : null;
}

const hasLegacyName = sql`${browserAccounts.settings} -> 'custom_proxy' ->> 'secret' IS NOT NULL`;

/**
 * Move one row's legacy proxy secret onto the row. Returns the row as it is
 * after. The secret's server must equal the server the row displays: a value
 * somebody replaced through the secrets route is dropped, never adopted.
 */
export async function migrateLegacyProxyRow(row: AccountRow): Promise<AccountRow> {
  const raw = (row.settings as { custom_proxy?: { secret?: unknown } | null } | null)?.custom_proxy?.secret;
  if (typeof raw !== 'string') return row;
  const name = legacySecretOf(row);
  let current = row;
  if (name) {
    if (!row.proxyCredentialsEnc) {
      const [secret] = await db
        .select({ valueEnc: projectSecrets.valueEnc })
        .from(projectSecrets)
        .where(and(eq(projectSecrets.projectId, row.projectId), eq(projectSecrets.identifier, name), isNull(projectSecrets.ownerUserId)))
        .limit(1);
      let credentials: CustomProxyCredentials | null = null;
      try {
        credentials = secret ? readCustomProxySecret(decryptProjectSecret(row.projectId, secret.valueEnc)) : null;
      } catch {
        credentials = null;
      }
      const displayed = (row.settings as { custom_proxy?: { server?: unknown } | null }).custom_proxy?.server;
      if (credentials && credentials.server === displayed) {
        // Compare-and-set: a credential stored through the account route since the read wins.
        await db
          .update(browserAccounts)
          .set({ proxyCredentialsEnc: sealProxyCredentials(row.projectId, credentials), updatedAt: new Date() })
          .where(and(eq(browserAccounts.browserAccountId, row.browserAccountId), isNull(browserAccounts.proxyCredentialsEnc)));
      }
    }
    await db
      .delete(projectSecrets)
      .where(and(eq(projectSecrets.projectId, row.projectId), eq(projectSecrets.identifier, name), isNull(projectSecrets.ownerUserId)));
  }
  // Clear the name only after the secret is gone (a crash before this retries the pass).
  const [cleared] = await db
    .update(browserAccounts)
    .set({ settings: sql`${browserAccounts.settings} #- '{custom_proxy,secret}'` })
    .where(and(eq(browserAccounts.browserAccountId, row.browserAccountId), hasLegacyName))
    .returning();
  if (cleared) current = cleared;
  else {
    const [again] = await db.select().from(browserAccounts).where(eq(browserAccounts.browserAccountId, row.browserAccountId)).limit(1);
    if (again) current = again;
  }
  return current;
}

/** The worker tick's pass: every row that still names a legacy proxy secret. */
export async function migrateLegacyProxySecrets(limit = 50): Promise<number> {
  const rows = await db.select().from(browserAccounts).where(hasLegacyName).limit(limit);
  let moved = 0;
  for (const row of rows) {
    try {
      await migrateLegacyProxyRow(row);
      moved += 1;
    } catch (error) {
      logger.warn('[browser-connector] moving a proxy secret onto its account failed; the next tick retries', {
        browserAccountId: row.browserAccountId,
        error: String(error),
      });
    }
  }
  return moved;
}
