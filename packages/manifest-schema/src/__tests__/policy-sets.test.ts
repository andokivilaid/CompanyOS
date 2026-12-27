import { describe, expect, test } from 'bun:test';
import Ajv2020 from 'ajv/dist/2020';
import { parse as parseYaml } from 'yaml';
import { AGENT_BLOCK_KEYS_V3, validateManifest, type ManifestIssue } from '../index';
import { KORTIX_JSON_SCHEMA } from '../json-schema';
import {
  MAX_AGENT_ACCOUNTS_PER_CONNECTOR,
  MAX_RULES_PER_POLICY_SET,
  POLICY_SET_NAME_RE,
  agentOwnPolicySetName,
  policySetNameError,
  validatePolicyRuleList,
} from '../policy-sets';

const ajv = new Ajv2020({ strict: false, allErrors: true });
const schema = ajv.compile(KORTIX_JSON_SCHEMA as Record<string, unknown>);

function manifest(agentSets: string, connectorExtra = ''): string {
  return `
default_agent: support
agents:
  support:
    connectors: [gmail]
${agentSets}
connectors:
  - slug: gmail
    provider: composio
    app: gmail
    policies:
      - match: delete_*
        action: block
    policy_sets:
      read_only:
        description: Read and search, never send
        policies:
          - match: send_*
            action: block
      outreach:
        policies:
          - match: send_email
            action: require_approval
            conditions:
              - arg: to
                match: "*@example.com"
${connectorExtra}
`;
}

function issuesAt(text: string) {
  const result = validateManifest(text);
  return {
    errors: result.issues.filter((i) => i.severity === 'error').map((i) => i.path),
    warnings: result.issues.filter((i) => i.severity === 'warning').map((i) => i.path),
  };
}

describe('policy sets in the manifest', () => {
  test('a valid set and an agent that names it validate in the validator and the JSON schema', () => {
    const text = manifest('    policy_sets:\n      gmail: read_only');
    expect(issuesAt(text).errors).toEqual([]);
    expect(schema(parseYaml(text))).toBe(true);
  });

  test('a set rule with an unknown action names the known actions', () => {
    const issues: ManifestIssue[] = [];
    validatePolicyRuleList([{ match: '*', action: 'ALLOW' }, { match: '*', action: ' Block ' }], 'p', issues);
    expect(issues).toEqual([
      {
        path: 'p[0].action',
        message: 'action must be one of: always_run, require_approval, block (got "allow").',
        severity: 'error',
      },
    ]);
  });

  test('an unknown set name is an error naming the entry', () => {
    const { errors } = issuesAt(manifest('    policy_sets:\n      gmail: nope'));
    expect(errors).toContain('agents.support.policy_sets.gmail');
  });

  test('the reserved name "base" is an error as a set and as an agent value', () => {
    const asValue = issuesAt(manifest('    policy_sets:\n      gmail: base'));
    expect(asValue.errors).toContain('agents.support.policy_sets.gmail');
    const asSet = issuesAt(manifest('', '      base:\n        policies: []'));
    expect(asSet.errors).toContain('connectors[0].policy_sets.base');
  });

  test('an ungranted or undeclared connector is a warning, not an error', () => {
    const ungranted = manifest('    policy_sets:\n      gmail: read_only').replace('connectors: [gmail]', 'connectors: []');
    const r1 = issuesAt(ungranted);
    expect(r1.warnings).toContain('agents.support.policy_sets.gmail');
    expect(r1.errors.filter((p) => p.includes('policy_sets'))).toEqual([]);
    const r2 = issuesAt(manifest('    policy_sets:\n      stripe: read_only'));
    expect(r2.warnings).toContain('agents.support.policy_sets.stripe');
  });

  test('a bad set name and an unknown set key are errors', () => {
    const { errors } = issuesAt(manifest('', '      Bad Name:\n        policies: []\n      ok:\n        rules: []'));
    expect(errors).toContain('connectors[0].policy_sets.Bad Name');
    expect(errors).toContain('connectors[0].policy_sets.ok.rules');
  });

  test('an agent accepts policy_sets with a prompt', () => {
    const text = `
default_agent: support
agents:
  support:
    prompt: Help.
    connectors: [gmail]
    policy_sets:
      gmail: read_only
connectors:
  - slug: gmail
    provider: composio
    app: gmail
    policy_sets:
      read_only:
        policies:
          - match: send_*
            action: block
`;
    expect(issuesAt(text).errors).toEqual([]);
  });

  test('channel connectors cannot carry sets', () => {
    const text = `
agents:
  support:
    connectors: [team]
connectors:
  - slug: team
    provider: channel
    platform: slack
    policy_sets:
      quiet:
        policies: []
`;
    expect(issuesAt(text).errors).toContain('connectors[0].policy_sets');
  });
});

/** Both validators: the imperative errors, the warnings on `policy_sets` and `accounts`, and whether the JSON schema accepts it. */
function both(text: string) {
  const { errors, warnings } = issuesAt(text);
  return { errors, warnings: warnings.filter((p) => /\.(policy_sets|accounts)\b/.test(p)), schema: schema(parseYaml(text)) };
}

describe('an agent\'s own set, inline in its block (AD41)', () => {
  const inline = (body: string, slug = 'gmail') => manifest(`    policy_sets:\n      ${slug}:\n${body}`);
  const RULES = '        description: Support only\n        policies:\n          - match: send_*\n            action: block\n';

  test('an inline set validates in the validator and the JSON schema, next to a named set', () => {
    const text = manifest(`    policy_sets:\n      gmail:\n${RULES}      outlook: read_only`);
    const r = both(text);
    expect(r.errors).toEqual([]);
    expect(r.schema).toBe(true);
    expect(both(inline(RULES)).errors).toEqual([]);
  });

  test('its rules are checked as a set\'s are: an unknown action, an unknown key, a missing `policies`, more than 200 rules', () => {
    const badAction = both(inline('        policies:\n          - match: "*"\n            action: allow\n'));
    expect(badAction.errors).toContain('agents.support.policy_sets.gmail.policies[0].action');
    expect(badAction.schema).toBe(false);
    const unknownKey = both(inline('        rules: []\n        policies: []\n'));
    expect(unknownKey.errors).toContain('agents.support.policy_sets.gmail.rules');
    expect(unknownKey.schema).toBe(false);
    const noPolicies = both(inline('        description: nothing\n'));
    expect(noPolicies.errors).toContain('agents.support.policy_sets.gmail.policies');
    expect(noPolicies.schema).toBe(false);
    const rule = '          - match: x\n            action: block\n';
    const tooMany = both(inline(`        policies:\n${rule.repeat(MAX_RULES_PER_POLICY_SET + 1)}`));
    expect(tooMany.errors).toContain('agents.support.policy_sets.gmail.policies');
    expect(tooMany.schema).toBe(false);
    expect(both(inline(`        policies:\n${rule.repeat(MAX_RULES_PER_POLICY_SET)}`)).errors).toEqual([]);
  });

  test('a built-in connector takes an inline set with no declaration and no grant; an undeclared one warns; a channel connector refuses it', () => {
    const kortix = both(inline('        policies:\n          - match: "@agents"\n            action: block\n', 'kortix'));
    expect(kortix.errors).toEqual([]);
    expect(kortix.warnings).toEqual([]);
    expect(kortix.schema).toBe(true);
    expect(both(inline('        policies: []\n', 'kortix_toolbox')).warnings).toEqual([]);
    const undeclared = both(inline('        policies: []\n', 'stripe'));
    expect(undeclared.errors).toEqual([]);
    expect(undeclared.warnings).toContain('agents.support.policy_sets.stripe');
    const channel = both(
      inline('        policies: []\n', 'team') + '  - slug: team\n    provider: channel\n    platform: slack\n',
    );
    expect(channel.errors).toContain('agents.support.policy_sets.team');
  });

  test('a value that is neither a set name nor an inline set is an error that names both forms', () => {
    const result = validateManifest(manifest('    policy_sets:\n      gmail: 7'));
    const issue = result.issues.find((i) => i.path === 'agents.support.policy_sets.gmail');
    expect(issue?.severity).toBe('error');
    expect(issue?.message).toContain('{ description, policies }');
  });

  test('the stored name is "@<agent>": it fails the set name rule, so it never collides with a set a person names', () => {
    expect(agentOwnPolicySetName('support')).toBe('@support');
    expect(POLICY_SET_NAME_RE.test(agentOwnPolicySetName('support'))).toBe(false);
    expect(policySetNameError(agentOwnPolicySetName('support'))).not.toBeNull();
    // Named in a block, it is no declared set: an error, never a silent link to another agent's own rules.
    expect(issuesAt(manifest('    policy_sets:\n      gmail: "@sales"')).errors).toContain('agents.support.policy_sets.gmail');
  });
});

describe('accounts: the accounts an agent runs as (AD42), validated', () => {
  const OWNER = '00000000-0000-4000-8000-0000000000a1';
  const withAccounts = (body: string, sets = '') => manifest(`${sets}    accounts:\n${body}`);
  const OK = `      gmail:\n        - { account: "Team inbox", policy_set: read_only, default: true }\n        - { account: "Inbox", owner: "${OWNER}" }\n`;

  test('a valid list validates in both: shared and private accounts, a set, the base rules, one default', () => {
    const r = both(withAccounts(OK));
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.schema).toBe(true);
    expect(AGENT_BLOCK_KEYS_V3).toContain('accounts');
  });

  test('`own` names the agent\'s inline set on that connector; without one it is an error', () => {
    const own = `      gmail:\n        - { account: "Inbox", owner: "${OWNER}", policy_set: own }\n`;
    const withInline = both(withAccounts(own, '    policy_sets:\n      gmail:\n        policies: []\n'));
    expect(withInline.errors).toEqual([]);
    expect(withInline.schema).toBe(true);
    expect(issuesAt(withAccounts(own)).errors).toContain('agents.support.accounts.gmail[0].policy_set');
    // A connector that declares a set named "own" makes `own` ambiguous: an error, never a guess.
    const ambiguous = withAccounts(own, '    policy_sets:\n      gmail:\n        policies: []\n') + '      own:\n        policies: []\n';
    expect(issuesAt(ambiguous).errors).toContain('agents.support.accounts.gmail[0].policy_set');
  });

  test('errors: a repeated (owner, account) pair, an unknown set, "base", two defaults, an unknown key, no label, a bad owner', () => {
    const at = (body: string) => both(withAccounts(`      gmail:\n${body}`));
    const repeated = at(`        - { account: Inbox, owner: "${OWNER}" }\n        - { account: " Inbox ", owner: "${OWNER}" }\n`);
    expect(repeated.errors).toContain('agents.support.accounts.gmail[1]');
    // The same label with another owner, or shared, is another account.
    expect(at(`        - { account: Inbox, owner: "${OWNER}" }\n        - { account: Inbox }\n`).errors).toEqual([]);
    expect(at('        - { account: Inbox, policy_set: nope }\n').errors).toContain('agents.support.accounts.gmail[0].policy_set');
    const base = at('        - { account: Inbox, policy_set: base }\n');
    expect(base.errors).toContain('agents.support.accounts.gmail[0].policy_set');
    expect(base.schema).toBe(false);
    const twoDefaults = at('        - { account: A, default: true }\n        - { account: B, default: true }\n');
    expect(twoDefaults.errors).toContain('agents.support.accounts.gmail[1].default');
    expect(twoDefaults.schema).toBe(false);
    const unknown = at('        - { account: A, connection_id: x }\n');
    expect(unknown.errors).toContain('agents.support.accounts.gmail[0].connection_id');
    expect(unknown.schema).toBe(false);
    const noLabel = at('        - { owner: "' + OWNER + '" }\n');
    expect(noLabel.errors).toContain('agents.support.accounts.gmail[0].account');
    expect(noLabel.schema).toBe(false);
    // A user id, never an email: no personal data in the file.
    const email = at('        - { account: A, owner: someone@example.test }\n');
    expect(email.errors).toContain('agents.support.accounts.gmail[0].owner');
    expect(email.schema).toBe(false);
  });

  test('1 to 50 entries per connector; a list is required', () => {
    expect(both(withAccounts('      gmail: []\n')).errors).toContain('agents.support.accounts.gmail');
    expect(both(withAccounts('      gmail: []\n')).schema).toBe(false);
    const many = Array.from({ length: MAX_AGENT_ACCOUNTS_PER_CONNECTOR + 1 }, (_, i) => `        - { account: "A${i}" }\n`).join('');
    expect(both(withAccounts(`      gmail:\n${many}`)).errors).toContain('agents.support.accounts.gmail');
    expect(both(withAccounts(`      gmail:\n${many}`)).schema).toBe(false);
    expect(both(withAccounts('      gmail: { account: A }\n')).errors).toContain('agents.support.accounts.gmail');
    expect(both(manifest('    accounts: [gmail]')).errors).toContain('agents.support.accounts');
  });

  test('a built-in connector is refused (its one row is `policy_sets.<slug>`); an undeclared connector warns', () => {
    for (const slug of ['kortix', 'kortix_toolbox']) {
      const r = both(withAccounts(`      ${slug}:\n        - { account: A }\n`));
      expect(r.errors).toContain(`agents.support.accounts.${slug}`);
      expect(r.schema).toBe(false);
    }
    const undeclared = both(withAccounts('      stripe:\n        - { account: A }\n'));
    expect(undeclared.errors).toEqual([]);
    expect(undeclared.warnings).toContain('agents.support.accounts.stripe');
  });
});
