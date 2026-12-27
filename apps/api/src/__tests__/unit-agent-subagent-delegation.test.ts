/**
 * Which agents an agent session may start (the agent boundary's `@call`):
 * a session with no person behind it (a trigger run) starts its own agent,
 * and another agent only where a person allowed it on the agent's Kortix
 * page. A person-backed session is decided by the person, as before.
 * kortix.yaml `subagents` grants nothing (deprecation `agent-subagents`).
 *
 * Covers the session-start handler's backstop (`resolveAndAuthorizeAgentAs`);
 * the gate makes the same decision first (iam/kortix-rules.test.ts). Its
 * database reads, the person's accessible fold and the Kortix rules, are mocked.
 */
import { describe, expect, mock, test } from 'bun:test';
import { HTTPException } from 'hono/http-exception';
import type { Policy } from '../connectors/policy';

const PERSON = '00000000-0000-4000-8000-000000000001';
const ACCOUNT = '00000000-0000-4000-8000-000000000002';
const PROJECT = '00000000-0000-4000-8000-000000000003';

/** The agents the person behind a person-backed session may run. */
let personMayRun: string[] = [];
const realAuthorize = await import('../iam/authorize');
mock.module('../iam/authorize', () => ({
  ...realAuthorize,
  filterAccessibleObjects: async (_actor: unknown, _project: string, _type: string, ids: string[]) =>
    ids.filter((id) => personMayRun.includes(id)),
  loadObjectGrants: async () => new Map<string, never>(),
}));

/** The rules a person set on the Kortix connector for the calling agent. */
let kortixRules: Policy[] = [];
const realPolicies = await import('../connectors/project-policies');
mock.module('../connectors/project-policies', () => ({
  ...realPolicies,
  loadProjectPoliciesFor: async () => [],
  loadPlatformConnectorRules: async () => ({ connectorPolicies: kortixRules, setPolicies: undefined }),
}));

const { extractAgents, grantFromLoadedAgents } = await import('../projects/agents');
const { parseManifestString } = await import('../projects/triggers');
const { resolveAndAuthorizeAgentAs } = await import('../projects/lib/agent-access');
type Actor = import('../iam/actor').Actor;

function loaded(agentsBody: string) {
  const text = ['default_agent: picker', 'project:', '  name: test', 'agents:', agentsBody].join('\n');
  return extractAgents(parseManifestString(text, 'kortix.yaml'));
}

const manifest = loaded(`
  picker:
    subagents: [reviewer]
  reviewer:
    mode: subagent
    secrets: [REVIEW_TOKEN]
  vault:
    secrets: [VAULT_TOKEN]
`);

/** An agent-session actor carrying `agent`'s grant from the manifest above. */
function agentSession(agent: string, onBehalfOfUserId: string | null): Actor {
  return {
    userId: PERSON,
    accountId: ACCOUNT,
    ctx: {},
    credential: {
      kind: 'agent_session',
      tokenId: 'token-1',
      projectId: PROJECT,
      sessionId: 'session-1',
      agentGrant: grantFromLoadedAgents(agent, manifest),
      serviceAccountId: 'sa-1',
      activated: true,
      agentPrincipal: true,
      onBehalfOfUserId,
    },
  };
}

async function start(actor: Actor, target: string): Promise<{ agent: string | null } | { code: string; message: string }> {
  try {
    const r = await resolveAndAuthorizeAgentAs(actor, undefined, { row: { metadata: null }, userId: PERSON }, PROJECT, target);
    return { agent: r.agentName };
  } catch (err) {
    if (!(err instanceof HTTPException) || !err.res) throw err;
    expect(err.status).toBe(403);
    const body = JSON.parse(await err.res.text());
    return { code: body.code, message: body.message };
  }
}

describe('kortix.yaml subagents grants nothing', () => {
  test('the grant carries no subagents list; the child keeps its own secrets', () => {
    expect('subagents' in grantFromLoadedAgents('picker', manifest)!).toBe(false);
    expect(grantFromLoadedAgents('reviewer', manifest)?.env).toEqual(['REVIEW_TOKEN']);
    expect(grantFromLoadedAgents('picker', manifest)?.env).toEqual([]);
  });
});

describe('a trigger run (no person behind it) starting a separate session', () => {
  test('starts its own agent', async () => {
    kortixRules = [];
    expect(await start(agentSession('picker', null), 'picker')).toEqual({ agent: 'picker' });
  });

  test('another agent with no rule → 403 agent_not_accessible naming Call other agents, even one subagents lists', async () => {
    kortixRules = [];
    const denied = await start(agentSession('picker', null), 'reviewer');
    expect(denied).toMatchObject({ code: 'agent_not_accessible' });
    expect((denied as { message: string }).message).toContain('Call other agents');
  });

  test('an agent a person allowed by name, or every agent, starts; a named Block wins over every agent', async () => {
    kortixRules = [{ match: '@call.reviewer', action: 'always_run' }];
    expect(await start(agentSession('picker', null), 'reviewer')).toEqual({ agent: 'reviewer' });
    expect(await start(agentSession('picker', null), 'vault')).toMatchObject({ code: 'agent_not_accessible' });
    kortixRules = [{ match: '@call', action: 'always_run' }, { match: '@call.vault', action: 'block' }];
    expect(await start(agentSession('picker', null), 'reviewer')).toEqual({ agent: 'reviewer' });
    expect(await start(agentSession('picker', null), 'vault')).toMatchObject({ code: 'agent_not_accessible' });
    kortixRules = [];
  });

  test('Ask: the gate held the call and a person approved it, so the handler runs it', async () => {
    kortixRules = [{ match: '@call', action: 'require_approval' }];
    expect(await start(agentSession('picker', null), 'reviewer')).toEqual({ agent: 'reviewer' });
    kortixRules = [];
  });
});

describe('a person-backed agent session: the person decides', () => {
  test('an agent the person may not run is refused, whatever the rules allow', async () => {
    personMayRun = [];
    kortixRules = [{ match: '@call', action: 'always_run' }];
    expect(await start(agentSession('picker', PERSON), 'reviewer')).toMatchObject({ code: 'agent_not_accessible' });
    kortixRules = [];
  });

  test('an agent the person may run starts', async () => {
    personMayRun = ['vault'];
    expect(await start(agentSession('picker', PERSON), 'vault')).toEqual({ agent: 'vault' });
    personMayRun = [];
  });
});
