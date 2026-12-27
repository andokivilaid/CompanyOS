/**
 * One file per resource (decision AD91), as pure functions: the split moves
 * each connector, trigger, app, environment, tool, command and extension into
 * its own file in one version (`planAgentSplit`), a writer puts a new entry in
 * its own file (`manifestWrites` with `agentFiles`), the copied grant rows keep
 * every read (`planResourceGrantCopies`), and adding a collection's import
 * entry asks that collection's section action (`requiredManifestActions`).
 * Every fixture is synthetic.
 */
import { describe, expect, test } from 'bun:test';
import { ManifestImportError, parseManifestText, resolveManifestImportsSync } from '@kortix/manifest-schema';
import { planAgentSplit, type AgentSplitPlan } from '../projects/agent-split-plan';
import { requiredManifestActions } from '../projects/change-request-policy';
import { manifestWrites } from '../projects/manifest-io';
import { planResourceGrantCopies, type GrantCopy } from '../projects/resource-split-grants';
import type { ParsedManifest } from '../projects/trigger-types';

const PROJECT = '00000000-0000-4000-8000-000000000001';
const PERSON = '00000000-0000-4000-8000-0000000000a1';
const TEAM = '00000000-0000-4000-8000-0000000000b1';
const ROLE = '00000000-0000-4000-8000-0000000000c1';

const ROOT = `# Synthetic workspace config.
project:
  name: Synthetic
default_agent: alpha
policies:
  - match: delete_*
    action: ask
skills:
  triage: skills/triage
agents:
  alpha:
    description: Answers questions.
    prompt: You are alpha.
connectors:
  - slug: synthetic-crm
    provider: mcp
    url: https://crm.example.test/mcp
triggers:
  - slug: nightly
    on: { cron: "0 3 * * *" }
    run: { agent: alpha, prompt: Summarize the day. }
apps:
  board:
    path: apps/board/dist
    type: static
environments:
  build:
    cpu: 2
tools:
  notes: tools/notes.ts
commands:
  review:
    description: Review the draft.
    prompt: Review it.
extensions:
  linter:
    pi: npm:synthetic-linter@1.0.0
`;

const tree = (files: Record<string, string>) => new Map(Object.entries(files));

function split(result: AgentSplitPlan) {
  if (result.status !== 'split') throw new Error(`expected a split, got ${JSON.stringify(result)}`);
  return { ...result, file: (path: string) => result.files.find((f) => f.path === path)?.content };
}

/** The merged manifest of a tree, as every reader resolves it. */
function merged(files: Record<string, string>): Record<string, unknown> {
  const root = { path: 'kortix.yaml', raw: parseManifestText(files['kortix.yaml']!), text: files['kortix.yaml']! };
  if (!Array.isArray(root.raw.imports)) return root.raw;
  const { raw } = resolveManifestImportsSync(root, {
    list: (path) => Object.keys(files).filter((p) => p === path || p.startsWith(`${path}/`)).map((p) => ({ path: p })),
    read: (path) => {
      if (files[path] === undefined) throw new ManifestImportError(`${path} is missing`);
      return files[path]!;
    },
  });
  const { imports: _imports, ...rest } = raw;
  return rest;
}

describe('planAgentSplit moves every resource into its own file (AD91)', () => {
  const result = split(planAgentSplit({ rootPath: 'kortix.yaml', files: tree({ 'kortix.yaml': ROOT, 'tools/notes.ts': 'export {}' }), prompts: new Map() }));
  const after = Object.fromEntries([['tools/notes.ts', 'export {}'], ...result.files.map((f) => [f.path, f.content] as const)]);

  test('the root keeps its root keys and comments and imports each folder and each connector file', () => {
    expect(result.file('kortix.yaml')).toBe(`# Synthetic workspace config.
project:
  name: Synthetic
default_agent: alpha
policies:
  - match: delete_*
    action: ask
skills:
  triage: skills/triage
imports:
  - agents/
  - connectors/synthetic-crm/connector.yaml
  - triggers/
  - app-configs/
  - environments/
  - tools/
  - commands/
  - extensions/
`);
  });

  test('each entry is alone in its own file', () => {
    expect(parseManifestText(result.file('connectors/synthetic-crm/connector.yaml')!)).toEqual({ connectors: [{ slug: 'synthetic-crm', provider: 'mcp', url: 'https://crm.example.test/mcp' }] });
    expect(parseManifestText(result.file('triggers/nightly.yaml')!)).toEqual({ triggers: [{ slug: 'nightly', on: { cron: '0 3 * * *' }, run: { agent: 'alpha', prompt: 'Summarize the day.' } }] });
    expect(parseManifestText(result.file('app-configs/board.yaml')!)).toEqual({ apps: { board: { path: 'apps/board/dist', type: 'static' } } });
    expect(parseManifestText(result.file('environments/build.yaml')!)).toEqual({ environments: { build: { cpu: 2 } } });
    expect(parseManifestText(result.file('tools/notes.yaml')!)).toEqual({ tools: { notes: 'tools/notes.ts' } });
    expect(parseManifestText(result.file('commands/review.yaml')!)).toEqual({ commands: { review: { description: 'Review the draft.', prompt: 'Review it.' } } });
    expect(parseManifestText(result.file('extensions/linter.yaml')!)).toEqual({ extensions: { linter: { pi: 'npm:synthetic-linter@1.0.0' } } });
    expect(result.moves.map((m) => `${m.key} ${m.id} ${m.from} -> ${m.to}`)).toEqual([
      'connectors synthetic-crm kortix.yaml -> connectors/synthetic-crm/connector.yaml',
      'triggers nightly kortix.yaml -> triggers/nightly.yaml',
      'apps board kortix.yaml -> app-configs/board.yaml',
      'environments build kortix.yaml -> environments/build.yaml',
      'tools notes kortix.yaml -> tools/notes.yaml',
      'commands review kortix.yaml -> commands/review.yaml',
      'extensions linter kortix.yaml -> extensions/linter.yaml',
    ]);
    expect(result.message).toBe('Move each agent, connector, trigger and other resource into its own file');
  });

  test('the merged manifest reads the same before and after', () => {
    expect(merged(after)).toEqual(merged({ 'kortix.yaml': ROOT }));
  });

  test('a second run over the split tree plans nothing: the re-split is idempotent', () => {
    expect(planAgentSplit({ rootPath: 'kortix.yaml', files: tree(after), prompts: new Map() }).status).toBe('unchanged');
  });
});

describe('planAgentSplit refusals for resources', () => {
  test('a YAML file the manifest does not import at a resource own file: 409 agent_split_path_taken', () => {
    const plan = planAgentSplit({
      rootPath: 'kortix.yaml',
      files: tree({ 'kortix.yaml': 'triggers:\n  - slug: nightly\n    on: { cron: "0 3 * * *" }\n    run: { prompt: Hi. }\n', 'triggers/nightly.yaml': 'notes: a stray file\n' }),
      prompts: new Map(),
    });
    expect(plan).toMatchObject({ status: 'refused', httpStatus: 409, code: 'agent_split_path_taken', detail: { paths: ['triggers/nightly.yaml'] } });
  });

  test.each([
    ['an imported trigger file', 'imports:\n  - triggers/\ntriggers:\n  - slug: nightly\n    on: { cron: "0 3 * * *" }\n    run: { prompt: Hi. }\n', 'triggers/nightly.yaml', 'triggers:\n  - slug: weekly\n    on: { cron: "0 3 * * 1" }\n    run: { prompt: Hi. }\n'],
    ['an imported connector file', 'imports:\n  - connectors/crm/connector.yaml\nconnectors:\n  - slug: crm\n    provider: mcp\n    url: http://127.0.0.1:9/crm\n', 'connectors/crm/connector.yaml', 'connectors:\n  - slug: other\n    provider: mcp\n    url: http://127.0.0.1:9/other\n'],
  ])('%s at a moved entry\'s own path holds another entry: 409 agent_split_path_taken, the file keeps its grants and its entry', (_case, root, own, held) => {
    const plan = planAgentSplit({ rootPath: 'kortix.yaml', files: tree({ 'kortix.yaml': root, [own]: held }), prompts: new Map(), held: [own] });
    expect(plan).toMatchObject({ status: 'refused', httpStatus: 409, code: 'agent_split_path_taken', detail: { paths: [own] } });
  });

  test('a config with only root keys plans nothing', () => {
    expect(planAgentSplit({ rootPath: 'kortix.yaml', files: tree({ 'kortix.yaml': 'project:\n  name: Synthetic\nskills: {}\n' }), prompts: new Map() }).status).toBe('unchanged');
  });

  test('a manifest in a folder: the files go beside it', () => {
    const result = split(planAgentSplit({ rootPath: 'config/kortix.yaml', files: tree({ 'config/kortix.yaml': 'triggers:\n  - slug: nightly\n    on: { cron: "0 3 * * *" }\n    run: { prompt: Hi. }\n' }), prompts: new Map() }));
    expect(result.files.map((f) => f.path).sort()).toEqual(['config/kortix.yaml', 'config/triggers/nightly.yaml']);
    expect(parseManifestText(result.file('config/kortix.yaml')!).imports).toEqual(['config/triggers/']);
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

const TRIGGER = { slug: 'weekly', on: { cron: '0 9 * * 1' }, run: { agent: 'alpha', prompt: 'Plan the week.' } };

describe('manifestWrites with agentFiles: a new resource gets its own file (AD91)', () => {
  const SPLIT = {
    'kortix.yaml': '# Root.\ndefault_agent: alpha\nimports:\n  - agents/\n  - triggers/\n',
    'agents/alpha.yaml': 'agents:\n  alpha:\n    prompt: You are alpha.\n',
    'triggers/nightly.yaml': 'triggers:\n  - slug: nightly\n    on: { cron: "0 3 * * *" }\n    run: { agent: alpha, prompt: Hi. }\n',
  };

  test('a new trigger goes to triggers/<slug>.yaml and the root is not written', () => {
    const manifest = editable(SPLIT);
    const writes = manifestWrites({ ...manifest, raw: { ...manifest.raw, triggers: [...(manifest.raw.triggers as unknown[]), TRIGGER] } });
    expect(writes.files.map((f) => f.path)).toEqual(['triggers/weekly.yaml']);
    expect(parseManifestText(writes.files[0]!.content)).toEqual({ triggers: [TRIGGER] });
    expect(writes.deletes).toEqual([]);
  });

  test('a first connector gets its folder and file, and the root imports that file', () => {
    const manifest = editable(SPLIT);
    const writes = manifestWrites({ ...manifest, raw: { ...manifest.raw, connectors: [{ slug: 'synthetic-crm', provider: 'mcp', url: 'https://crm.example.test/mcp' }] } });
    expect(writes.files.map((f) => f.path)).toEqual(['kortix.yaml', 'connectors/synthetic-crm/connector.yaml']);
    expect(parseManifestText(writes.files[0]!.content).imports).toEqual(['agents/', 'triggers/', 'connectors/synthetic-crm/connector.yaml']);
  });

  test('a first environment in a root with no imports: the root gets `environments/` and nothing else', () => {
    const writes = manifestWrites({ ...editable({ 'kortix.yaml': '# Root.\nskills: {}\n' }), raw: { skills: {}, environments: { build: { cpu: 2 } } } });
    expect(writes.files).toEqual([
      { path: 'kortix.yaml', content: '# Root.\nskills: {}\nimports:\n  - environments/\n' },
      { path: 'environments/build.yaml', content: 'environments:\n  build:\n    cpu: 2\n' },
    ]);
  });

  test('the last trigger removed takes its file and the `triggers/` import entry', () => {
    const manifest = editable(SPLIT);
    const writes = manifestWrites({ ...manifest, raw: { ...manifest.raw, triggers: [] } });
    expect(writes.deletes).toEqual(['triggers/nightly.yaml']);
    expect(writes.files).toEqual([{ path: 'kortix.yaml', content: '# Root.\ndefault_agent: alpha\nimports:\n  - agents/\n' }]);
  });

  test('an edit that adds and removes no entry saves as with the flag off', () => {
    const manifest = editable(SPLIT);
    const triggers = structuredClone(manifest.raw.triggers) as Array<Record<string, unknown>>;
    triggers[0]!.enabled = false;
    const on = manifestWrites({ ...manifest, raw: { ...manifest.raw, triggers } });
    const off = manifestWrites({ ...manifest, agentFiles: false, raw: { ...manifest.raw, triggers } });
    expect(on).toEqual(off);
    expect(on.files.map((f) => f.path)).toEqual(['triggers/nightly.yaml']);
  });

  test('flag off: a new trigger is written where it is today, in the root', () => {
    const manifest = { ...editable({ 'kortix.yaml': '# Root.\nskills: {}\n' }), agentFiles: false };
    const writes = manifestWrites({ ...manifest, raw: { skills: {}, triggers: [{ ...TRIGGER, run: { prompt: 'Plan the week.' } }] } });
    expect(writes.files.map((f) => f.path)).toEqual(['kortix.yaml']);
  });
});

describe('planResourceGrantCopies: nobody gains or loses a read (AD91)', () => {
  const moves = [
    { key: 'triggers' as const, id: 'nightly', from: 'kortix.yaml', to: 'triggers/nightly.yaml' },
    { key: 'connectors' as const, id: 'synthetic-crm', from: 'kortix.yaml', to: 'connectors/synthetic-crm/connector.yaml' },
  ];
  const rows = {
    grants: [
      { path: '/Config/kortix.yaml', level: 'read' as const, principalType: 'user' as const, principalId: PERSON },
      { path: '/Config', level: 'write' as const, principalType: 'group' as const, principalId: TEAM },
    ],
    general: [
      { path: '/Config/kortix.yaml', level: 'read' as const, audience: 'workspace' as const, roleId: null },
      { path: '/Config/kortix.yaml', level: 'write' as const, audience: 'role' as const, roleId: ROLE },
    ],
  };

  /** Every folder of a resource collection, as the copies name it. */
  const FOLDERS = ['/Config/app-configs', '/Config/commands', '/Config/connectors', '/Config/environments', '/Config/extensions', '/Config/tools', '/Config/triggers'];
  /** The rows on kortix.yaml that a folder with no file takes: the workspace, the role and the person; the team's row on /Config reaches it already. */
  const rootRows = (path: string): GrantCopy[] => [
    { path, principal: { type: 'project', id: PROJECT }, level: 'read' },
    { path, principal: { type: 'role', id: ROLE }, level: 'write' },
    { path, principal: { type: 'user', id: PERSON }, level: 'read' },
  ];

  test('folders that held no file: each takes the rows on kortix.yaml, with or without an entry to move; a row on /Config already reaches them', () => {
    const copies = planResourceGrantCopies({ projectId: PROJECT, root: 'kortix.yaml', moves, rows, held: moves.map((m) => m.to) });
    expect(copies).toEqual(FOLDERS.flatMap(rootRows));
  });

  test('a folder that already held files: an entry moved there takes the rows on its own file (for a connector, connector.yaml, never its folder), so the other files gain nothing', () => {
    const copies = planResourceGrantCopies({ projectId: PROJECT, root: 'kortix.yaml', moves, rows, held: ['triggers/other.yaml', 'connectors/other/connector.yaml'] });
    const fresh = FOLDERS.filter((f) => f !== '/Config/triggers' && f !== '/Config/connectors');
    expect(copies).toEqual(
      [...fresh.flatMap(rootRows), ...rootRows('/Config/triggers/nightly.yaml'), ...rootRows('/Config/connectors/synthetic-crm/connector.yaml')].sort((a, b) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : `${a.principal.type}:${a.principal.id}` < `${b.principal.type}:${b.principal.id}` ? -1 : 1,
      ),
    );
  });

  test('a "Can list" row (AD82) is copied at list, never wider; where its audience reads already, or a higher row of its own is copied, no list copy', () => {
    const listed = [{ path: '/Config/kortix.yaml', audience: 'workspace' as const, roleId: null }];
    const only = planResourceGrantCopies({ projectId: PROJECT, root: 'kortix.yaml', moves, rows: { grants: [], general: [], listed }, held: moves.map((m) => m.to) });
    expect(only).toEqual(FOLDERS.map((path) => ({ path, principal: { type: 'project', id: PROJECT }, level: 'list' })));
    // The workspace reads /Config/triggers already, and reads kortix.yaml too: read is copied, list never.
    const general = [
      { path: '/Config/triggers', level: 'read' as const, audience: 'workspace' as const, roleId: null },
      { path: '/Config/kortix.yaml', level: 'read' as const, audience: 'workspace' as const, roleId: null },
    ];
    const both = planResourceGrantCopies({ projectId: PROJECT, root: 'kortix.yaml', moves, rows: { grants: [], general, listed }, held: moves.map((m) => m.to) });
    expect(both).toEqual(FOLDERS.filter((f) => f !== '/Config/triggers').map((path) => ({ path, principal: { type: 'project', id: PROJECT }, level: 'read' })));
  });

  test('an entry moved from an imported file takes that file\'s rows on its own path, not the folder', () => {
    const team = { grants: [{ path: '/Config/team.yaml', level: 'read' as const, principalType: 'user' as const, principalId: PERSON }], general: [] };
    const copies = planResourceGrantCopies({
      projectId: PROJECT,
      root: 'kortix.yaml',
      moves: [{ key: 'triggers', id: 'weekly', from: 'team.yaml', to: 'triggers/weekly.yaml' }],
      rows: team,
      held: ['triggers/weekly.yaml'],
    });
    expect(copies).toEqual([{ path: '/Config/triggers/weekly.yaml', principal: { type: 'user', id: PERSON }, level: 'read' }]);
  });

  test('a fresh folder that also receives an entry from an imported file: each entry takes only its own file\'s rows, on its own path; the folder takes none', () => {
    const copies = planResourceGrantCopies({
      projectId: PROJECT,
      root: 'kortix.yaml',
      moves: [moves[0]!, { key: 'triggers', id: 'weekly', from: 'team.yaml', to: 'triggers/weekly.yaml' }],
      rows: { grants: [rows.grants[0]!], general: [] },
      held: ['triggers/nightly.yaml', 'triggers/weekly.yaml'],
    });
    // The person who read only kortix.yaml reads the trigger that came from it, not the one from team.yaml.
    expect(copies.filter((c) => c.path.startsWith('/Config/triggers'))).toEqual([{ path: '/Config/triggers/nightly.yaml', principal: { type: 'user', id: PERSON }, level: 'read' }]);
  });

  test('a principal that already reaches the new path at that level gets no row', () => {
    const reach = { ...rows, grants: [...rows.grants, { path: '/Config', level: 'write' as const, principalType: 'user' as const, principalId: PERSON }] };
    const copies = planResourceGrantCopies({ projectId: PROJECT, root: 'kortix.yaml', moves: [moves[0]!], rows: reach, held: [moves[0]!.to] });
    expect(copies.some((c) => c.principal.id === PERSON)).toBe(false);
  });

  test('no row on the old files, no copy', () => {
    expect(planResourceGrantCopies({ projectId: PROJECT, root: 'kortix.yaml', moves, rows: { grants: [], general: [] }, held: [] })).toEqual([]);
  });
});

describe('requiredManifestActions: a one-file import entry asks its collection (AD91)', () => {
  const own = { before: new Set<string>(), after: new Set<string>() };
  const base = 'default_agent: alpha\nimports:\n  - agents/\n';

  test('path_access on: adding `triggers/` asks trigger.create, removing it trigger.delete; a connector file asks connector.write', () => {
    expect(requiredManifestActions(base, `${base}  - triggers/\n`, 'kortix.yaml', own)).toEqual(['project.trigger.create']);
    expect(requiredManifestActions(`${base}  - triggers/\n`, base, 'kortix.yaml', own)).toEqual(['project.trigger.delete']);
    expect(requiredManifestActions(base, `${base}  - connectors/synthetic-crm/connector.yaml\n`, 'kortix.yaml', own)).toEqual(['project.connector.write']);
    expect(requiredManifestActions(base, `${base}  - environments/\n`, 'kortix.yaml', own)).toEqual(['project.sandbox.write']);
  });

  test('any other import entry, or the flag off, still asks settings.write', () => {
    expect(requiredManifestActions(base, `${base}  - team.yaml\n`, 'kortix.yaml', own)).toEqual(['project.settings.write']);
    expect(requiredManifestActions(base, `${base}  - triggers/\n  - team.yaml\n`, 'kortix.yaml', own)).toEqual(['project.settings.write']);
    expect(requiredManifestActions(base, `${base}  - triggers/\n`, 'kortix.yaml')).toEqual(['project.settings.write']);
  });

  test('an imports change that adds and removes no entry (a reorder) matches no collection: it asks settings.write', () => {
    const two = `${base}  - triggers/\n  - connectors/synthetic-crm/connector.yaml\n`;
    const swapped = `${base}  - connectors/synthetic-crm/connector.yaml\n  - triggers/\n`;
    expect(requiredManifestActions(two, swapped, 'kortix.yaml', own)).toEqual(['project.settings.write']);
  });
});
