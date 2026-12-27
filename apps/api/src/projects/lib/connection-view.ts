/** The public `Connection` view shared by the connection routes. */
import { connectionSignedIn } from '../../connectors/credentials';
import { ConnectionSchema, type ComputerMachineStatus } from '@kortix/api-contract';
import { z } from '@hono/zod-openapi';
import { type connectorConnections, tunnelConnections } from '@kortix/db';
import { inArray } from 'drizzle-orm';
import { connectedAsOf } from '../../connectors/connection-identity';
import { db } from '../../shared/db';
import { isTunnelConnectionLive } from '../../tunnel/core/cluster-forwarder';
import { machineAccess } from '../../tunnel/core/rpc-core';

// Keep the existing OpenAPI component id for generated-client compatibility.
export const ConnectionViewSchema = ConnectionSchema.extend({ metadata: z.record(z.string(), z.unknown()) }).openapi('Connection');

export function serializeConnection(row: {
  connectionId: string;
  connectorAlias: string;
  ownerType: typeof connectorConnections.$inferSelect.ownerType;
  ownerId: string | null;
  label: string;
  status: typeof connectorConnections.$inferSelect.status;
  isDefault: boolean;
  metadata: Record<string, unknown>;
}) {
  return {
    connection_id: row.connectionId,
    connector_alias: row.connectorAlias,
    owner_type: row.ownerType,
    owner_id: row.ownerId,
    label: row.label,
    status: row.status,
    is_default: row.isDefault,
    metadata: Object.fromEntries(Object.entries(row.metadata ?? {}).filter(
      ([key]) => key !== 'requesting_session_id' && key !== 'requesting_session_at' && key !== 'connect_session_ids',
    )),
    connected_as: connectedAsOf(row.metadata),
  };
}

/** Whether an account is signed in (`connectionSignedIn`, `connectors/credentials.ts`). */
export const connectionAuthorized = connectionSignedIn;

/** Live status of each paired machine, by tunnel id. One query. */
export async function loadComputerMachines(
  tunnelIds: readonly (string | null)[],
): Promise<Map<string, ComputerMachineStatus>> {
  const ids = [...new Set(tunnelIds.filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({
      tunnelId: tunnelConnections.tunnelId,
      status: tunnelConnections.status,
      machineInfo: tunnelConnections.machineInfo,
      lastHeartbeatAt: tunnelConnections.lastHeartbeatAt,
      relayOwnerId: tunnelConnections.relayOwnerId,
      relayOwnerHeartbeatAt: tunnelConnections.relayOwnerHeartbeatAt,
    })
    .from(tunnelConnections)
    .where(inArray(tunnelConnections.tunnelId, ids));
  return new Map(
    rows.map((row) => {
      const info = (row.machineInfo ?? {}) as Record<string, unknown>;
      return [
        row.tunnelId,
        {
          online: isTunnelConnectionLive(row),
          last_heartbeat_at: row.lastHeartbeatAt?.toISOString() ?? null,
          ...(typeof info.hostname === 'string' ? { hostname: info.hostname } : {}),
          ...(typeof info.platform === 'string' ? { platform: info.platform } : {}),
          access: machineAccess(info),
        },
      ];
    }),
  );
}

/** `tunnel_id` + `machine` for a computer account; nothing for any other connector. */
export function computerConnectionFields(
  row: { providerType: string; tunnelId: string | null },
  machines: ReadonlyMap<string, ComputerMachineStatus>,
): { tunnel_id: string | null; machine: ComputerMachineStatus | null } | Record<string, never> {
  if (row.providerType !== 'computer') return {};
  return {
    tunnel_id: row.tunnelId,
    machine: (row.tunnelId && machines.get(row.tunnelId)) || null,
  };
}
