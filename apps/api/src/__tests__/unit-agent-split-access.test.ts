/**
 * Owner decision M5 (Drive-style Access Plan A1.5), as pure functions: at the
 * switch of `path_access` to on, the access rows (`agent_connector_access`)
 * move into each agent's YAML in the split's one version (`planAgentSplit`
 * with `access`). Every fixture is synthetic.
 */
import { describe, expect, test } from 'bun:test';
import { parseManifestText } from '@kortix/manifest-schema';
import { changedAccess, effectiveAccess, type SplitAccessRow } from '../projects/agent-split-access';
import { planAgentSplit, type AgentSplitPlan } from '../projects/agent-split-plan';

const CRM = 'synthetic-crm';
const OWNER = '11111111-2222-4333-8444-555555555555';

/** The root in the one-file layout (AD91): each connector in its own file, so these tests see the access move alone. */
const ROOT = `default_agent: alpha
imports:
  - agents/
  - connectors/${CRM}/connector.yaml
  - connectors/kortix/connector.yaml
`;

const CONNECTORS: Record<string, string> = {
  [`connectors/${CRM}/connector.yaml`]: `connectors:
  - slug: ${CRM}
    provider: mcp
    url: https://crm.example.test/mcp
    policy_sets:
      read-only:
        description: Reads only.
        policies:
          - match: delete_*
            action: block
      alpha:
        description: Alpha's own rules.
        policies:
          - match: send_*
            action: block
`,
  'connectors/kortix/connector.yaml': `connectors:
  - slug: kortix
    provider: mcp
    url: https://agent.mcp.kortix.com/kortix
    policy_sets:
      careful:
        policies:
          - match: "@agents"
            action: block
`,
};

const agentFile = (name: string, extra = '') => `agents:\n  ${name}:\n    description: Synthetic.\n    prompt: You are ${name}.\n    connectors: [${CRM}]\n${extra}`;
const STORED: Record<string, string[]> = { [CRM]: ['read-only', 'alpha'], kortix: ['careful'] };

/** An access row of `agent` on `connector`. */
const row = (agent: string, connector: string, over: Partial<SplitAccessRow> = {}): SplitAccessRow => ({
  agent,
  connector,
  connectionId: null,
  account: null,
  policySet: null,
  isDefault: false,
  storedSets: STORED[connector] ?? [],
  ...over,
});
let ids = 0;
/** An active account row: shared by the workspace, or a member's private one when `owner` is given. */
const accountRow = (agent: string, label: string, over: Partial<SplitAccessRow> & { owner?: string; ownerType?: string; status?: string } = {}): SplitAccessRow => {
  const { owner, ownerType, status, ...rest } = over;
  return row(agent, CRM, {
    connectionId: `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`,
    account: { label, ownerType: ownerType ?? (owner ? 'member' : 'project'), ownerId: owner ?? null, status: status ?? 'active' },
    ...rest,
  });
};

const files = (extra: Record<string, string> = {}) =>
  new Map(Object.entries({ 'kortix.yaml': ROOT, ...CONNECTORS, 'agents/alpha.yaml': agentFile('alpha'), 'agents/beta.yaml': agentFile('beta'), ...extra }));

const plan = (rows: SplitAccessRow[], extra: Record<string, string> = {}) =>
  planAgentSplit({ rootPath: 'kortix.yaml', files: files(extra), prompts: new Map(), access: { rows, hash: 'h' } });

function split(result: AgentSplitPlan) {
  if (result.status !== 'split') throw new Error(`expected a split, got ${JSON.stringify(result)}`);
  return result;
}

/** The agent block `name` as the planned version writes it (its file, else unchanged). */
function blockOf(result: AgentSplitPlan, name: string, extra: Record<string, string> = {}): Record<string, unknown> {
  const text = (result.status === 'split' ? result.files.find((f) => f.path === `agents/${name}.yaml`)?.content : undefined) ?? files(extra).get(`agents/${name}.yaml`)!;
  return (parseManifestText(text).agents as Record<string, Record<string, unknown>>)[name]!;
}

/** Connector `slug`'s entry as the planned version writes its own file. */
function connectorOf(result: AgentSplitPlan, slug: string): Record<string, unknown> {
  const path = `connectors/${slug}/connector.yaml`;
  const text = (result.status === 'split' ? result.files.find((f) => f.path === path)?.content : undefined) ?? CONNECTORS[path]!;
  return (parseManifestText(text).connectors as Array<Record<string, unknown>>)[0]!;
}

describe('planAgentSplit with access rows (M5)', () => {
  test('account rows become accounts.<slug>: the default first, a private account with its owner, no connection id', () => {
    const result = split(
      plan([
        accountRow('alpha', 'Shared inbox', { policySet: 'read-only' }),
        accountRow('alpha', 'Private inbox', { owner: OWNER, isDefault: true }),
      ]),
    );
    expect(blockOf(result, 'alpha').accounts).toEqual({
      [CRM]: [{ account: 'Private inbox', owner: OWNER, default: true }, { account: 'Shared inbox', policy_set: 'read-only' }],
    });
    expect(result.files.find((f) => f.path === 'agents/alpha.yaml')!.content).not.toContain('00000000-');
    expect(result.access).toEqual({ moved: 2, skipped: 0, inlined: [] });
  });

  test('a built-in row becomes policy_sets.<slug>; a null set drops the key', () => {
    const named = split(plan([row('beta', 'kortix', { policySet: 'careful' })]));
    expect(blockOf(named, 'beta').policy_sets).toEqual({ kortix: 'careful' });
    expect(blockOf(named, 'beta').accounts).toBeUndefined();

    const extra = { 'agents/beta.yaml': agentFile('beta', '    policy_sets:\n      kortix: careful\n') };
    const dropped = split(plan([row('beta', 'kortix', { policySet: null })], extra));
    expect(blockOf(dropped, 'beta', extra).policy_sets).toBeUndefined();
  });

  test('a stale accounts.<slug> with no row is removed', () => {
    const extra = { 'agents/alpha.yaml': agentFile('alpha', `    accounts:\n      ${CRM}:\n        - { account: Old inbox }\n`) };
    const result = split(plan([], extra));
    expect(blockOf(result, 'alpha', extra).accounts).toBeUndefined();
  });

  test("the agent's own set moves inline, leaves the connector entry, and its rows name `own`", () => {
    const result = split(plan([accountRow('alpha', 'Shared inbox', { policySet: 'alpha', isDefault: true })]));
    const alpha = blockOf(result, 'alpha');
    expect(alpha.policy_sets).toEqual({ [CRM]: { description: "Alpha's own rules.", policies: [{ match: 'send_*', action: 'block' }] } });
    expect(alpha.accounts).toEqual({ [CRM]: [{ account: 'Shared inbox', policy_set: 'own' }] });
    const crm = connectorOf(result, CRM);
    expect(Object.keys(crm.policy_sets as object)).toEqual(['read-only']);
    expect(result.access?.inlined).toEqual([{ agent: 'alpha', connector: CRM, from: 'alpha' }]);
    expect(result.files.map((f) => f.path).sort()).toEqual(['agents/alpha.yaml', `connectors/${CRM}/connector.yaml`]);
  });

  test('an own set another agent also names stays on the connector by name', () => {
    const result = split(plan([accountRow('alpha', 'Shared inbox', { policySet: 'alpha' }), accountRow('beta', 'Shared inbox', { policySet: 'alpha' })]));
    expect(blockOf(result, 'alpha').accounts).toEqual({ [CRM]: [{ account: 'Shared inbox', policy_set: 'alpha' }] });
    expect(blockOf(result, 'alpha').policy_sets).toBeUndefined();
    expect(result.access?.inlined).toEqual([]);
    expect(result.files.map((f) => f.path).sort()).toEqual(['agents/alpha.yaml', 'agents/beta.yaml']);
  });

  test('rows of an agent the manifest does not declare are skipped and counted', () => {
    const result = plan([accountRow('ghost', 'Shared inbox')]);
    expect(result).toEqual({ status: 'unchanged', agents: 2, access: { moved: 0, skipped: 1, inlined: [] } });
  });

  test('the same tree and rows plan unchanged: on, off, on again moves nothing', () => {
    const rows = [accountRow('alpha', 'Shared inbox', { policySet: 'alpha', isDefault: true }), accountRow('alpha', 'Private inbox', { owner: OWNER }), row('beta', 'kortix', { policySet: 'careful' })];
    const first = split(plan(rows));
    const after = Object.fromEntries(first.files.map((f) => [f.path, f.content]));
    // After the switch the stored set is `@alpha` (the sync materializes the inline set) and the rows name it.
    const stored: Record<string, string[]> = { ...STORED, [CRM]: ['read-only', '@alpha'] };
    const again = rows.map((r) => ({ ...r, storedSets: stored[r.connector]!, policySet: r.policySet === 'alpha' ? '@alpha' : r.policySet }));
    const second = planAgentSplit({ rootPath: 'kortix.yaml', files: files(after), prompts: new Map(), access: { rows: again, hash: 'h' } });
    expect(second.status).toBe('unchanged');
  });

  test('rows land in the same version that moves the agents into their files', () => {
    const inline = `default_agent: alpha\nconnectors:\n  - slug: ${CRM}\n    provider: mcp\n    url: https://crm.example.test/mcp\nagents:\n  alpha:\n    description: Synthetic.\n    prompt: You are alpha.\n    connectors: [${CRM}]\n`;
    const result = split(planAgentSplit({ rootPath: 'kortix.yaml', files: new Map([['kortix.yaml', inline]]), prompts: new Map(), access: { rows: [accountRow('alpha', 'Shared inbox')], hash: 'h' } }));
    expect(result.agents).toEqual(['alpha']);
    expect(blockOf(result, 'alpha').accounts).toEqual({ [CRM]: [{ account: 'Shared inbox' }] });
    // AD91: the connector moves into its own file in the same version.
    expect(result.moves).toEqual([{ key: 'connectors', id: CRM, from: 'kortix.yaml', to: `connectors/${CRM}/connector.yaml` }]);
  });

  test('a row YAML cannot say refuses with 409 agent_split_access_unexpressible, one entry per row and reason', () => {
    const result = plan([
      accountRow('alpha', 'Gone set', { policySet: 'no-such-set' }),
      accountRow('alpha', 'Stored only', { policySet: 'db-only', storedSets: ['read-only', 'alpha', 'db-only'] }),
      accountRow('alpha', "Beta's own", { policySet: '@beta', storedSets: ['@beta'] }),
      accountRow('alpha', 'Revoked inbox', { status: 'revoked' }),
      accountRow('alpha', 'Agent inbox', { ownerType: 'agent' }),
      row('beta', CRM, { policySet: 'read-only' }),
      row('beta', 'kortix', { connectionId: '00000000-0000-4000-8000-000000000999', account: { label: 'Odd', ownerType: 'project', ownerId: null, status: 'active' } }),
      accountRow('ghost', 'Never read', { policySet: 'no-such-set' }),
    ]);
    if (result.status !== 'refused') throw new Error(`expected a refusal, got ${result.status}`);
    expect([result.httpStatus, result.code]).toEqual([409, 'agent_split_access_unexpressible']);
    expect(result.detail?.rows).toEqual([
      { agent: 'alpha', connector: CRM, account: 'Gone set', reason: 'rule_set_missing' },
      { agent: 'alpha', connector: CRM, account: 'Stored only', reason: 'rule_set_missing' },
      { agent: 'alpha', connector: CRM, account: "Beta's own", reason: 'rule_set_missing' },
      { agent: 'alpha', connector: CRM, account: 'Revoked inbox', reason: 'account_inactive' },
      { agent: 'alpha', connector: CRM, account: 'Agent inbox', reason: 'account_not_givable' },
      { agent: 'beta', connector: CRM, account: null, reason: 'account_not_givable' },
      { agent: 'beta', connector: 'kortix', account: 'Odd', reason: 'account_not_givable' },
    ]);
    expect(result.detail?.reasons).toEqual({ rule_set_missing: 3, account_inactive: 1, account_not_givable: 3 });
  });

  test('a move that would change what an agent may do refuses with 500 agent_split_changes_rules', () => {
    // The row says base rules on kortix; `*` would give `careful` once the row is gone. YAML cannot say "base" there.
    const extra = { 'agents/beta.yaml': agentFile('beta', "    policy_sets:\n      '*': careful\n") };
    const result = plan([row('beta', 'kortix', { policySet: null })], extra);
    if (result.status !== 'refused') throw new Error(`expected a refusal, got ${result.status}`);
    expect([result.httpStatus, result.code]).toEqual([500, 'agent_split_changes_rules']);
    expect(result.detail?.pairs).toEqual([{ agent: 'beta', connector: 'kortix' }]);
  });
});

describe('effectiveAccess / changedAccess', () => {
  const raw = (accounts: unknown) => ({ connectors: [{ slug: CRM, policy_sets: { 'read-only': { policies: [] } } }], agents: { alpha: { connectors: [CRM], accounts: { [CRM]: accounts } } } });

  test('a set that differs between the rows and the YAML is a change', () => {
    const rows = [accountRow('alpha', 'Shared inbox', { policySet: 'read-only', isDefault: true })];
    const before = effectiveAccess(raw(undefined), rows);
    expect(changedAccess(before, effectiveAccess(raw([{ account: 'Shared inbox', policy_set: 'read-only' }]), null))).toEqual([]);
    expect(changedAccess(before, effectiveAccess(raw([{ account: 'Shared inbox' }]), null))).toEqual([{ agent: 'alpha', connector: CRM }]);
  });

  test('two rows with no default may get one: no account is added', () => {
    const rows = [accountRow('alpha', 'One'), accountRow('alpha', 'Two')];
    const after = effectiveAccess(raw([{ account: 'Two' }, { account: 'One' }]), null);
    expect(changedAccess(effectiveAccess(raw(undefined), rows), after)).toEqual([]);
    const pinned = [accountRow('alpha', 'One', { isDefault: true }), accountRow('alpha', 'Two')];
    expect(changedAccess(effectiveAccess(raw(undefined), pinned), after)).toEqual([{ agent: 'alpha', connector: CRM }]);
  });
});

describe('planAgentSplit writes kortix_permissions as kortix rules (AD95)', () => {
  const KEY_LIST = '    kortix_permissions:\n      - workspace.session.start\n      - workspace.session.read\n';
  const ALLOW_ALL = { match: 'workspace.*', action: 'always_run' };

  test('a list becomes one Allow rule per permission then Block the rest; "*" becomes Allow on workspace.*', () => {
    const extra = { 'agents/alpha.yaml': agentFile('alpha', KEY_LIST), 'agents/beta.yaml': agentFile('beta', '    kortix_permissions: "*"\n') };
    const result = split(plan([], extra));
    const alpha = blockOf(result, 'alpha', extra);
    expect(alpha.kortix_permissions).toBeUndefined();
    expect(alpha.policy_sets).toEqual({
      kortix: { policies: [{ match: 'workspace.session.read', action: 'always_run' }, { match: 'workspace.session.start', action: 'always_run' }, { match: 'workspace.*', action: 'block' }] },
    });
    expect(blockOf(result, 'beta', extra).policy_sets).toEqual({ kortix: { policies: [ALLOW_ALL] } });
    expect(result.permissionRules.sort()).toEqual(['alpha', 'beta']);
  });

  test("the rules go after the agent's own kortix rules that an access row moves inline, with no rule change", () => {
    const own = "  - slug: kortix\n    provider: mcp\n    url: https://agent.mcp.kortix.com/kortix\n    policy_sets:\n      careful:\n        policies:\n          - match: \"@agents\"\n            action: block\n      beta:\n        policies:\n          - match: \"@sessions\"\n            action: require_approval\n";
    const extra = { 'connectors/kortix/connector.yaml': `connectors:\n${own}`, 'agents/beta.yaml': agentFile('beta', '    kortix_permissions: "*"\n') };
    const result = split(plan([row('beta', 'kortix', { policySet: 'beta', storedSets: ['careful', 'beta'] })], extra));
    expect(blockOf(result, 'beta', extra).policy_sets).toEqual({ kortix: { policies: [{ match: '@sessions', action: 'require_approval' }, ALLOW_ALL] } });
    expect(blockOf(result, 'beta', extra).kortix_permissions).toBeUndefined();
  });

  test('beside a shared kortix set or a set for every connector the permissions keep their meaning', () => {
    const shared = { 'agents/alpha.yaml': agentFile('alpha', `    policy_sets:\n      kortix: careful\n${KEY_LIST}`) };
    const kept = plan([row('alpha', 'kortix', { policySet: 'careful' })], shared);
    expect(kept.status).toBe('unchanged');
    expect(blockOf(kept, 'alpha', shared).kortix_permissions).toEqual(['workspace.session.start', 'workspace.session.read']);

    // `*` still names the rules kortix runs under: a set of permission rules only is no rule set.
    const star = { 'agents/beta.yaml': agentFile('beta', "    policy_sets:\n      '*': careful\n    kortix_permissions: \"*\"\n") };
    const result = split(plan([], star));
    expect(blockOf(result, 'beta', star).policy_sets).toEqual({ '*': 'careful', kortix: { policies: [ALLOW_ALL] } });
  });

  test('a tree already in this layout with the key converts once; the next switch plans unchanged', () => {
    const extra = { 'agents/alpha.yaml': agentFile('alpha', KEY_LIST) };
    const first = split(plan([], extra));
    const after = new Map(files(extra));
    for (const file of first.files) after.set(file.path, file.content);
    const again = planAgentSplit({ rootPath: 'kortix.yaml', files: after, prompts: new Map(), access: { rows: [], hash: 'h' } });
    expect(again.status).toBe('unchanged');
  });
});
