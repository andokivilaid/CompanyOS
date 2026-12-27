/** The connect request of one account: which session's agent asked for its sign-in, when, and which sign-in settles it. */
import { connectorConnections } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';

/**
 * The Kortix session whose agent asked for this connector, as stored on the
 * connection row. Provider-neutral on purpose: Composio writes it inside
 * `composioConnectionMetadata`, MCP sign-ins through `mergeRequestingSession`,
 * and finalize reads both through this one accessor.
 */
export function readRequestingSessionId(metadata: unknown): string | null {
  const value = (metadata as Record<string, unknown> | null)?.requesting_session_id;
  return typeof value === 'string' && value ? value : null;
}

/**
 * Stamp the requesting session, and when it asked (UTC, as `Date.toISOString`
 * writes it), onto a connection row without disturbing the rest of its
 * metadata. A session that asks again while its request is open keeps that
 * request: its person may be signing in already.
 */
export async function mergeRequestingSession(
  connectionId: string,
  requestingSessionId: string | null | undefined,
): Promise<void> {
  if (!requestingSessionId) return;
  await db
    .update(connectorConnections)
    .set({
      metadata: sql`coalesce(${connectorConnections.metadata}, '{}'::jsonb)
        || jsonb_build_object('requesting_session_id', ${requestingSessionId}::text,
          'requesting_session_at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(connectorConnections.connectionId, connectionId),
        sql`${connectorConnections.metadata}->>'requesting_session_id' is distinct from ${requestingSessionId}`,
      ),
    );
}

/**
 * Archive the session for its transcript card, then consume its notification
 * in one statement: only the caller that clears it notifies the agent. An MCP
 * request is open until this runs, in the transaction that stores its new
 * credential (`upsertConnectionCredential`). `startedAt` is when that sign-in
 * started: one that started before the session asked is not its answer, and
 * leaves the request open. With `only`, another session that asked in the
 * meantime keeps its request.
 */
export async function takeRequestingSession(
  connectionId: string,
  { exec = db, startedAt, only }: { exec?: Pick<typeof db, 'execute'>; startedAt?: Date; only?: string } = {},
): Promise<string | null> {
  const rows = (await exec.execute(sql`
    update kortix.connector_connections c
       set metadata = (c.metadata - 'requesting_session_id' - 'requesting_session_at') || jsonb_build_object(
         'connect_session_ids', (coalesce(c.metadata->'connect_session_ids', '[]'::jsonb) - old.waiting)
           || jsonb_build_array(old.waiting))
      from (select connection_id, metadata->>'requesting_session_id' as waiting,
                   metadata->>'requesting_session_at' as asked_at
              from kortix.connector_connections
             where connection_id = ${connectionId}
               for update) old
     where c.connection_id = old.connection_id and old.waiting is not null
       and coalesce(old.asked_at <= ${startedAt?.toISOString() ?? null}::text, true)
       and old.waiting = coalesce(${only ?? null}::text, old.waiting)
    returning old.waiting as waiting`)) as unknown as Array<{ waiting: string }>;
  return rows[0]?.waiting ?? null;
}
