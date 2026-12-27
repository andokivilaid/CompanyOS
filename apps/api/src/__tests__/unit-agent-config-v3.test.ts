/**
 * The agent editor on kortix.yaml. An agent keeps behavior and grants in
 * one YAML block and the prompt in `prompt` or `prompt_file`, so the
 * editor's wire shape (`block` + `block.behavior`) maps onto one block plus at
 * most one prompt file. Pure functions: the route does the git I/O.
 */
import { describe, expect, test } from 'bun:test';
import { validateManifest } from '@kortix/manifest-schema';
import {
  agentConfigViewV3,
  applyAgentBlockV2,
  applyAgentConfigV3,
  applyAgentScopeV2,
  applyDefaultAgentV2,
  grantSecretToAgentV2,
  readAgentBlockV2,
  widenAgentGrantV2,
} from '../projects/lib/agent-config-v2';
import { parseManifestString, serializeManifest, synthesizeBlankManifest } from '../projects/triggers';

const V3 = `
default_agent: support
skills:
  triage: skills/triage
commands:
  report:
    prompt: Write the report.
extensions:
  audit:
    opencode: extensions/audit.ts
agents:
  support:
    description: Answers tickets.
    primary: true
    model: kortix/glm-5.3-flash
    prompt_file: agents/support.md
    tool_permissions:
      bash: ask
    skills: [triage]
    subagents: [researcher]
    commands: [report]
    extensions: [audit]
    codemode: only
    connectors: [github]
    secrets: [STRIPE_KEY]
    kortix_permissions: [project.session.start]
    tools: all
  researcher:
    prompt: You research accounts.
    tools: all
`;

const manifest = () => parseManifestString(V3, 'kortix.yaml');
/** The manifest of a workspace with Drive-style access (`path_access` on, the config volume). */
const switched = () => ({ ...manifest(), agentFiles: true as const });
const ALLOW_ALL = { match: 'workspace.*', action: 'always_run' };
const FILE_READ = { match: 'workspace.file.read', action: 'always_run' };
const BLOCK_REST = { match: 'workspace.*', action: 'block' };
const block = (raw: Record<string, unknown>, name: string) =>
  (raw.agents as Record<string, Record<string, unknown>>)[name]!;

describe('readAgentBlockV2 on v3', () => {
  test('reads the declared block of a v3 agent', () => {
    const read = readAgentBlockV2(manifest(), 'support');

    expect(read).toMatchObject({ ok: true, defaultAgent: 'support' });
    if (!read.ok) return;
    expect(read.block).toMatchObject({ prompt_file: 'agents/support.md', commands: ['report'] });
  });
});

describe('agentConfigViewV3', () => {
  test('splits a block into governance (with the v3 grants and file) and behavior (with the prompt file text)', () => {
    const view = agentConfigViewV3(block(manifest().raw, 'support'), 'Be kind.\n');

    expect(view.behavior).toEqual({
      primary: true,
      description: 'Answers tickets.',
      model: 'kortix/glm-5.3-flash',
      tool_permissions: { bash: 'ask' },
      // The old name, for a client built before the rename (AD93).
      permission: { bash: 'ask' },
      prompt: 'Be kind.\n',
    });
    expect(view.governance).toEqual({
      file: 'agents/support.md',
      skills: ['triage'],
      // The deprecated `subagents` is never served.
      commands: ['report'],
      extensions: ['audit'],
      codemode: 'only',
      connectors: ['github'],
      secrets: ['STRIPE_KEY'],
      kortix_permissions: ['project.session.start'],
      tools: 'all',
    });
  });

  test('an inline prompt is the behavior prompt and no file is served', () => {
    const view = agentConfigViewV3(block(manifest().raw, 'researcher'), null);

    expect(view.behavior).toEqual({ prompt: 'You research accounts.' });
    expect(view.governance.file).toBeUndefined();
  });

});

describe('applyAgentConfigV3', () => {
  test('writes behavior into the YAML block and the prompt into the existing prompt_file', () => {
    const applied = applyAgentConfigV3(manifest(), 'support', {
      governance: { file: 'agents/support.md', skills: 'all', connectors: ['github'], secrets: ['STRIPE_KEY'] },
      behavior: { description: 'Answers tickets fast.', primary: true, temperature: 0.2, prompt: 'Be brief.\n' },
    });

    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.promptWrite).toEqual({ path: 'agents/support.md', content: 'Be brief.\n' });
    expect(block(applied.raw, 'support')).toEqual({
      primary: true,
      description: 'Answers tickets fast.',
      temperature: 0.2,
      prompt_file: 'agents/support.md',
      skills: '*',
      // v3-only grants the body did not send are kept; the deprecated `subagents` is dropped.
      commands: ['report'],
      extensions: ['audit'],
      codemode: 'only',
      connectors: ['github'],
      secrets: ['STRIPE_KEY'],
    });
    expect(validateManifest(applied.raw).valid).toBe(true);
  });

  test('a governance-only edit keeps behavior, the prompt and the prompt file untouched', () => {
    const applied = applyAgentConfigV3(manifest(), 'support', { governance: { connectors: 'all' } });

    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.promptWrite).toBeNull();
    expect(block(applied.raw, 'support')).toMatchObject({
      description: 'Answers tickets.',
      model: 'kortix/glm-5.3-flash',
      prompt_file: 'agents/support.md',
      tool_permissions: { bash: 'ask' },
      // The wire's `all` is written as kortix.yaml's canonical "*".
      connectors: '*',
    });
    expect(block(applied.raw, 'support').secrets).toBeUndefined();
  });

  test('"every name" is `all` on the wire and "*" in the file; a value that already says it is kept', () => {
    const text = V3.replace('    connectors: [github]\n', '    connectors: "*"\n').replace('    tool_permissions:\n      bash: ask\n', '    tool_permissions:\n      bash: all\n');
    const starred = parseManifestString(text, 'kortix.yaml');
    const read = readAgentBlockV2(starred, 'support');
    if (!read.ok || !read.block) throw new Error('no block');
    const view = agentConfigViewV3(read.block, null);
    expect(view.governance).toMatchObject({ connectors: 'all', tools: 'all' });
    expect(view.behavior.tool_permissions).toEqual({ bash: 'allow' });
    // A GET → PUT round trip writes back what the file said, byte for byte.
    const applied = applyAgentConfigV3(starred, 'support', { governance: view.governance, behavior: view.behavior });
    if (!applied.ok) throw new Error(applied.error);
    expect(block(applied.raw, 'support')).toMatchObject({ connectors: '*', tools: 'all', tool_permissions: { bash: 'all' } });
    // A changed rule is written as sent.
    const changed = applyAgentConfigV3(starred, 'support', { governance: view.governance, behavior: { ...view.behavior, tool_permissions: { bash: 'deny' } } });
    if (!changed.ok) throw new Error(changed.error);
    expect(block(changed.raw, 'support').tool_permissions).toEqual({ bash: 'deny' });
  });

  // AD93: `permission` is the old name of `tool_permissions`.
  describe('the old name `permission`', () => {
    const OLD = V3.replace('    tool_permissions:\n      bash: ask\n', '    permission:\n      bash: ask\n');
    const view = () => {
      const read = readAgentBlockV2(parseManifestString(OLD, 'kortix.yaml'), 'support');
      if (!read.ok || !read.block) throw new Error('no block');
      return agentConfigViewV3(read.block, null);
    };
    const save = (behavior: Record<string, unknown>) => {
      const applied = applyAgentConfigV3(parseManifestString(OLD, 'kortix.yaml'), 'support', { governance: view().governance, behavior });
      if (!applied.ok) throw new Error(applied.error);
      return block(applied.raw, 'support');
    };

    test('a file with the old key is served under both names', () => {
      expect(view().behavior.tool_permissions).toEqual({ bash: 'ask' });
      expect(view().behavior.permission).toEqual({ bash: 'ask' });
    });

    test('an unchanged save writes `tool_permissions` and drops the old key', () => {
      const saved = save(view().behavior);
      expect(saved.tool_permissions).toEqual({ bash: 'ask' });
      expect(saved).not.toHaveProperty('permission');
    });

    test('an older client that sends `permission` saves `tool_permissions`', () => {
      const { tool_permissions: _, ...older } = view().behavior;
      const saved = save({ ...older, permission: { bash: 'deny' } });
      expect(saved.tool_permissions).toEqual({ bash: 'deny' });
      expect(saved).not.toHaveProperty('permission');
    });

    test('both keys sent: the one that changed the stored rules wins', () => {
      // An older client spread the view and edited the old key.
      expect(save({ ...view().behavior, permission: { bash: 'deny' } }).tool_permissions).toEqual({ bash: 'deny' });
      // A newer client edited the new key and kept a stale old one.
      expect(save({ ...view().behavior, tool_permissions: { bash: 'allow' }, permission: { bash: 'ask' } }).tool_permissions).toEqual({ bash: 'allow' });
    });

    test('both keys sent, both changed and different: refused', () => {
      const applied = applyAgentConfigV3(parseManifestString(OLD, 'kortix.yaml'), 'support', {
        governance: view().governance,
        behavior: { ...view().behavior, tool_permissions: { bash: 'allow' }, permission: { bash: 'deny' } },
      });
      expect(applied).toMatchObject({ ok: false });
      if (applied.ok) return;
      expect(applied.error).toContain('tool_permissions');
    });
  });

  test('an inline prompt stays inline', () => {
    const applied = applyAgentConfigV3(manifest(), 'researcher', {
      governance: {},
      behavior: { prompt: 'You research accounts and cite sources.' },
    });

    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.promptWrite).toBeNull();
    expect(block(applied.raw, 'researcher')).toEqual({ prompt: 'You research accounts and cite sources.' });
  });

  test('a new agent with a prompt gets agents/<name>.md as its prompt file', () => {
    const applied = applyAgentConfigV3(manifest(), 'writer', {
      governance: { skills: ['triage'] },
      behavior: { mode: 'all', prompt: 'You write.\n' },
    });

    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.promptWrite).toEqual({ path: 'agents/writer.md', content: 'You write.\n' });
    // An old client's `mode: all` maps to no `primary`, and `mode` is never written.
    expect(block(applied.raw, 'writer')).toEqual({ prompt_file: 'agents/writer.md', skills: ['triage'] });
  });

  test('clearing an inline prompt removes the key', () => {
    const applied = applyAgentConfigV3(manifest(), 'researcher', { governance: {}, behavior: {} });

    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(block(applied.raw, 'researcher')).toEqual({});
  });

  test('a v3 grant sent as none clears it', () => {
    const applied = applyAgentConfigV3(manifest(), 'support', {
      governance: { commands: 'none', extensions: 'none' },
    });

    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    const next = block(applied.raw, 'support');
    expect(next.subagents).toBeUndefined();
    expect(next.commands).toBeUndefined();
    expect(next.extensions).toBeUndefined();
  });

  test('context: summary is written, record (the default) removes the key, and an omitted one is kept', () => {
    const off = applyAgentConfigV3(manifest(), 'support', { governance: { context: 'summary' } });
    expect(off.ok).toBe(true);
    if (!off.ok) return;
    expect(block(off.raw, 'support').context).toBe('summary');

    const reparsed = parseManifestString(serializeManifest({ ...manifest(), raw: off.raw }), 'kortix.yaml');
    const kept = applyAgentConfigV3(reparsed, 'support', { governance: {} });
    if (!kept.ok) throw new Error(kept.error);
    expect(block(kept.raw, 'support').context).toBe('summary');

    const on = applyAgentConfigV3(reparsed, 'support', { governance: { context: 'record' } });
    if (!on.ok) throw new Error(on.error);
    expect(block(on.raw, 'support')).not.toHaveProperty('context');
  });

  test('a governance write that still sends repository_access or workspace writes neither key', () => {
    for (const governance of [{ repository_access: false }, { repository_access: true }, { workspace: { project_repository: true } }, { skills: 'all' }]) {
      const applied = applyAgentConfigV3(manifest(), 'researcher', { governance } as never);
      expect(applied.ok).toBe(true);
      if (!applied.ok) return;
      expect(block(applied.raw, 'researcher')).not.toHaveProperty('workspace');
      expect(block(applied.raw, 'researcher')).not.toHaveProperty('repository_access');
    }
  });

  test('refuses a different file than the current prompt_file', () => {
    const applied = applyAgentConfigV3(manifest(), 'support', { governance: { file: 'agents/other.md' } });

    expect(applied).toMatchObject({ ok: false });
    if (applied.ok) return;
    expect(applied.error).toContain('agents/support.md');
  });

  test('the deprecated kortix_cli beside a different kortix_permissions is refused; the same value saves one form', () => {
    for (const m of [manifest(), switched()]) {
      const refused = applyAgentConfigV3(m, 'support', {
        governance: { kortix_cli: ['project.file.read'], kortix_permissions: ['project.secret.read'] },
      });
      expect(refused).toMatchObject({ ok: false });
      if (refused.ok) return;
      expect(refused.error).toContain('kortix_cli must match kortix_permissions');
    }

    const governance = { kortix_cli: ['project.file.read'], kortix_permissions: ['project.file.read'] };
    const kept = applyAgentConfigV3(manifest(), 'support', { governance });
    if (!kept.ok) throw new Error(kept.error);
    expect(block(kept.raw, 'support')).toMatchObject({ kortix_permissions: ['project.file.read'] });
    expect(block(kept.raw, 'support').kortix_cli).toBeUndefined();
    expect(block(kept.raw, 'support').policy_sets).toBeUndefined();

    const rules = applyAgentConfigV3(switched(), 'support', { governance });
    if (!rules.ok) throw new Error(rules.error);
    const support = block(rules.raw, 'support');
    expect(support.kortix_cli).toBeUndefined();
    expect(support.kortix_permissions).toBeUndefined();
    expect(support.policy_sets).toEqual({ kortix: { policies: [FILE_READ, BLOCK_REST] } });
  });

  test('AD95: only with Drive-style access does a save write the permissions as kortix rules; elsewhere the key, as before', () => {
    const off = applyAgentConfigV3(manifest(), 'support', { governance: { kortix_permissions: 'all' } });
    if (!off.ok) throw new Error(off.error);
    expect(block(off.raw, 'support').kortix_permissions).toBe('*');
    expect(block(off.raw, 'support').policy_sets).toBeUndefined();

    const on = applyAgentConfigV3(switched(), 'support', { governance: { kortix_permissions: 'all' } });
    if (!on.ok) throw new Error(on.error);
    expect(block(on.raw, 'support').kortix_permissions).toBeUndefined();
    expect(block(on.raw, 'support').policy_sets).toEqual({ kortix: { policies: [ALLOW_ALL] } });
  });

  test('AD95: outside Drive-style access a rules block saves back as the key; the view serves either form as kortix_permissions', () => {
    const rules = parseManifestString(V3.replace('    kortix_permissions: [project.session.start]\n', `    policy_sets:\n      kortix:\n        policies:\n          - { match: workspace.file.read, action: always_run }\n          - { match: "workspace.*", action: block }\n`), 'kortix.yaml');
    const view = agentConfigViewV3(block(rules.raw, 'support'), null);
    expect(view.governance.kortix_permissions).toEqual(['workspace.file.read']);
    expect(view.governance.policy_sets).toBeUndefined();

    const saved = applyAgentConfigV3(rules, 'support', { governance: view.governance });
    if (!saved.ok) throw new Error(saved.error);
    expect(block(saved.raw, 'support').kortix_permissions).toEqual(['workspace.file.read']);
    expect(block(saved.raw, 'support').policy_sets).toBeUndefined();

    const widened = widenAgentGrantV2(rules, 'support', 'kortix_permissions', 'workspace.secret.read');
    if (!widened.ok) throw new Error(widened.error);
    expect(block(widened.raw, 'support').kortix_permissions).toEqual(['workspace.file.read', 'workspace.secret.read']);
    expect(block(widened.raw, 'support').policy_sets).toBeUndefined();

    const widenedOn = widenAgentGrantV2({ ...rules, agentFiles: true }, 'support', 'kortix_permissions', 'workspace.secret.read');
    if (!widenedOn.ok) throw new Error(widenedOn.error);
    expect(block(widenedOn.raw, 'support').kortix_permissions).toBeUndefined();
    expect(block(widenedOn.raw, 'support').policy_sets).toEqual({
      kortix: { policies: [FILE_READ, { match: 'workspace.secret.read', action: 'always_run' }, BLOCK_REST] },
    });
  });

  test('a grant naming an unregistered thing is a validation error', () => {
    const applied = applyAgentConfigV3(manifest(), 'support', { governance: { extensions: ['nope'] } });

    expect(applied).toMatchObject({ ok: false });
    if (applied.ok) return;
    expect(applied.error).toContain('agents.support.extensions');
  });

  test('primary: true writes `primary: true` and drops the deprecated `mode` and `hidden`; false deletes the key', () => {
    // A file read without the deprecation rewrite still holds the old keys.
    const old = manifest();
    Object.assign(block(old.raw, 'researcher'), { mode: 'subagent', hidden: true });
    const promoted = applyAgentConfigV3(old, 'researcher', { governance: {}, behavior: { primary: true, prompt: 'You research accounts.' } });
    if (!promoted.ok) throw new Error(promoted.error);
    expect(block(promoted.raw, 'researcher')).toEqual({ primary: true, prompt: 'You research accounts.' });

    const demoted = applyAgentConfigV3(manifest(), 'support', { governance: {}, behavior: { primary: false } });
    if (!demoted.ok) throw new Error(demoted.error);
    expect(block(demoted.raw, 'support')).not.toHaveProperty('primary');
  });

  test('an old client: `mode: primary` maps to `primary: true`; a body with neither keeps the agent\'s; a governance edit migrates `mode`', () => {
    const mapped = applyAgentConfigV3(manifest(), 'researcher', { governance: {}, behavior: { mode: 'primary', prompt: 'R.' } });
    if (!mapped.ok) throw new Error(mapped.error);
    expect(block(mapped.raw, 'researcher')).toEqual({ primary: true, prompt: 'R.' });

    const kept = applyAgentConfigV3(manifest(), 'support', { governance: {}, behavior: { description: 'Answers.' } });
    if (!kept.ok) throw new Error(kept.error);
    expect(block(kept.raw, 'support').primary).toBe(true);

    const old = manifest();
    const support = block(old.raw, 'support');
    delete support.primary;
    support.mode = 'primary';
    const touched = applyAgentConfigV3(old, 'support', { governance: { connectors: 'all' } });
    if (!touched.ok) throw new Error(touched.error);
    expect(block(touched.raw, 'support')).toMatchObject({ primary: true });
    expect(block(touched.raw, 'support')).not.toHaveProperty('mode');
  });

  test('a v2-only behavior key is refused', () => {
    const applied = applyAgentConfigV3(manifest(), 'support', {
      governance: {},
      behavior: { permission: { skill: { '*': 'allow' } } },
    });

    expect(applied).toMatchObject({ ok: false });
  });
});

describe('the v2 writers accept a v3 manifest', () => {
  test('applyDefaultAgentV2 sets a v3 default agent', () => {
    expect(applyDefaultAgentV2(manifest(), 'support').ok).toBe(true);
  });

  test('applyAgentScopeV2 edits a v3 agent scope', () => {
    const applied = applyAgentScopeV2(manifest(), 'support', { env: 'all' });

    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(block(applied.raw, 'support')).toMatchObject({ secrets: '*', prompt_file: 'agents/support.md' });
  });

  test('grantSecretToAgentV2 grants a secret to a v3 agent (kortix secrets grant)', () => {
    const granted = grantSecretToAgentV2(manifest(), 'researcher', 'HELPDESK_TOKEN');

    expect(granted).toMatchObject({ ok: true, alreadyGranted: false });
    if (!granted.ok) return;
    expect(block(granted.raw, 'researcher')).toEqual({ prompt: 'You research accounts.', tools: 'all', secrets: ['HELPDESK_TOKEN'] });
  });
});

describe('synthesizeBlankManifest', () => {
  test('a blank project reads as a valid manifest with the worker agent and no kortix_version', () => {
    const synthesized = synthesizeBlankManifest({ name: 'blank', manifestPath: null });

    expect(synthesized.raw).not.toHaveProperty('kortix_version');
    expect(validateManifest(synthesized.raw).issues.filter((issue) => issue.severity === 'error')).toEqual([]);
    expect(serializeManifest(synthesized)).not.toContain('kortix_version');
    expect(block(synthesized.raw, 'worker')).toMatchObject({
      primary: true,
      skills: '*',
      connectors: '*',
      secrets: '*',
      kortix_permissions: '*',
    });
    expect(serializeManifest(synthesized)).toContain('skills: "*"');
  });
});

describe('the shipped v3 starter compiles', () => {
  test('every agent compiles with its prompt file; the built-ins are off; the starter registers no extension', async () => {
    const { getStarterFiles } = await import('@kortix/starter');
    const { compileAgentConfig } = await import('../projects/lib/compile-agent-config');
    const files = Object.fromEntries(getStarterFiles({ projectName: 'Acme' }).map((file) => [file.path, file.content]));
    const raw = parseManifestString(files['kortix.yaml']!, 'kortix.yaml').raw;

    const compiled = compileAgentConfig(raw, files);

    expect(compiled.schema).toBe(3);
    expect(compiled.manifest_issues?.filter((issue) => issue.severity === 'error') ?? []).toEqual([]);
    // The starter's default is My Kortix, which is built in: the compiled set
    // holds only declared agents, and session create adds My Kortix.
    expect(raw.default_agent).toBe('mykortix');
    expect(compiled.default_agent).toBeUndefined();
    expect(compiled.agent.worker!.prompt?.trim()).toBeTruthy();
    expect(compiled.extensions ?? {}).toEqual({});
    for (const builtin of ['build', 'plan', 'general', 'explore']) expect(compiled.agent[builtin]).toEqual({ disable: true });
    expect(Object.keys(compiled.skills ?? {})).toContain('pdf');
  });
});

describe('the editor writes `environment`, never `workspace`', () => {
  test('a write drops `workspace` (repos and setup live on the environment) and keeps `environment`', () => {
    const workspace = { repos: [{ path: '/workspace' }], setup: ['pnpm install'] };
    const applied = applyAgentConfigV3(manifest(), 'researcher', { governance: { workspace, environment: 'ml', skills: 'all' } } as never);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(block(applied.raw, 'researcher')).not.toHaveProperty('workspace');
    expect(block(applied.raw, 'researcher').environment).toBe('ml');
    expect(agentConfigViewV3(block(applied.raw, 'researcher'), null).governance.environment).toBe('ml');
  });
});
