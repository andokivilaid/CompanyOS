/**
 * TLS for a flow's own database client. A local database (localhost,
 * 127.0.0.1) takes a plain connection. Staging and prod refuse one
 * (`ESSLREQUIRED`), so every other host gets TLS without a CA pin, the same
 * rule as `gcDbSsl` and the `database-project` fixture.
 */
export function dbSsl(conn: string | null | undefined): false | { rejectUnauthorized: false } {
  if (!conn || conn.includes("localhost") || conn.includes("127.0.0.1")) return false;
  return { rejectUnauthorized: false };
}
