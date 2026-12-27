import { connectorConnections } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import {
  composioConnectUrl,
  finalizeComposioConnection,
  composioUserId,
  probeComposioIdentity,
} from '../../connectors/composio';
import { connectedAsOf, relabelToIdentity, resolveConnectedAs } from '../../connectors/connection-identity';
import { composioConnectionMetadata } from '../../connectors/db-deps';
import { readRequestingSessionId, takeRequestingSession } from '../../connectors/connect-request';
import { composioMetadataWrite } from '../../connectors/db-deps-connect';
import { notifyConnectorSession } from '../../connectors/notify-session';
import { db } from '../../shared/db';
import { completeConnection, connectConnection } from '../../connectors/connection-status';
import { assertNoProjectDataBoundary } from '../../accounts/data-boundary-core';
import { connectorReturnUris } from '../../connectors/return-uri';

type Connection = NonNullable<Awaited<ReturnType<typeof import('./connection-mutation').loadMutableConnection>>>['connection'];

/** The body's return pages, each checked (`connectorReturnUri`): a disallowed one is a 400. */
export function parseRedirects(body: Record<string, unknown>, projectId: string) {
  return connectorReturnUris(body, projectId);
}

// Composio runs in the United States: every route that starts or
// finishes its sign-in comes through these two functions, and each refuses
// an account inside the EU data boundary before any call to the provider.

export async function startComposioConnect(projectId: string, connectionId: string, connection: Connection, app: string, body: Record<string, unknown>) {
  await assertNoProjectDataBoundary(projectId, 'connectors');
  const stableUserId = composioUserId(connectionId);
  const metadata = (connection.metadata ?? {}) as Record<string, unknown>;
  const result = await composioConnectUrl({
    projectId, slug: connection.connectorAlias, app, connectionId, stableUserId,
    redirects: parseRedirects(body, projectId),
  });
  // Starting an authorization is not a reconnect: the default `start`
  // authority leaves a revoked account revoked until the sign-in completes
  // (`connectors/connection-status.ts`).
  await connectConnection(connectionId, {
    metadata: composioMetadataWrite(composioConnectionMetadata({
      toolkit: app, stableUserId, sessionId: result.sessionId,
      authRequestId: result.authRequestId, connectedAccountId: result.connectedAccountId,
      isNoAuth: result.isNoAuth, previous: metadata,
      connectedAs: result.connectedAccountId && result.connectedAccountId === metadata.connected_account_id
        ? connectedAsOf(metadata) : null,
    }), result.connected, true),
  });
  return { app, connectUrl: result.connectUrl, connected: result.connected, isNoAuth: result.isNoAuth };
}

export async function finalizeComposioConnect(projectId: string, connectionId: string, connection: Connection, app: string, actorUserId: string | null = null) {
  await assertNoProjectDataBoundary(projectId, 'connectors');
  const stableUserId = composioUserId(connectionId);
  const metadata = (connection.metadata ?? {}) as Record<string, unknown>;
  const sessionId = typeof metadata.session_id === 'string' ? metadata.session_id : '';
  if (!sessionId) return { connected: false };
  const result = await finalizeComposioConnection({
    projectId, slug: connection.connectorAlias, app, connectionId, stableUserId, sessionId,
    ...(typeof metadata.auth_request_id === 'string' ? { authRequestId: metadata.auth_request_id } : {}),
  });
  const connectedAs = result.connected
    ? await resolveConnectedAs({
        previous: metadata, connectedAccountId: result.connectedAccountId, isNoAuth: result.isNoAuth,
        probe: () => probeComposioIdentity({ app, sessionId: result.sessionId, connectedAccountId: result.connectedAccountId! }),
      }) : null;
  // An in-flight completion: a revoke that landed while the person was
  // signing in wins, and the account stays revoked.
  const live = await completeConnection(connectionId, null, {
    metadata: composioMetadataWrite(composioConnectionMetadata({
      toolkit: app, stableUserId, sessionId: result.sessionId,
      authRequestId: result.authRequestId, connectedAccountId: result.connectedAccountId,
      isNoAuth: result.isNoAuth, previous: metadata, connectedAs,
    }), result.connected, true),
  });
  if (!live) return { connected: false };
  const label = connectedAs ? await relabelToIdentity({ connectionId, identity: connectedAs }) : null;
  // The session whose agent asked for this account waits on it (its Connect
  // card finishes through this route). Same rule as the connector-scoped
  // finalize: told once per sign-in, and a failed notification never fails the
  // connect.
  const waiting = readRequestingSessionId(metadata);
  if (result.connected && waiting) {
    await takeRequestingSession(connectionId, { only: waiting });
    void notifyConnectorSession(waiting, projectId, actorUserId, connection.connectorAlias, app, { signInId: result.connectedAccountId });
  }
  return {
    connected: result.connected, accountId: result.connectedAccountId,
    connected_as: connectedAs, ...(label ? { label } : {}),
  };
}
