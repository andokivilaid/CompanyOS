/**
 * AD95: a reader moves `kortix_permissions` into permission rules of the
 * agent's own set on `kortix`. Nothing an agent may do changes: for every
 * old shape, beside every kind of own set, under base rules or none, the
 * grant the API builds from the new shape decides every catalog operation
 * exactly as the grant of the old shape did (`decideKortixOperation`, with
 * and without the seeded config-path passes), and allows the same IAM
 * actions (`agentListAllows`, which authorize's step 5a asks).
 */
import { describe, expect, test } from 'bun:test';
import type { AgentGrant } from '@kortix/db';
import { OPERATION_CATALOG } from '../../../../packages/sdk/src/core/rest/operations.generated';
import type { Policy } from '../connectors/policy';
import { agentListAllows, decideKortixOperation } from '../iam/kortix-rules';
import { VALID_ACTIONS } from '../iam/actions';
import { extractAgents, grantFromLoadedAgents } from '../projects/agents';
import { writeKortixPermissionRules } from '../projects/lib/agent-config-v2';
import { parseManifestString } from '../projects/triggers';
import type { Operation } from '../shared/operation-registry';

const OPERATIONS: Operation[] = OPERATION_CATALOG.map((op) => ({ id: op.id, action: op.action, exposure: op.exposure as Operation['exposure'], method: op.method, summary: null, tags: [] }));

/** Old values of `kortix_permissions`, as YAML. */
const OLD_VALUES = [
  '"*"',
  'all',
  'none',
  '[]',
  '[workspace.read]',
  '[workspace.session.read, workspace.session.start, project.trigger.read]',
  '[workspace.secret.*, workspace.billing.read]',
  '[project.cr.open, project.customize.write]',
  '[project.secret.write, workspace.token.create]',
  '[workspace.gitops.read, workspace.read, workspace.session.read, workspace.trigger.read, workspace.connector.read, workspace.review.read, workspace.review.submit]',
];

/** The agent's own set on `kortix` before the rewrite, as YAML lines under `policy_sets.kortix`. */
const OWN_SETS: Record<string, string | null> = {
  none: null,
  empty: '      kortix: { policies: [] }\n',
  operation: '      kortix:\n        policies:\n          - { match: secrets.set, action: block }\n          - { match: "sessions.*", action: require_approval }\n',
  boundary: '      kortix:\n        policies:\n          - { match: "@agents", action: always_run }\n',
};

/** The connector's base rules on `kortix`. */
const BASE_RULES: Record<string, Policy[]> = {
  none: [],
  some: [
    { match: 'triggers.*', action: 'require_approval' },
    { match: 'members.*', action: 'block' },
  ],
};

const manifestText = (value: string | null, own: string | null) =>
  `agents:\n  worker:\n    prompt: x\n    tools: all\n${own ? `    policy_sets:\n${own}` : ''}${value !== null ? `    kortix_permissions: ${value}\n` : ''}`;

/**
 * The grant the API built before AD95: the file as written, no rewrite. The
 * key path of the parser is the one that ran then (`resolveGrantSet` of the
 * key; the inline set named `@worker`).
 */
function oldGrant(value: string | null, own: string | null): { grant: AgentGrant; set: Policy[] | undefined } {
  const raw = Bun.YAML.parse(manifestText(value, own)) as { agents: { worker: Record<string, unknown> } };
  const loaded = extractAgents({ ...parseManifestString('', 'kortix.yaml'), raw });
  expect(loaded.errors).toEqual([]);
  const grant = grantFromLoadedAgents('worker', loaded)!;
  const table = (raw.agents.worker.policy_sets as Record<string, { policies: Policy[] }> | undefined)?.kortix;
  return { grant, set: grant.policySets?.kortix ? table!.policies : undefined };
}

/** The grant the API builds now: the file read through the rewrite, as every reader reads it. */
function newGrant(value: string | null, own: string | null): { grant: AgentGrant; set: Policy[] | undefined } {
  const manifest = parseManifestString(manifestText(value, own), 'kortix.yaml');
  const loaded = extractAgents(manifest);
  expect(loaded.errors).toEqual([]);
  const grant = grantFromLoadedAgents('worker', loaded)!;
  const table = ((manifest.raw.agents as Record<string, Record<string, unknown>>).worker!.policy_sets as Record<string, { policies: Policy[] }> | undefined)?.kortix;
  return { grant, set: grant.policySets?.kortix ? table!.policies : undefined };
}

/** Asserts that two grants decide every catalog operation and IAM action the same. */
function expectSameDecisions(before: { grant: AgentGrant; set: Policy[] | undefined }, after: { grant: AgentGrant; set: Policy[] | undefined }): void {
  const held = (grant: AgentGrant) => (grant.permissions === 'all' ? 'all' : [...new Set(grant.permissions)].sort());
  expect(held(after.grant)).toEqual(held(before.grant));
  for (const action of [...VALID_ACTIONS, 'none']) expect(agentListAllows(after.grant, action)).toBe(agentListAllows(before.grant, action));
  let compared = 0;
  for (const [baseName, connectorPolicies] of Object.entries(BASE_RULES)) {
    for (const pathWritesByLevel of [false, true]) {
      for (const operation of OPERATIONS) {
        const input = { operation, projectPolicies: [], connectorPolicies, pathWritesByLevel, ownHeldReads: pathWritesByLevel };
        const was = decideKortixOperation({ ...input, grant: before.grant, setPolicies: before.set });
        const now = decideKortixOperation({ ...input, grant: after.grant, setPolicies: after.set });
        if (was.action !== now.action) throw new Error(`${operation.id} (${baseName} base rules, byLevel ${pathWritesByLevel}): was ${was.action}, now ${now.action}`);
        compared++;
      }
    }
  }
  expect(compared).toBe(OPERATIONS.length * 4);
}

/** The grant after an API save that sends `value` (the PUT's writer) for an agent that held `own`. */
function writtenGrant(value: string | null, own: string | null): { grant: AgentGrant; set: Policy[] | undefined } {
  const raw = Bun.YAML.parse(manifestText(null, own)) as { agents: { worker: Record<string, unknown> } };
  writeKortixPermissionRules(raw.agents.worker, value === null ? undefined : (Bun.YAML.parse(`v: ${value}`) as { v: unknown }).v);
  const manifest = parseManifestString(Bun.YAML.stringify(raw), 'kortix.yaml');
  const loaded = extractAgents(manifest);
  expect(loaded.errors).toEqual([]);
  const grant = grantFromLoadedAgents('worker', loaded)!;
  const table = ((manifest.raw.agents as Record<string, Record<string, unknown>>).worker!.policy_sets as Record<string, { policies: Policy[] }> | undefined)?.kortix;
  return { grant, set: grant.policySets?.kortix ? table!.policies : undefined };
}

describe('the rewrite and the writer keep every decision', () => {
  for (const value of OLD_VALUES) {
    for (const [ownName, own] of Object.entries(OWN_SETS)) {
      test(`kortix_permissions: ${value}, own set ${ownName}: read`, () => {
        expectSameDecisions(oldGrant(value, own), newGrant(value, own));
      });
      test(`kortix_permissions: ${value}, own set ${ownName}: written`, () => {
        expectSameDecisions(oldGrant(value, own), writtenGrant(value, own));
      });
    }
  }

  test('an agent with no key keeps its meaning beside an own set (Off)', () => {
    for (const own of Object.values(OWN_SETS)) {
      const after = newGrant(null, own);
      expect(after.grant.permissions).toEqual([]);
      expect(Boolean(after.grant.policySets?.kortix)).toBe(own !== null);
    }
  });
});
