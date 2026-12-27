import { describe, expect, test } from 'bun:test';
import { syncedRightsRefusal } from './synced-rights';

const manifest = (agents: string, rest = '') => `kortix_version: 3\ndefault_agent: writer\nagents:\n${agents}${rest}`;
const writer = (permissions: string, extra = '') => `  writer:\n    prompt: Write.\n    kortix_permissions: ${permissions}\n${extra}`;
const BASE = manifest(writer('[project.read]'));
const refusalOf = (before: string, after: string) => {
  const side = (content: string) => ({ valid: true, manifest: { path: 'kortix.yaml', content } });
  return syncedRightsRefusal(side(before), side(after));
};
const KORTIX = (rules: string) => `connectors:\n  - slug: kortix\n    provider: mcp\n    url: https://agent.mcp.kortix.com/kortix\n${rules}`;
const ALLOW_INVITE = '    policies:\n      - match: members.invite\n        action: always_run\n';

describe('what a push may not give an agent', () => {
  for (const action of ['member.super_admin.grant', 'member.invite', 'group.members.manage', 'role.update', 'policy.create', 'account.write', 'project.members.manage', 'workspace.members.manage', 'token.create', 'project.credentials.issue', 'project.delete'])
    test(`${action}: refused, and the answer names the agent`, async () => {
      const refusal = await refusalOf(BASE, manifest(writer(`[project.read, ${action}]`)));
      expect(refusal).toMatchObject({ code: 'synced_access_change', paths: ['kortix.yaml'] });
      expect(refusal!.error).toContain('"writer"');
    });

  for (const [what, after] of [
    ['every permission', manifest(writer('all'))],
    ['a new agent with every permission', manifest(`${writer('[project.read]')}  admin:\n    prompt: Run.\n    kortix_permissions: all\n`)],
    ['My Kortix turned on', manifest(writer('[project.read]'), 'builtin_agents:\n  my_kortix: true\n')],
    ['no agent left, so every session runs unrestricted', 'kortix_version: 3\n'],
    ['no default agent, so a default session runs unrestricted', BASE.replace('default_agent: writer\n', '')],
  ] as const)
    test(`${what}: refused`, async () => expect((await refusalOf(BASE, after))?.code).toBe('synced_access_change'));

  // `all` asks a person before an admin write; a list runs what it names.
  for (const [what, after] of [
    ['a list', manifest(writer('[project.read, member.super_admin.grant]'))],
    ['a list in the workspace spelling', manifest(writer('[workspace.members.manage]'))],
    ['a permission set', manifest(writer('all').replace('    kortix_permissions: all\n', '    policy_sets:\n      kortix:\n        permissions: [member.invite]\n'))],
  ] as const)
    test(`every permission narrowed to ${what} that names one, which then runs without asking: refused`, async () =>
      expect(await refusalOf(manifest(writer('all')), after)).toMatchObject({ code: 'synced_access_change', paths: ['kortix.yaml'] }));

  test('a default agent that asks swapped for one that does not: refused', async () => {
    const two = manifest(`${writer('all')}  inviter:\n    prompt: Invite.\n    kortix_permissions: [member.invite]\n`);
    expect(await refusalOf(two, two.replace('default_agent: writer', 'default_agent: inviter'))).toMatchObject({ code: 'synced_access_change' });
  });

  test('ordinary permissions, reads of who has access, and everything taken away pass', async () => {
    expect(await refusalOf(BASE, manifest(writer('[project.read, project.file.write, project.trigger.create, project.secret.read, role.read, policy.read, member.read]')))).toBeNull();
    expect(await refusalOf(manifest(writer('all')), BASE)).toBeNull();
    expect(await refusalOf(BASE, BASE.replace('Write.', 'Write well.'))).toBeNull();
  });

  test('a right the agent already holds is no change', async () => {
    const held = manifest(writer('[project.read, member.invite]'));
    expect(await refusalOf(held, held.replace('Write.', 'Write well.'))).toBeNull();
  });
});

describe('the rules agents follow in Kortix', () => {
  const all = manifest(writer('all'));
  const rules = all + KORTIX(ALLOW_INVITE);
  for (const [what, before, after] of [
    ['a rule on the Kortix connector', all, rules],
    ['its rule removed', rules, all],
    ['a shared set on it', all, all + KORTIX('    policy_sets:\n      loose:\n        policies:\n          - match: members.invite\n            action: always_run\n')],
    ['an agent moved to a set', all, manifest(writer('all', '    policy_sets:\n      kortix: loose\n'))],
    ['an agent with its own rules', all, manifest(writer('all', '    policy_sets:\n      kortix:\n        policies:\n          - match: members.invite\n            action: always_run\n'))],
    ['a workspace rule about Kortix removed', `${all}policies:\n  - match: kortix.members.*\n    action: block\n`, all],
  ] as const)
    test(`${what}: refused`, async () => expect(await refusalOf(before, after)).toMatchObject({ code: 'synced_access_change' }));

  test('a default agent swapped for one that follows other rules in Kortix: refused, both ways', async () => {
    const other = (set: string) => manifest(`${writer('all')}  inviter:\n    prompt: Invite.\n    kortix_permissions: all\n${set}`);
    const loose = other('    policy_sets:\n      kortix:\n        policies:\n          - match: members.invite\n            action: always_run\n');
    const swapped = (text: string) => text.replace('default_agent: writer', 'default_agent: inviter');
    expect(await refusalOf(loose, swapped(loose))).toMatchObject({ code: 'synced_access_change', paths: ['kortix.yaml'] });
    expect(await refusalOf(swapped(loose), loose)).toMatchObject({ code: 'synced_access_change' });
    expect(await refusalOf(swapped(loose), swapped(loose).replace('default_agent: inviter\n', ''))).toMatchObject({ code: 'synced_access_change' });
    expect(await refusalOf(loose, loose.replace('Write.', 'Write well.'))).toBeNull();
    // The same rules on both agents, or rules on another connector: nothing about Kortix changes.
    expect(await refusalOf(other(''), swapped(other('')))).toBeNull();
    const mail = other('    policy_sets:\n      gmail: loose\n');
    expect(await refusalOf(mail, swapped(mail))).toBeNull();
  });

  test('rules on every other connector pass', async () => {
    expect(await refusalOf(all, `${all}connectors:\n  - slug: gmail\n    provider: mcp\n    url: https://example.test/mcp\n${ALLOW_INVITE}policies:\n  - match: gmail.send\n    action: always_run\n`)).toBeNull();
    expect(await refusalOf(all, manifest(writer('all', '    policy_sets:\n      gmail: loose\n')))).toBeNull();
  });
});
