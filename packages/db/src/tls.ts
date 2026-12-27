import { SUPABASE_ROOT_CAS } from './supabase-ca';

/**
 * Whether a connection to `databaseUrl` must use TLS. Supabase hosts always
 * accept TLS, so connections to them require it; without this, postgres.js and
 * pg connect in plaintext. An explicit `sslmode`/`ssl` in the URL wins, and
 * local or self-hosted databases are unchanged.
 */
export function requiresTls(databaseUrl: string): boolean {
  try {
    const url = new URL(databaseUrl);
    if (url.searchParams.has('sslmode') || url.searchParams.has('ssl')) return false;
    return /\.supabase\.(co|com)$/i.test(url.hostname);
  } catch {
    return false;
  }
}

/**
 * postgres.js `ssl` for a connection that `requiresTls` selects. The server
 * must present a certificate that chains to a Supabase root CA and names the
 * host it was dialled as. `ssl: 'require'` encrypted but accepted any server.
 * A fresh object each call: the driver may keep a reference to it.
 */
export function supabaseTls(): { ca: string[]; rejectUnauthorized: true } {
  return { ca: [...SUPABASE_ROOT_CAS], rejectUnauthorized: true };
}

/**
 * The same check for `pg` (the migration runner), which reads TLS from the
 * connection string: `verify-full` against the PEM bundle at `caFile`.
 */
export function verifiedSupabaseUrl(databaseUrl: string, caFile: string): string {
  const separator = databaseUrl.includes('?') ? '&' : '?';
  return `${databaseUrl}${separator}sslmode=verify-full&sslrootcert=${encodeURIComponent(caFile)}`;
}
