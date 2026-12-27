/**
 * One file per agent (Drive-style Access Plan A1.2, A1.3), as pure functions:
 * the split that turning `path_access` on runs (`planAgentSplit`: config
 * files in, the version to save out), and what a manifest writer saves while
 * the flag is on (`manifestWrites` with `agentFiles`). Every fixture is
 * synthetic.
 */
import { describe, expect, test } from 'bun:test';
import { ManifestImportError, parseManifestText, resolveManifestImportsSync } from '@kortix/manifest-schema';
import { planAgentSplit, type AgentSplitPlan } from '../projects/agent-split-plan';
import { applyAgentConfigV3 } from '../projects/lib/agent-config-v2';
import { manifestWrites } from '../projects/manifest-io';
import type { ParsedManifest } from '../projects/trigger-types';

const ROOT = `# Synthetic workspace config.
default_agent: alpha
imports:
  - team/shared.yaml
  - team/only.yaml
skills:
  triage: skills/triage # the triage skill
agents:
  # The main agent.
  alpha:
    description: Answers questions.
    primary: true
    prompt_file: agents/alpha.md
    skills: [triage]
  beta:
    description: Writes drafts.
    prompt_file: agents/beta.md
triggers:
  - slug: nightly
    on: { cron: "0 3 * * *" }
    run: { agent: alpha, prompt: Summarize the day. }
`;

const SHARED = `skills:
  review: skills/review
agents:
  gamma:
    description: Reviews.
    prompt_file: prompts/gamma.md
`;

const ONLY = `agents:
  delta:
    description: Inline prompt.
    prompt: You are delta.
`;

const PROMPTS = new Map([
  ['agents/alpha.md', '---\nname: alpha\n---\nYou are alpha.\nBe brief.\n'],
  ['agents/beta.md', 'You are beta.\n'],
  ['prompts/gamma.md', 'You are gamma.\n'],
]);

const tree = (entries: Record<string, string>) => new Map(Object.entries(entries));

function split(plan: AgentSplitPlan) {
  if (plan.status !== 'split') throw new Error(`expected a split, got ${JSON.stringify(plan)}`);
  return { ...plan, file: (path: string) => plan.files.find((f) => f.path === path)?.content };
}

/** The tree after a planned split. */
function applied(files: Map<string, string>, plan: ReturnType<typeof split>): Map<string, string> {
  const after = new Map(files);
  for (const path of plan.removes) after.delete(path);
  for (const file of plan.files) after.set(file.path, file.content);
  return after;
}

describe('planAgentSplit', () => {
  const files = tree({ 'kortix.yaml': ROOT, 'team/shared.yaml': SHARED, 'team/only.yaml': ONLY });

  test('moves every agent, root or imported, into agents/<name>.yaml with its prompt inline', () => {
    const plan = split(planAgentSplit({ rootPath: 'kortix.yaml', files, prompts: PROMPTS }));

    expect(plan.agents).toEqual(['alpha', 'beta', 'gamma', 'delta']);
    expect(plan.inlined).toEqual(['alpha', 'beta', 'gamma']);
    // The root keeps its comments and every root key; `agents/` replaces the emptied import, and the trigger moves into
    // its own file, imported by `triggers/` (AD91).
    expect(plan.file('kortix.yaml')).toBe(`# Synthetic workspace config.
default_agent: alpha
imports:
  - team/shared.yaml
  - agents/
  - triggers/
skills:
  triage: skills/triage # the triage skill
`);
    expect(parseManifestText(plan.file('triggers/nightly.yaml')!)).toEqual({ triggers: [{ slug: 'nightly', on: { cron: '0 3 * * *' }, run: { agent: 'alpha', prompt: 'Summarize the day.' } }] });
    expect(plan.moves).toEqual([{ key: 'triggers', id: 'nightly', from: 'kortix.yaml', to: 'triggers/nightly.yaml' }]);
    expect(plan.message).toBe('Move each agent, connector, trigger and other resource into its own file');
    // The prompt is the file's body: the frontmatter the compile ignores is not copied.
    expect(plan.file('agents/alpha.yaml')).toBe(`agents:
  alpha:
    description: Answers questions.
    primary: true
    prompt: |
      You are alpha.
      Be brief.
    skills:
      - triage
    tools: "*"
`);
    expect(plan.file('agents/delta.yaml')).toContain('prompt: You are delta.');
    // An imported file keeps what is not an agent; one left with nothing is removed.
    expect(plan.file('team/shared.yaml')).toBe('skills:\n  review: skills/review\n');
    expect(plan.removes.sort()).toEqual(['agents/alpha.md', 'agents/beta.md', 'prompts/gamma.md', 'team/only.yaml']);
    // A folder import merges in path order (delta before gamma): the compiled agents match, their order does not.
    expect(plan.etagUnchanged).toBe(false);
  });

  test('a tree already in the layout plans no version', () => {
    const first = split(planAgentSplit({ rootPath: 'kortix.yaml', files, prompts: PROMPTS }));

    expect(planAgentSplit({ rootPath: 'kortix.yaml', files: applied(files, first), prompts: new Map() })).toEqual({ status: 'unchanged', agents: 4 });
  });

  test('agents in the order a folder merges them keep the compiled config byte for byte', () => {
    const plan = split(
      planAgentSplit({
        rootPath: 'kortix.yaml',
        files: tree({ 'kortix.yaml': 'default_agent: alpha\nagents:\n  alpha:\n    prompt_file: agents/alpha.md\n  beta:\n    prompt: You are beta.\n' }),
        prompts: PROMPTS,
      }),
    );

    expect(plan.etagUnchanged).toBe(true);
    // No `imports` before: the key takes the place of `agents`.
    expect(plan.file('kortix.yaml')).toBe('default_agent: alpha\nimports:\n  - agents/\n');
  });

  test('two agents that name one prompt file get one copy each, and the file goes', () => {
    const plan = split(
      planAgentSplit({
        rootPath: 'kortix.yaml',
        files: tree({ 'kortix.yaml': 'agents:\n  one:\n    prompt_file: shared/p.md\n  two:\n    prompt_file: shared/p.md\n' }),
        prompts: new Map([['shared/p.md', 'Shared words.\n']]),
      }),
    );

    expect(plan.file('agents/one.yaml')).toContain('prompt: |\n      Shared words.\n');
    expect(plan.file('agents/two.yaml')).toContain('prompt: |\n      Shared words.\n');
    expect(plan.removes).toEqual(['shared/p.md']);
  });

  test('a prompt file a command still names stays', () => {
    const plan = split(
      planAgentSplit({
        rootPath: 'kortix.yaml',
        files: tree({ 'kortix.yaml': 'commands:\n  brief:\n    prompt_file: shared/p.md\nagents:\n  one:\n    prompt_file: shared/p.md\n' }),
        prompts: new Map([['shared/p.md', 'Shared words.\n']]),
      }),
    );

    expect(plan.removes).toEqual([]);
    expect(plan.keptPromptFiles).toEqual(['shared/p.md']);
  });

  test('a prompt file that does not exist stays `prompt_file`: the agent is off before and after', () => {
    const plan = split(
      planAgentSplit({ rootPath: 'kortix.yaml', files: tree({ 'kortix.yaml': 'agents:\n  ghost:\n    prompt_file: agents/ghost.md\n' }), prompts: new Map() }),
    );

    expect(plan.file('agents/ghost.yaml')).toContain('prompt_file: agents/ghost.md');
    expect(plan.inlined).toEqual([]);
    expect(plan.removes).toEqual([]);
  });

  test('an empty prompt file stays `prompt_file`: inline, an empty prompt would change the compiled config', () => {
    const files = tree({ 'kortix.yaml': 'agents:\n  worker:\n    description: Works.\n    prompt_file: agents/worker.md\n' });
    for (const empty of ['', '\n', '---\nname: worker\n---\n']) {
      const plan = split(planAgentSplit({ rootPath: 'kortix.yaml', files, prompts: new Map([['agents/worker.md', empty]]) }));
      expect(plan.file('agents/worker.yaml')).toContain('prompt_file: agents/worker.md');
      expect(plan.inlined).toEqual([]);
      expect(plan.removes).toEqual([]);
    }
  });

  test('a manifest with no agent plans no version', () => {
    expect(planAgentSplit({ rootPath: 'kortix.yaml', files: tree({ 'kortix.yaml': 'skills:\n  triage: skills/triage\n' }), prompts: new Map() })).toEqual({
      status: 'unchanged',
      agents: 0,
    });
  });

  test('refuses an agent name that is not a file stem', () => {
    const plan = planAgentSplit({ rootPath: 'kortix.yaml', files: tree({ 'kortix.yaml': 'agents:\n  Support.Bot:\n    prompt: Hi.\n' }), prompts: new Map() });

    expect(plan).toMatchObject({ status: 'refused', httpStatus: 409, code: 'agent_name_not_file_stem', detail: { agents: ['Support.Bot'] } });
  });

  test('refuses a legacy manifest and a version with no manifest', () => {
    expect(planAgentSplit({ rootPath: 'kortix.yaml', files: tree({ 'kortix.yaml': 'kortix_version: 2\nagents:\n  one: {}\n' }), prompts: new Map() })).toMatchObject({
      status: 'refused',
      code: 'agent_split_legacy_manifest',
    });
    expect(planAgentSplit({ rootPath: 'kortix.yaml', files: new Map(), prompts: new Map() })).toMatchObject({ status: 'refused', code: 'agent_split_no_manifest' });
  });

  test('refuses a YAML file under agents/ that the manifest does not import', () => {
    const plan = planAgentSplit({
      rootPath: 'kortix.yaml',
      files: tree({ 'kortix.yaml': 'agents:\n  one:\n    prompt: Hi.\n', 'agents/one.yaml': 'agents:\n  other:\n    prompt: Mine.\n' }),
      prompts: new Map(),
    });

    expect(plan).toMatchObject({ status: 'refused', httpStatus: 409, code: 'agent_split_path_taken', detail: { paths: ['agents/one.yaml'] } });
  });

  test('refuses when the prompts inline would pass the bound Kortix reads', () => {
    const plan = planAgentSplit({
      rootPath: 'kortix.yaml',
      files: tree({ 'kortix.yaml': 'agents:\n  big:\n    prompt_file: agents/big.md\n' }),
      prompts: new Map([['agents/big.md', 'word '.repeat(220_000)]]),
    });

    expect(plan).toMatchObject({ status: 'refused', httpStatus: 413, code: 'agent_split_too_large' });
  });
});

/** A ParsedManifest as `loadManifestForEdit` gives it with `path_access` on, over in-memory files. */
function editable(files: Record<string, string>): ParsedManifest {
  const text = files['kortix.yaml']!;
  const root = { path: 'kortix.yaml', raw: parseManifestText(text), text };
  if (!Array.isArray(root.raw.imports)) return { raw: root.raw, path: 'kortix.yaml', source: text, agentFiles: true };
  const imports = resolveManifestImportsSync(root, {
    list: (path) => Object.keys(files).filter((p) => p === path || p.startsWith(`${path}/`)).map((p) => ({ path: p })),
    read: (path) => {
      if (files[path] === undefined) throw new ManifestImportError(`${path} is missing`);
      return files[path]!;
    },
  });
  return { raw: structuredClone(imports.raw), path: 'kortix.yaml', source: text, imports, agentFiles: true };
}

const withAgents = (manifest: ParsedManifest, agents: Record<string, unknown>): ParsedManifest => ({ ...manifest, raw: { ...manifest.raw, agents } });

describe('manifestWrites with agentFiles (path_access on)', () => {
  const SPLIT = {
    'kortix.yaml': '# Root.\ndefault_agent: alpha\nimports:\n  - agents/\n',
    'agents/alpha.yaml': 'agents:\n  alpha:\n    prompt: You are alpha.\n    tools: "*"\n',
    'agents/beta.yaml': 'agents:\n  beta:\n    prompt: You are beta.\n    tools: "*"\n',
  };

  test('a new agent goes to its own file, prompt inline, and the root is not written', () => {
    const manifest = editable(SPLIT);
    const writes = manifestWrites(withAgents(manifest, { ...(manifest.raw.agents as object), gamma: { prompt: 'You are gamma.\n', tools: '*' } }));

    expect(writes.files).toEqual([{ path: 'agents/gamma.yaml', content: 'agents:\n  gamma:\n    prompt: |\n      You are gamma.\n    tools: "*"\n' }]);
    expect(writes.deletes).toEqual([]);
  });

  test('a root with no imports gets `agents/` and nothing else', () => {
    const writes = manifestWrites(withAgents(editable({ 'kortix.yaml': '# Root.\nskills:\n  triage: skills/triage\n' }), { alpha: { prompt: 'Hi.', tools: '*' } }));

    expect(writes.files).toEqual([
      { path: 'kortix.yaml', content: '# Root.\nskills:\n  triage: skills/triage\nimports:\n  - agents/\n' },
      { path: 'agents/alpha.yaml', content: 'agents:\n  alpha:\n    prompt: Hi.\n    tools: "*"\n' },
    ]);
  });

  test('a removed agent takes its file; the last one takes the `agents/` entry too', () => {
    const manifest = editable(SPLIT);
    const { alpha } = manifest.raw.agents as Record<string, unknown>;
    const one = manifestWrites(withAgents(manifest, { alpha }));
    expect(one.deletes).toEqual(['agents/beta.yaml']);
    // Nothing else changed: the root is written as it reads, so the save has a file.
    expect(one.files.map((f) => f.path)).toEqual(['kortix.yaml']);

    const lone = editable({ 'kortix.yaml': '# Root.\nskills:\n  triage: skills/triage\nimports:\n  - agents/\n', 'agents/alpha.yaml': SPLIT['agents/alpha.yaml'] });
    const last = manifestWrites(withAgents(lone, {}));
    expect(last.deletes).toEqual(['agents/alpha.yaml']);
    expect(last.files).toEqual([{ path: 'kortix.yaml', content: '# Root.\nskills:\n  triage: skills/triage\n' }]);
  });

  test('a rename writes the new file and removes the old one', () => {
    const manifest = editable(SPLIT);
    const { alpha, beta } = manifest.raw.agents as Record<string, unknown>;
    const writes = manifestWrites(withAgents(manifest, { alpha, writer: beta }));

    expect(writes.files.map((f) => f.path)).toEqual(['agents/writer.yaml']);
    expect(writes.deletes).toEqual(['agents/beta.yaml']);
  });

  test('an edit that adds and removes no agent saves as with the flag off', () => {
    const manifest = editable(SPLIT);
    const agents = structuredClone(manifest.raw.agents) as Record<string, Record<string, unknown>>;
    agents.alpha!.description = 'Now described.';
    const on = manifestWrites(withAgents(manifest, agents));
    const off = manifestWrites(withAgents({ ...manifest, agentFiles: false }, agents));

    expect(on).toEqual(off);
    expect(on.files.map((f) => f.path)).toEqual(['agents/alpha.yaml']);
  });
});

describe('applyAgentConfigV3 with inlinePrompt (path_access on)', () => {
  const manifest = (): ParsedManifest => ({
    raw: parseManifestText('agents:\n  alpha:\n    prompt_file: agents/alpha.md\n    tools: "*"\n'),
    path: 'kortix.yaml',
    source: 'agents:\n  alpha:\n    prompt_file: agents/alpha.md\n    tools: "*"\n',
  });

  test('a new agent gets its prompt inline and no prompt file', () => {
    const applied = applyAgentConfigV3(manifest(), 'beta', { governance: { tools: 'all' }, behavior: { prompt: 'You are beta.\n' } }, { inlinePrompt: true });

    expect(applied).toMatchObject({ ok: true, promptWrite: null, promptRemove: null });
    if (!applied.ok) return;
    expect((applied.raw.agents as Record<string, Record<string, unknown>>).beta).toMatchObject({ prompt: 'You are beta.\n' });
  });

  test('a prompt edit of an agent with a prompt file writes it inline and names the file to remove', () => {
    const applied = applyAgentConfigV3(manifest(), 'alpha', { governance: { tools: 'all' }, behavior: { prompt: 'New words.\n' } }, { inlinePrompt: true });

    expect(applied).toMatchObject({ ok: true, promptWrite: null, promptRemove: 'agents/alpha.md' });
    if (!applied.ok) return;
    const alpha = (applied.raw.agents as Record<string, Record<string, unknown>>).alpha!;
    expect(alpha.prompt).toBe('New words.\n');
    expect(alpha.prompt_file).toBeUndefined();
  });

  test('without the option a new prompt still becomes agents/<name>.md', () => {
    const applied = applyAgentConfigV3(manifest(), 'beta', { governance: { tools: 'all' }, behavior: { prompt: 'You are beta.\n' } });

    expect(applied).toMatchObject({ ok: true, promptWrite: { path: 'agents/beta.md', content: 'You are beta.\n' }, promptRemove: null });
  });
});
