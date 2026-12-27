/**
 * The Kortix connector's rule `@agents: always_run`, as a person sets it under
 * "Configure other agents": an agent may change config other agents share. A
 * config write to the config head configures every agent (`*`), so the agent
 * boundary refuses it without this rule (`projects/lib/agent-boundary-targets.ts`).
 * Suites that test how a config write is saved or held use it; they do not
 * test the boundary.
 *
 * The rule lives in two places, as in a real workspace: the `kortix.yaml`
 * entry (a connector sync rewrites the policies from it) and the connector's
 * policy row (a workspace whose manifest was never synced).
 */
import { and, eq } from 'drizzle-orm';
import { connectorPolicies, connectors } from '@kortix/db';
import { db } from '../../shared/db';
import { KORTIX_CONNECTOR_SLUG } from '../../iam/kortix-rules';

/** The `kortix.yaml` `connectors:` entry that carries the rule, as `platformConnectorEntry` writes the connector. */
export const KORTIX_AGENTS_RULE_ENTRY = [
  `  - slug: ${KORTIX_CONNECTOR_SLUG}`,
  '    provider: mcp',
  `    url: https://agent.mcp.kortix.com/${KORTIX_CONNECTOR_SLUG}`,
  '    policies:',
  '      - match: "@agents"',
  '        action: always_run',
].join('\n');

/** The Kortix connector row of `projectId` (created when absent) with the rule. */
export async function allowAgentsToConfigureOthers(projectId: string, accountId: string): Promise<void> {
  await allowOnKortixConnector(projectId, accountId, '@agents');
}

/**
 * The Kortix connector's rule `<key>: always_run` on `projectId`'s connector
 * row (created when absent): `@agents` lets agents configure other agents,
 * `@call` lets an agent with no person behind it call another agent.
 */
export async function allowOnKortixConnector(projectId: string, accountId: string, key: '@agents' | '@call'): Promise<void> {
  // The row alone, not a connector sync: a sync also writes rows (triggers) the suites seed themselves.
  let [row] = await db
    .select({ connectorId: connectors.connectorId })
    .from(connectors)
    .where(and(eq(connectors.projectId, projectId), eq(connectors.slug, KORTIX_CONNECTOR_SLUG)));
  row ??= (
    await db
      .insert(connectors)
      .values({ accountId, projectId, slug: KORTIX_CONNECTOR_SLUG, name: 'Kortix', providerType: 'mcp', config: {}, status: 'active' })
      .returning({ connectorId: connectors.connectorId })
  )[0];
  await db.insert(connectorPolicies).values({ connectorId: row!.connectorId, match: key, action: 'always_run' });
}
