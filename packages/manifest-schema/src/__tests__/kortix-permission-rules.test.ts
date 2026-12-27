/**
 * AD95: in a workspace with Drive-style access an agent's Kortix permissions
 * are rules of its own set on `kortix`, with exactly the meaning of the older
 * `kortix_permissions`. Every reader takes both forms; the switch converts
 * each key (`kortixPermissionsAsRules`), a shape the rules cannot say exactly
 * keeps its key, and a save there writes the rules. Validation does not warn
 * about the key: only the server, in a switched workspace, adds that warning
 * (`kortixPermissionsKeyIssues`).
 */
import { describe, expect, test } from 'bun:test';
import {
  agentBlockKortixPermissions,
  fixManifestText,
  KORTIX_PERMISSIONS_KEY_FIX,
  kortixPermissionRules,
  kortixPermissionsAsRules,
  kortixPermissionsKeyIssues,
  kortixPermissionsFromGrant,
  kortixPermissionsFromPolicySet,
  kortixPermissionsFromRules,
  kortixSetRunsAsRuleSet,
  parseManifestText,
  planKortixPermissionsRead,
  planKortixPermissionsWrite,
  validateManifest,
} from '../index.ts';

const agentOf = (text: string) => (parseManifestText(text).agents as Record<string, Record<string, unknown>>).a!;
const file = (lines: string) => `agents:\n  a:\n    prompt: x\n    tools: all\n${lines}`;
const ALLOW_ALL = { match: 'workspace.*', action: 'always_run' };
const BLOCK_ALL = { match: 'workspace.*', action: 'block' };

describe('the old value as permissions', () => {
  test('"*" and all are every permission; none, [], an empty list and other strings are Off', () => {
    expect(kortixPermissionsFromGrant('*')).toBe('all');
    expect(kortixPermissionsFromGrant('all')).toBe('all');
    expect(kortixPermissionsFromGrant(['*'])).toBe('all');
    for (const off of ['none', [], ['  '], 'off', undefined, null]) expect(kortixPermissionsFromGrant(off)).toEqual([]);
  });

  test('a list resolves as the grant did: both spellings, groups, renamed and people-only actions; retired and unknown grant nothing', () => {
    expect(kortixPermissionsFromGrant(['workspace.session.read', 'project.read'])).toEqual(['project.read', 'project.session.read']);
    expect(new Set(kortixPermissionsFromGrant(['workspace.trigger.*']))).toEqual(new Set(['project.trigger.create', 'project.trigger.delete', 'project.trigger.fire', 'project.trigger.read', 'project.trigger.update']));
    expect(kortixPermissionsFromGrant(['project.cr.open'])).toEqual(['project.gitops.push']);
    expect(kortixPermissionsFromGrant(['workspace.billing.write'])).toEqual(['billing.write']);
    expect(kortixPermissionsFromGrant(['project.room.read', 'nope', 'constructor'])).toEqual([]);
  });
});

describe('rules as permissions (default deny, first match wins)', () => {
  test('no permission rule is Off; Allow workspace.* is every permission', () => {
    expect(kortixPermissionsFromRules([])).toEqual([]);
    expect(kortixPermissionsFromRules([{ match: 'sessions.list', action: 'always_run' }])).toEqual([]);
    expect(kortixPermissionsFromRules([ALLOW_ALL])).toBe('all');
  });

  test('the first matching rule decides; Ask and no match exclude', () => {
    expect(kortixPermissionsFromRules([{ match: 'workspace.read', action: 'always_run' }, BLOCK_ALL])).toEqual(['project.read']);
    expect(kortixPermissionsFromRules([{ match: 'workspace.read', action: 'block' }, { match: 'workspace.read', action: 'always_run' }])).toEqual([]);
    expect(kortixPermissionsFromRules([{ match: 'workspace.read', action: 'require_approval' }])).toEqual([]);
    expect(kortixPermissionsFromRules([{ match: 'WORKSPACE.Session.*', action: 'always_run' }])).toEqual(
      expect.arrayContaining(['project.session.read', 'project.session.start', 'project.session.stop', 'project.session.list']),
    );
  });

  test('every old value round-trips through its rules', () => {
    for (const value of ['*', 'none', [], ['workspace.session.read', 'project.read'], ['workspace.trigger.*'], ['project.cr.open', 'workspace.billing.write']]) {
      expect(kortixPermissionsFromRules(kortixPermissionRules(kortixPermissionsFromGrant(value)))).toEqual(kortixPermissionsFromGrant(value));
    }
  });

  test('a block reads either shape; a shared set or no set is Off', () => {
    expect(agentBlockKortixPermissions({ kortix_permissions: '*' })).toBe('all');
    expect(agentBlockKortixPermissions({ kortix_cli: ['workspace.read'] })).toEqual(['project.read']);
    expect(agentBlockKortixPermissions({ policy_sets: { kortix: { policies: [ALLOW_ALL] } } })).toBe('all');
    expect(agentBlockKortixPermissions({ policy_sets: { kortix: 'shared' } })).toEqual([]);
    expect(agentBlockKortixPermissions({})).toEqual([]);
    expect(kortixPermissionsFromPolicySet({ policies: 'bad' })).toEqual([]);
  });
});

describe('the older key is read and validated as before', () => {
  test('a reader and a fix keep the key: no warning, no rewrite', () => {
    const old = file('    connectors: "*"\n    # the Kortix API\n    kortix_permissions: "*"\n    secrets: "*"\n');
    expect(agentOf(old).kortix_permissions).toBe('*');
    expect(agentOf(old).policy_sets).toBeUndefined();
    expect(fixManifestText(old).text).toBe(old);
    expect(validateManifest(old).issues).toEqual([]);
  });

  test('the key beside permission rules says the permissions twice: an error', () => {
    const text = file('    policy_sets:\n      kortix:\n        policies: [{ match: workspace.read, action: block }]\n    kortix_permissions: "*"\n');
    const issue = validateManifest(text).issues.find((candidate) => candidate.path === 'agents.a.kortix_permissions');
    expect(issue).toMatchObject({ severity: 'error' });
    expect(issue?.message).toContain('twice');
  });

  test('beside the deprecated kortix_cli the conflict stays an error', () => {
    const text = file('    kortix_cli: [project.file.read]\n    kortix_permissions: [project.read]\n');
    expect(agentOf(text).kortix_permissions).toEqual(['project.read']);
    expect(validateManifest(text).issues.filter((issue) => issue.severity === 'error').map((issue) => issue.path)).toContain('agents.a.kortix_cli');
  });
});

describe('the switch to Drive-style access converts the key exactly (kortixPermissionsAsRules)', () => {
  const asRules = (lines: string) => kortixPermissionsAsRules(agentOf(file(lines)));

  test('"*" with no set: one Allow of workspace.*, where the key was', () => {
    const block = asRules('    connectors: "*"\n    kortix_permissions: "*"\n    secrets: "*"\n');
    expect(block).toEqual({ prompt: 'x', tools: 'all', connectors: '*', policy_sets: { kortix: { policies: [ALLOW_ALL] } }, secrets: '*' });
    expect(Object.keys(block!)).toEqual(['prompt', 'tools', 'connectors', 'policy_sets', 'secrets']);
  });

  test('a list: an Allow per permission, then Block workspace.*', () => {
    expect(asRules('    kortix_permissions: [workspace.read, workspace.session.read]\n')?.policy_sets).toEqual({
      kortix: { policies: [{ match: 'workspace.read', action: 'always_run' }, { match: 'workspace.session.read', action: 'always_run' }, BLOCK_ALL] },
    });
  });

  test('Off with no set: the key goes, nothing is added (no set is Off)', () => {
    for (const off of ['none', '[]', 'nothing']) {
      const block = asRules(`    kortix_permissions: ${off}\n`);
      expect(block).not.toBeNull();
      expect(block!.kortix_permissions).toBeUndefined();
      expect(block!.policy_sets).toBeUndefined();
    }
  });

  test('an own set with rules keeps them and gets the permission rules after them', () => {
    const own = '    policy_sets:\n      kortix:\n        policies:\n          - match: "@agents"\n            action: always_run\n';
    expect(asRules(`${own}    kortix_permissions: [workspace.read]\n`)?.policy_sets).toEqual({
      kortix: { policies: [{ match: '@agents', action: 'always_run' }, { match: 'workspace.read', action: 'always_run' }, BLOCK_ALL] },
    });
    expect(asRules(`${own}    kortix_permissions: "*"\n`)?.policy_sets).toEqual({ kortix: { policies: [{ match: '@agents', action: 'always_run' }, ALLOW_ALL] } });
    expect(asRules(`${own}    kortix_permissions: none\n`)?.policy_sets).toEqual({ kortix: { policies: [{ match: '@agents', action: 'always_run' }] } });
  });

  test('an empty own set: "*" and Off convert, a list keeps its key', () => {
    const empty = '    policy_sets:\n      kortix: { policies: [] }\n';
    expect(asRules(`${empty}    kortix_permissions: "*"\n`)?.policy_sets).toEqual({ kortix: { policies: [ALLOW_ALL] } });
    expect(asRules(`${empty}    kortix_permissions: none\n`)).toMatchObject({ policy_sets: { kortix: { policies: [] } } });
    expect(asRules(`${empty}    kortix_permissions: [workspace.read]\n`)).toBeNull();
    expect(planKortixPermissionsRead(['workspace.read'], { policies: [] })).toEqual({ kind: 'keep', reason: 'list_needs_rule_set' });
  });

  test('every converted block grants what the key granted', () => {
    for (const value of ['"*"', 'none', '[workspace.read, workspace.session.read]', '[workspace.trigger.*]', '[project.cr.open, workspace.billing.write]']) {
      const before = agentOf(file(`    kortix_permissions: ${value}\n`));
      expect(agentBlockKortixPermissions(kortixPermissionsAsRules(before)!)).toEqual(agentBlockKortixPermissions(before));
    }
  });

  test('the key stays where rules cannot say it exactly, and a switched workspace says why', () => {
    const keeps: Array<[string, string]> = [
      ['    policy_sets:\n      kortix: shared\n    kortix_permissions: "*"\n', 'shared set'],
      ['    kortix_permissions: [project.read, project.room.read]\n', 'grants nothing'],
    ];
    for (const [lines, says] of keeps) {
      const agents = parseManifestText(file(lines)).agents;
      expect(kortixPermissionsAsRules(agentOf(file(lines)))).toBeNull();
      const [issue] = kortixPermissionsKeyIssues(agents, 'agents');
      expect(issue).toMatchObject({ path: 'agents.a.kortix_permissions', severity: 'warning' });
      expect(issue?.message).toContain(says);
      expect(issue?.fix).toBeUndefined();
    }
  });

  test('a switched workspace warns on a key the rules can say, and names the fix', () => {
    const agents = parseManifestText(file('    kortix_permissions: [workspace.read]\n')).agents;
    expect(kortixPermissionsKeyIssues(agents, 'agents')).toEqual([
      expect.objectContaining({ path: 'agents.a.kortix_permissions', severity: 'warning', fix: KORTIX_PERMISSIONS_KEY_FIX }),
    ]);
    expect(kortixPermissionsKeyIssues(parseManifestText(file('    policy_sets:\n      kortix:\n        policies: [{ match: "workspace.*", action: always_run }]\n')).agents, 'agents')).toEqual([]);
  });
});

describe('which inline sets run as a rule set (@<agent>)', () => {
  test('a set of permission rules only does not; any other inline set does', () => {
    expect(kortixSetRunsAsRuleSet({ policies: [ALLOW_ALL] })).toBe(false);
    expect(kortixSetRunsAsRuleSet({ policies: [{ match: 'workspace.read', action: 'always_run' }, BLOCK_ALL] })).toBe(false);
    expect(kortixSetRunsAsRuleSet({ policies: [] })).toBe(true);
    expect(kortixSetRunsAsRuleSet({ policies: [{ match: 'sessions.list', action: 'block' }, ALLOW_ALL] })).toBe(true);
  });
});

describe('a save writes the rules', () => {
  test('the same meaning keeps the set as it is', () => {
    const set = { policies: [{ match: 'sessions.list', action: 'block' }, ALLOW_ALL] };
    expect(planKortixPermissionsWrite('all', set)).toEqual({ set });
    expect(planKortixPermissionsWrite(undefined, undefined)).toEqual({ set: undefined });
  });

  test('a new value replaces the permission rules and keeps the others', () => {
    const set = { description: 'mine', policies: [{ match: 'sessions.list', action: 'block' }, ALLOW_ALL] };
    expect(planKortixPermissionsWrite(['workspace.read'], set)).toEqual({
      set: { description: 'mine', policies: [{ match: 'sessions.list', action: 'block' }, { match: 'workspace.read', action: 'always_run' }, BLOCK_ALL] },
    });
    expect(planKortixPermissionsWrite('none', set)).toEqual({ set: { description: 'mine', policies: [{ match: 'sessions.list', action: 'block' }] } });
    expect(planKortixPermissionsWrite('all', undefined)).toEqual({ set: { policies: [ALLOW_ALL] } });
    expect(planKortixPermissionsWrite('none', undefined)).toEqual({ set: undefined });
  });

  test('a shared or malformed set cannot hold them: the key is written as before', () => {
    expect(planKortixPermissionsWrite('all', 'shared')).toBeNull();
    expect(planKortixPermissionsWrite('all', { policies: 'bad' })).toBeNull();
  });
});

describe('a permission rule\'s match is a glob read in linear time', () => {
  test('`*` matches any run of characters, dots included; case is ignored', () => {
    const allowed = (match: string) => kortixPermissionsFromRules([{ match, action: 'always_run' }, BLOCK_ALL]);
    expect(allowed('workspace.*')).toBe('all');
    expect(allowed('WORKSPACE.SESSION.READ')).toEqual(['project.session.read']);
    expect(allowed('workspace.*.read')).toContain('project.session.read');
    expect(allowed('workspace.*.read')).not.toContain('project.session.start');
    expect(allowed('workspace.*session.r*d')).toEqual(['project.session.read']);
    expect(allowed('workspace.session')).toEqual([]);
  });

  test('a match of many stars against every permission ends at once (no backtracking)', () => {
    // 30 stars in a row: a regex of `.*` per star backtracks for minutes on every permission name.
    const match = `workspace.${'*'.repeat(30)}!`;
    const text = file(`    policy_sets:\n      kortix:\n        policies:\n${Array.from({ length: 20 }, () => `          - { match: "${match}", action: block }\n`).join('')}`);
    const started = performance.now();
    kortixPermissionsFromRules(Array.from({ length: 20 }, () => ({ match, action: 'always_run' })));
    validateManifest(text);
    expect(performance.now() - started).toBeLessThan(500);
  });

  test('a file that skipped validation: a match over 200 characters is read at once, and fails closed', () => {
    const huge = `workspace.${'*'.repeat(1_000_000)}x`;
    const started = performance.now();
    // An Allow that long matches nothing; a Block that long matches everything left.
    expect(kortixPermissionsFromRules([{ match: huge, action: 'always_run' }, { match: 'workspace.session.read', action: 'always_run' }])).toEqual(['project.session.read']);
    expect(kortixPermissionsFromRules([{ match: huge, action: 'block' }, ALLOW_ALL])).toEqual([]);
    expect(performance.now() - started).toBeLessThan(500);
  });

  test('more than 300 permission rules: the set grants nothing, and validation says why', () => {
    const many = Array.from({ length: 301 }, (_, i) => ({ match: `workspace.nope${i}`, action: 'block' }));
    expect(kortixPermissionsFromRules([...many, ALLOW_ALL])).toEqual([]);
    expect(kortixPermissionsFromRules([...many.slice(2), ALLOW_ALL])).toBe('all');
    const text = file(`    policy_sets:\n      kortix:\n        policies:\n${many.map((r) => `          - { match: ${r.match}, action: block }\n`).join('')}`);
    expect(validateManifest(text).issues).toContainEqual(expect.objectContaining({ path: 'agents.a.policy_sets.kortix.policies', severity: 'error' }));
  });

  test('a match longer than 200 characters is an error', () => {
    const text = file(`    policy_sets:\n      kortix:\n        policies:\n          - { match: "workspace.${'a'.repeat(200)}", action: block }\n`);
    expect(validateManifest(text).issues).toContainEqual(
      expect.objectContaining({ path: 'agents.a.policy_sets.kortix.policies[0].match', severity: 'error' }),
    );
  });
});

describe('validation of permission rules', () => {
  test('Ask on a permission is an error; a match that names no permission is a warning', () => {
    const text = file('    policy_sets:\n      kortix:\n        policies:\n          - { match: workspace.read, action: require_approval }\n          - { match: workspace.nope, action: block }\n');
    const issues = validateManifest(text).issues;
    expect(issues).toContainEqual(expect.objectContaining({ path: 'agents.a.policy_sets.kortix.policies[0].action', severity: 'error' }));
    expect(issues).toContainEqual(expect.objectContaining({ path: 'agents.a.policy_sets.kortix.policies[1].match', severity: 'warning' }));
  });
});
