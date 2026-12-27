/**
 * One file per agent: `agents/<name>.yaml`, imported beside the root manifest,
 * holds exactly agent `<name>` and nothing else. A warning, never an error:
 * agents in the root manifest stay valid.
 */
import { describe, expect, test } from 'bun:test';
import { type ManifestImportReader, agentFileIssues, resolveManifestImports, validateManifest } from '../index.ts';
import { parseManifestText } from '../format.ts';

/** In-memory repo: path → YAML text, as git gives it to the API. */
function repo(files: Record<string, string>): ManifestImportReader {
  return {
    async list(path) {
      const dir = path.replace(/\/+$/, '');
      return Object.keys(files)
        .filter((p) => p === dir || p.startsWith(`${dir}/`))
        .map((p) => ({ path: p }));
    },
    async read(path) {
      const text = files[path];
      if (text === undefined) throw new Error(`missing ${path}`);
      return text;
    },
  };
}

async function resolve(files: Record<string, string>, rootPath = 'kortix.yaml') {
  const text = files[rootPath]!;
  return resolveManifestImports({ path: rootPath, raw: parseManifestText(text), text }, repo(files));
}

const REVIEWER = `agents:
  reviewer:
    description: Reviews pull requests
    prompt: |
      You review pull requests.

      Comment on each problem you find.
    kortix_permissions: [workspace.gitops.read]
    tools: "*"
`;

const WRITER = `agents:
  writer:
    prompt: |-
      You write release notes.
      Keep them short.
    tools: "*"
`;

describe('agentFileIssues', () => {
  test('every agent in the root manifest: no file to check, no issue', async () => {
    const resolved = await resolve({ 'kortix.yaml': `default_agent: reviewer\n${REVIEWER}` });
    expect(resolved.files).toHaveLength(1);
    expect(agentFileIssues(resolved.files)).toEqual([]);
    expect(validateManifest(resolved.raw).issues).toEqual([]);
  });

  test('one file per agent under agents/: no issue, and the merged manifest is valid', async () => {
    const resolved = await resolve({
      'kortix.yaml': 'default_agent: reviewer\nimports:\n  - agents/\n',
      'agents/reviewer.yaml': REVIEWER,
      'agents/writer.yml': WRITER,
    });
    expect(resolved.files.map((f) => f.path)).toEqual(['kortix.yaml', 'agents/reviewer.yaml', 'agents/writer.yml']);
    expect(agentFileIssues(resolved.files)).toEqual([]);
    expect(validateManifest(resolved.raw).issues).toEqual([]);
    expect(resolved.raw.agents).toEqual({
      reviewer: { description: 'Reviews pull requests', prompt: 'You review pull requests.\n\nComment on each problem you find.\n', kortix_permissions: ['workspace.gitops.read'], tools: '*' },
      writer: { prompt: 'You write release notes.\nKeep them short.', tools: '*' },
    });
  });

  test('an agent keyed differently from its file: one warning, at its line, naming the file and both fixes', async () => {
    const resolved = await resolve({
      'kortix.yaml': 'imports:\n  - agents/\n',
      'agents/reviewer.yaml': REVIEWER.replace('  reviewer:', '  critic:'),
    });
    expect(agentFileIssues(resolved.files)).toEqual([
      {
        file: 'agents/reviewer.yaml',
        path: 'agents.critic',
        severity: 'warning',
        message: 'agents/reviewer.yaml is an agent file: it holds one agent, keyed "reviewer". Rename agent "critic" to "reviewer", or rename the file to agents/critic.yaml.',
        line: 2,
        column: 3,
      },
    ]);
  });

  test('a second agent and another collection in an agent file: one warning each', async () => {
    const resolved = await resolve({
      'kortix.yaml': 'imports:\n  - agents/\n',
      'agents/reviewer.yaml': `${REVIEWER}  helper:\n    prompt: Help.\ntriggers:\n  - slug: nightly\n    type: cron\n    cron: "0 2 * * *"\n    prompt: Review.\n`,
    });
    const issues = agentFileIssues(resolved.files);
    expect(issues.map(({ path, line, severity }) => ({ path, line, severity }))).toEqual([
      { path: 'triggers', line: 12, severity: 'warning' },
      { path: 'agents.helper', line: 10, severity: 'warning' },
    ]);
    expect(issues[0]!.message).toBe('agents/reviewer.yaml is an agent file: it holds one agent, keyed "reviewer". Move `triggers` to kortix.yaml.');
    expect(issues[1]!.message).toBe('agents/reviewer.yaml is an agent file: it holds one agent, keyed "reviewer". Move agent "helper" to its own file, agents/helper.yaml.');
    // A warning only: the merged manifest has no error from the layout.
    expect(validateManifest(resolved.raw).issues.filter((issue) => issue.severity === 'error')).toEqual([]);
  });

  test('an agent file that declares no agent', async () => {
    const resolved = await resolve({ 'kortix.yaml': 'imports:\n  - agents/empty.yml\n', 'agents/empty.yml': '# nothing yet\n' });
    expect(agentFileIssues(resolved.files)).toEqual([
      {
        file: 'agents/empty.yml',
        path: 'agents',
        severity: 'warning',
        message: 'agents/empty.yml is an agent file: it holds one agent, keyed "empty". Declare `agents: { empty: … }` in it, or move the file out of agents/.',
      },
    ]);
  });

  test('an imported file outside agents/, or nested below it, may hold several agents', async () => {
    const both = `${REVIEWER}${WRITER.replace('agents:\n', '')}`;
    const resolved = await resolve({
      'kortix.yaml': 'imports:\n  - team/agents.yaml\n  - agents/\n',
      'team/agents.yaml': both,
      'agents/team/pair.yaml': both.replace('  reviewer:', '  reviewer2:').replace('  writer:', '  writer2:'),
    });
    expect(resolved.files).toHaveLength(3);
    expect(agentFileIssues(resolved.files)).toEqual([]);
  });

  test('a root manifest in a directory: its agents/ is beside it', async () => {
    const resolved = await resolve(
      { 'config/kortix.yaml': 'imports:\n  - config/agents/\n', 'config/agents/reviewer.yaml': REVIEWER.replace('  reviewer:', '  critic:') },
      'config/kortix.yaml',
    );
    expect(agentFileIssues(resolved.files).map((issue) => [issue.file, issue.path])).toEqual([['config/agents/reviewer.yaml', 'agents.critic']]);
  });
});
