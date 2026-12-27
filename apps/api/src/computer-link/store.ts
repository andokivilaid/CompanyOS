/**
 * The computer link's reads. Plain values in and out.
 */
import { connectorConnections, connectors, projectSessions, sessionSandboxes, tunnelConnections } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import type { LinkMachine } from './logic';

export interface LinkSession {
  accountId: string;
  /** The session's name, for what the computer shows. */
  title: string | null;
  /** The sandbox's id on the proxy (`/v1/p/<externalId>/…`). */
  externalId: string | null;
}

/** The session of a project, with its sandbox's external id. Null: no such session. */
export async function loadLinkSession(sessionId: string, projectId: string): Promise<LinkSession | null> {
  const [row] = await db
    .select({
      accountId: projectSessions.accountId,
      title: sql<string | null>`${projectSessions.metadata}->>'name'`,
      externalId: sessionSandboxes.externalId,
    })
    .from(projectSessions)
    .leftJoin(sessionSandboxes, eq(sessionSandboxes.sessionId, projectSessions.sessionId))
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, projectId)))
    .limit(1);
  return row ? { accountId: row.accountId, title: row.title ?? null, externalId: row.externalId ?? null } : null;
}

/**
 * The person's own computers this project reaches: an active member-owned
 * account on the project's `computer` connector, owned by the person, for a
 * machine the person paired. A project-shared account is not the person's
 * private computer and is not listed.
 */
export async function listOwnerComputers(projectId: string, ownerUserId: string): Promise<LinkMachine[]> {
  return db
    .selectDistinctOn([tunnelConnections.tunnelId], {
      tunnelId: tunnelConnections.tunnelId,
      name: tunnelConnections.name,
      accountId: tunnelConnections.accountId,
      capabilities: tunnelConnections.capabilities,
      machineInfo: tunnelConnections.machineInfo,
      status: tunnelConnections.status,
      lastHeartbeatAt: tunnelConnections.lastHeartbeatAt,
      relayOwnerHeartbeatAt: tunnelConnections.relayOwnerHeartbeatAt,
      relayOwnerId: tunnelConnections.relayOwnerId,
    })
    .from(connectorConnections)
    .innerJoin(connectors, eq(connectors.connectorId, connectorConnections.connectorId))
    .innerJoin(tunnelConnections, eq(tunnelConnections.tunnelId, connectorConnections.tunnelId))
    .where(
      and(
        eq(connectorConnections.projectId, projectId),
        eq(connectors.providerType, 'computer'),
        eq(connectorConnections.ownerType, 'member'),
        eq(connectorConnections.ownerId, ownerUserId),
        eq(connectorConnections.status, 'active'),
        eq(tunnelConnections.ownerUserId, ownerUserId),
      ),
    );
}

/** The paired machine behind a tunnel id, with what the link credential check needs. */
export async function loadLinkMachine(tunnelId: string): Promise<
  | (LinkMachine & { ownerUserId: string | null; setupTokenHash: string | null })
  | null
> {
  const [row] = await db
    .select({
      tunnelId: tunnelConnections.tunnelId,
      name: tunnelConnections.name,
      accountId: tunnelConnections.accountId,
      ownerUserId: tunnelConnections.ownerUserId,
      setupTokenHash: tunnelConnections.setupTokenHash,
      capabilities: tunnelConnections.capabilities,
      machineInfo: tunnelConnections.machineInfo,
      status: tunnelConnections.status,
      lastHeartbeatAt: tunnelConnections.lastHeartbeatAt,
      relayOwnerHeartbeatAt: tunnelConnections.relayOwnerHeartbeatAt,
      relayOwnerId: tunnelConnections.relayOwnerId,
    })
    .from(tunnelConnections)
    .where(eq(tunnelConnections.tunnelId, tunnelId))
    .limit(1);
  return row ?? null;
}
