/**
 * Re-encrypt every stored value that only the previous master key opens, so
 * `API_KEY_SECRET_PREVIOUS` can be removed after a rotation
 * (shared/master-key.ts; procedure in
 * .agents/skills/compliance/references/key-management.md).
 *
 * Rows are read in primary-key order and each write is guarded by the primary
 * key AND the old value: a concurrent write to the same value wins and the row
 * is reported `changed`; a write to another column does not disturb it. A dry
 * run reads and decrypts only. No plaintext and no ciphertext leaves this
 * module: the report holds counts.
 */
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../shared/db';
import { masterKeysForReading } from '../shared/master-key';
import { decryptProjectSecret, encryptProjectSecret, rewriteProjectSecretForCurrentKey } from '../projects/surface';
import { rewriteAccountSecretForCurrentKey } from './account-resource';
import { rewriteStorageSecretForCurrentKey } from '../capture/storage-config';
import { resealVapidPrivateKeyForCurrentKey, VAPID_SETTING_KEY } from '../notifications/vapid-keys';

type Rewrite = (context: string, value: string) => string | null;

/**
 * A value under the master key. `pk` and `context` are SQL over the row alias
 * `t`; every name here is a constant, never input.
 */
interface Target {
  /** The report key. */
  name: string;
  table: string;
  /** Text-valued primary key expression over `t`. */
  pk: string;
  /** Expression over `t` that yields the project or account id the value is keyed by. */
  context: string;
  /** A text column, or the jsonb column that holds `jsonKey`. */
  column: string;
  jsonKey?: string;
  rewrite: Rewrite;
}

/**
 * A connection credential, plus the Kortix agent account state some of them
 * carry inside (`ka1.<project>.<sealed>`, connectors/kortix-agent/state.ts):
 * both layers are sealed with the project key, so both move.
 */
export function rewriteConnectionCredential(projectId: string, valueEnc: string): string | null {
  const outerNext = rewriteProjectSecretForCurrentKey(projectId, valueEnc);
  const plain = decryptProjectSecret(projectId, valueEnc);
  let inner = plain;
  if (plain.startsWith('ka1.')) {
    const [prefix, innerProject, ...rest] = plain.split('.');
    const sealed = rest.join('.');
    if (innerProject && sealed) {
      const innerNext = rewriteProjectSecretForCurrentKey(innerProject, sealed);
      if (innerNext) inner = `${prefix}.${innerProject}.${innerNext}`;
    }
  }
  if (outerNext === null && inner === plain) return null;
  return encryptProjectSecret(projectId, inner);
}

const project: Rewrite = rewriteProjectSecretForCurrentKey;
const account: Rewrite = rewriteAccountSecretForCurrentKey;

/** Every stored value under the master key, with the cipher that wrote it. */
export const MASTER_KEY_TARGETS: readonly Target[] = [
  { name: 'project_secrets.value_enc', table: 'project_secrets', pk: 't.secret_id::text', context: 't.project_id', column: 'value_enc', rewrite: project },
  { name: 'project_git_credentials.value_enc', table: 'project_git_credentials', pk: 't.credential_id::text', context: 't.project_id', column: 'value_enc', rewrite: project },
  {
    name: 'connection_credentials.value_enc',
    table: 'connection_credentials',
    pk: 't.credential_id::text',
    context: '(select c.project_id from kortix.connectors c where c.connector_id = t.connector_id)',
    column: 'value_enc',
    rewrite: rewriteConnectionCredential,
  },
  { name: 'connection_oauth_applications.config_enc', table: 'connection_oauth_applications', pk: 't.application_id::text', context: 't.project_id', column: 'config_enc', rewrite: project },
  { name: 'connection_oauth_sessions.pkce_verifier_enc', table: 'connection_oauth_sessions', pk: 't.session_id::text', context: 't.project_id', column: 'pkce_verifier_enc', rewrite: project },
  { name: 'connection_oauth_sessions.device_code_enc', table: 'connection_oauth_sessions', pk: 't.session_id::text', context: 't.project_id', column: 'device_code_enc', rewrite: project },
  { name: 'connector_held_calls.input_enc', table: 'connector_held_calls', pk: 't.execution_id::text', context: 't.project_id', column: 'input_enc', rewrite: project },
  { name: 'browser_accounts.proxy_credentials_enc', table: 'browser_accounts', pk: 't.browser_account_id::text', context: 't.project_id', column: 'proxy_credentials_enc', rewrite: project },
  { name: 'project_signing_keys.private_key_enc', table: 'project_signing_keys', pk: 't.project_id::text', context: 't.project_id', column: 'private_key_enc', rewrite: project },
  {
    name: 'connector_connections.metadata.move_to',
    table: 'connector_connections',
    pk: 't.connection_id::text',
    context: 't.project_id',
    column: 'metadata',
    jsonKey: 'move_to',
    rewrite: project,
  },
  { name: 'account_secret_resources.value_enc', table: 'account_secret_resources', pk: 't.secret_id::text', context: 't.account_id', column: 'value_enc', rewrite: account },
  { name: 'account_github_user_tokens.value_enc', table: 'account_github_user_tokens', pk: 't.token_row_id::text', context: 't.account_id', column: 'value_enc', rewrite: account },
  { name: 'account_github_user_tokens.refresh_value_enc', table: 'account_github_user_tokens', pk: 't.token_row_id::text', context: 't.account_id', column: 'refresh_value_enc', rewrite: account },
  { name: 'claude_subscription_login_flows.code_enc', table: 'claude_subscription_login_flows', pk: 't.flow_id::text', context: 't.account_id', column: 'code_enc', rewrite: account },
  {
    name: 'claude_subscription_logins.value_enc',
    table: 'claude_subscription_logins',
    pk: "(t.account_id::text || ':' || t.user_id::text)",
    context: 't.account_id',
    column: 'value_enc',
    rewrite: account,
  },
  {
    name: 'capture_workspaces.storage.secret_access_key_enc',
    table: 'capture_workspaces',
    pk: 't.account_id::text',
    context: 't.account_id',
    column: 'storage',
    jsonKey: 'secret_access_key_enc',
    rewrite: rewriteStorageSecretForCurrentKey,
  },
];

/** Encrypted columns no code reads or writes today: counted, never rewritten. */
export const MASTER_KEY_UNUSED_COLUMNS: readonly { table: string; column: string }[] = [
  { table: 'gateway_otel_configs', column: 'headers_enc' },
  { table: 'app_convex_instances', column: 'admin_key_enc' },
  { table: 'user_provider_connections', column: 'value_enc' },
];

export interface RewriteCounts {
  /** The current key opens it: nothing to do. */
  current: number;
  /** Only the previous key opens it: rewritten (or would be, in a dry run). */
  rewritten: number;
  /** A concurrent write changed the value first: left as it is. */
  changed: number;
  /** No key opens it. */
  undecryptable: number;
}

export type RewriteReport = Record<string, RewriteCounts>;

const BATCH = 500;

function kortixTable(table: string): SQL {
  return sql`${sql.identifier('kortix')}.${sql.identifier(table)}`;
}

function empty(): RewriteCounts {
  return { current: 0, rewritten: 0, changed: 0, undecryptable: 0 };
}

/** One outcome, counted; `write` runs only on apply and answers whether the guard held. */
async function settle(counts: RewriteCounts, next: () => string | null, write: (value: string) => Promise<boolean>, apply: boolean) {
  let value: string | null;
  try {
    value = next();
  } catch {
    counts.undecryptable += 1;
    return;
  }
  if (value === null) {
    counts.current += 1;
    return;
  }
  if (!apply || (await write(value))) counts.rewritten += 1;
  else counts.changed += 1;
}

async function rewriteTarget(target: Target, apply: boolean): Promise<RewriteCounts> {
  const counts = empty();
  const table = kortixTable(target.table);
  const pk = sql.raw(target.pk);
  const context = sql.raw(target.context);
  const column = sql.identifier(target.column);
  const value = target.jsonKey ? sql`(t.${column}->>${target.jsonKey})` : sql`t.${column}`;
  let after = '';
  for (;;) {
    const rows = (await db.execute(sql`
      select ${pk} as id, ${context}::text as context, ${value} as value
      from ${table} t
      where coalesce(${value}, '') <> '' and ${pk} > ${after}
      order by ${pk}
      limit ${BATCH}
    `)) as unknown as { id: string; context: string | null; value: string }[];
    for (const row of rows) {
      if (!row.context) {
        counts.undecryptable += 1;
        continue;
      }
      await settle(
        counts,
        () => target.rewrite(row.context!, row.value),
        async (next) => {
          const set = target.jsonKey
            ? sql`${column} = jsonb_set(t.${column}, ${`{${target.jsonKey}}`}::text[], to_jsonb(${next}::text))`
            : sql`${column} = ${next}`;
          const updated = (await db.execute(sql`
            update ${table} as t set ${set}
            where ${pk} = ${row.id} and ${value} = ${row.value}
            returning 1 as ok
          `)) as unknown as unknown[];
          return updated.length === 1;
        },
        apply,
      );
    }
    if (rows.length < BATCH) return counts;
    after = rows[rows.length - 1]!.id;
  }
}

async function rewriteVapid(apply: boolean): Promise<RewriteCounts> {
  const counts = empty();
  const rows = (await db.execute(sql`
    select value->>'private_key_enc' as value from kortix.platform_settings
    where key = ${VAPID_SETTING_KEY} and coalesce(value->>'private_key_enc', '') <> ''
  `)) as unknown as { value: string }[];
  for (const row of rows) {
    await settle(
      counts,
      () => resealVapidPrivateKeyForCurrentKey(row.value),
      async (next) => {
        const updated = (await db.execute(sql`
          update kortix.platform_settings
          set value = jsonb_set(value, '{private_key_enc}', to_jsonb(${next}::text))
          where key = ${VAPID_SETTING_KEY} and value->>'private_key_enc' = ${row.value}
          returning 1 as ok
        `)) as unknown as unknown[];
        return updated.length === 1;
      },
      apply,
    );
  }
  return counts;
}

/** Row counts of the unused encrypted columns, so an operator sees whether they hold anything. */
async function countUnused(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const { table, column } of MASTER_KEY_UNUSED_COLUMNS) {
    const [row] = (await db.execute(sql`
      select count(*)::int as n from ${kortixTable(table)}
      where ${sql.identifier(column)} is not null and ${sql.identifier(column)} <> ''
    `)) as unknown as { n: number }[];
    out[`${table}.${column}`] = row?.n ?? 0;
  }
  return out;
}

/**
 * Rewrite (or, without `apply`, only classify) every value under the master
 * key. Refuses to run without a previous key: there is nothing to move.
 */
export async function rewriteMasterKeyValues(input: { apply: boolean }): Promise<{ report: RewriteReport; unused: Record<string, number> }> {
  if (masterKeysForReading().length < 2) {
    throw new Error('API_KEY_SECRET_PREVIOUS is not set: there is no previous master key to move values from');
  }
  const report: RewriteReport = {};
  for (const target of MASTER_KEY_TARGETS) report[target.name] = await rewriteTarget(target, input.apply);
  report['platform_settings.web_push_vapid.private_key_enc'] = await rewriteVapid(input.apply);
  return { report, unused: await countUnused() };
}
