/**
 * Synthetic workspaces in the two old config formats (`kortix.toml`, and
 * `kortix_version: 2`), and what a session of a workspace gets from its
 * config, read by the readers a session has, from whichever store serves.
 */
import { agentBlockKortixPermissions, expandKortixPermissionGroup, isKortixPermissionGroup, isTable } from '@kortix/manifest-schema';
import { configSourceFor } from '../../projects/config-source';
import { extractConnectors } from '../../projects/connectors';
import { readManifestEvals } from '../../projects/evals/config';
import { resolveCompiledAgentConfigForSession } from '../../projects/lib/compile-agent-config';
import { refreshMirror } from '../../projects/git/mirror';
import { withProjectGitAuth } from '../../projects/lib/git';
import { loadProjectRow } from '../../projects/lib/project-access';
import { extractTriggers } from '../../projects/trigger-entry';

const skill = (name: string) => `---\nname: ${name}\ndescription: Synthetic.\n---\nDo ${name}.\n`;

/** Prompts beside the manifest and in `harnesses/opencode`, a command, a template, a connector, a trigger, an App. */
export const V2: Record<string, string> = {
  'kortix.yaml': `# A synthetic v2 workspace.
kortix_version: 2
default_agent: lead
project:
  name: Synthetic
env:
  optional: [HELPDESK_TOKEN]
sandbox:
  default: big
  templates:
    - slug: big
      name: Big
      dockerfile: .kortix/Dockerfile
      cpu: 2
      memory: 4
      disk: 20
tools:
  web_search: kortix:web_search
  lookup_order: tools/lookup_order.ts
agents:
  lead:
    file: agents/lead.md
    connectors: all
    secrets: [HELPDESK_TOKEN]
    kortix_cli: all
    skills: all
  reviewer:
    skills: [triage]
    connectors: []
    secrets: []
    repository_access: false
  retired:
    disable: true
connectors:
  - slug: helpdesk
    provider: http
    base_url: https://helpdesk.example.invalid
    auth: { type: bearer, secret: HELPDESK_TOKEN }
apps:
  site: { path: apps/site }
triggers:
  - { slug: nightly, type: cron, agent: reviewer, cron: "0 0 3 * * *", prompt: Review. }
`,
  '.kortix/Dockerfile': 'FROM scratch\n',
  'agents/lead.md': '---\ndescription: Leads the work.\nmode: primary\nmodel: kortix/glm-5.3-flash\ntemperature: 0.2\n---\n\nYou lead.\n',
  'agents/reviewer.md': '---\ndescription: Reviews.\nmode: subagent\npermission:\n  edit: deny\n  bash: ask\n---\nYou review.\n',
  'harnesses/opencode/agents/scout.md': '---\ndescription: Only the folder declares it.\npermission:\n  webfetch: deny\n---\nYou scout.\n',
  'harnesses/opencode/opencode.jsonc': '{\n  // the project default\n  "permission": { "bash": "ask" },\n  "share": "manual"\n}\n',
  'harnesses/opencode/commands/weekly.md': '---\ndescription: The weekly report.\nagent: reviewer\n---\nReport on $ARGUMENTS.\n',
  'skills/triage/SKILL.md': skill('triage'),
  'tools/lookup_order.ts': 'export default {}\n',
};

/** v1: every agent in `.kortix/opencode`, grants left out (every name), skills there too. */
export const V1: Record<string, string> = {
  'kortix.toml': `kortix_version = 1
default_agent = "keeper"

[project]
name = "Synthetic"

[env]
required = ["HELPDESK_TOKEN"]

[[agents]]
name = "keeper"
env = ["HELPDESK_TOKEN"]
connectors = ["helpdesk"]
kortix_cli = ["project.read"]

[[connectors]]
slug = "helpdesk"
provider = "http"
base_url = "https://helpdesk.example.invalid"

[connectors.auth]
type = "bearer"
secret = "HELPDESK_TOKEN"

[[triggers]]
slug = "nightly"
type = "cron"
cron = "0 0 3 * * *"
prompt = "Review."
agent = "keeper"
`,
  '.kortix/opencode/agents/keeper.md': '---\ndescription: Keeps.\nmode: primary\npermission:\n  edit: deny\n---\nYou keep.\n',
  '.kortix/opencode/agents/helper.md': '---\ndescription: Helps.\n---\nYou help.\n',
  '.kortix/opencode/skills/filing/SKILL.md': skill('filing'),
  '.kortix/opencode/opencode.json': '{ "permission": { "bash": "ask" }, "default_agent": "keeper" }\n',
};

/** v2 with everything in an OpenCode folder of its own name, and a copy of a prompt nothing reads there. */
export const V2_NAMED_FOLDER: Record<string, string> = {
  'kortix.yaml': 'kortix_version: 2\ndefault_agent: lead\nopencode:\n  config_dir: assistant/config\nagents:\n  lead: { skills: all, connectors: none, secrets: none }\n  closed: { skills: [], connectors: none, secrets: none, file: agents/closed.md }\n',
  'assistant/config/agents/lead.md': '---\ndescription: Leads.\n---\nYou lead from the folder.\n',
  'assistant/config/agent/solo.md': '---\ndescription: Alone.\npermission: deny\n---\nYou work alone.\n',
  'assistant/config/agents/closed.md': 'An older copy that nothing reads.\n',
  'assistant/config/skills/notes/SKILL.md': skill('notes'),
  'agents/closed.md': 'You are closed.\n',
};

/** v2 whose agents are in imported files. */
export const V2_IMPORTS: Record<string, string> = {
  'kortix.yaml': 'kortix_version: 2\ndefault_agent: lead\nimports:\n  - team/\nagents:\n  lead: { file: agents/lead.md, connectors: all, secrets: none, skills: all }\n',
  'team/more.yaml': 'agents:\n  helper: { file: agents/helper.md, connectors: none, secrets: none, skills: [], kortix_cli: [project.read] }\n',
  'agents/lead.md': '---\ndescription: Leads.\nmode: primary\n---\nYou lead.\n',
  'agents/helper.md': '---\ndescription: Helps.\npermission: { bash: deny }\n---\nYou help.\n',
};

export const LEGACY_WORKSPACES: Array<[string, Record<string, string>, 1 | 2]> = [
  ['kortix_version 2', V2, 2],
  ['kortix_version 2 with a named OpenCode folder', V2_NAMED_FOLDER, 2],
  ['kortix_version 2 with imports', V2_IMPORTS, 2],
  ['kortix.toml', V1, 1],
];

type Table = Record<string, any>;
const table = (value: unknown): Table => (isTable(value) ? (value as Table) : {});
/** Maps and lists of named entries say the same in any order. */
const sorted = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sorted).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1))
    : isTable(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, each]) => [key, sorted(each)]))
      : value;

/** Agents, prompts, models, tools, skills, commands, connectors, triggers, permissions, secrets, machines, Apps and evals. */
export async function whatSessionsGet(projectId: string): Promise<Table> {
  const row = (await loadProjectRow(projectId))!;
  const source = configSourceFor(row);
  const project = await withProjectGitAuth(row);
  // What a test pushed a moment ago, too.
  await refreshMirror(project, true);
  const head = await source.head();
  const compiled = JSON.parse((await resolveCompiledAgentConfigForSession(project, head))!) as Table;
  // The issues name lines, which a rewritten file has elsewhere.
  delete compiled.manifest_issues;
  const manifest = (await source.readManifest())!;
  const { raw } = manifest;
  const permissions = (block: unknown) => {
    const list = agentBlockKortixPermissions(table(block));
    return Array.isArray(list) ? list.flatMap((p) => (typeof p === 'string' && isKortixPermissionGroup(p) ? expandKortixPermissionGroup(p) : [p])) : list;
  };
  const read = {
    compiled,
    // `path` names the file, which is another one after the split.
    connectors: extractConnectors(manifest).specs.map(({ path: _path, ...spec }) => spec),
    triggers: extractTriggers(manifest).specs.map(({ slug, agent, type, prompt, ...rest }: Table) => ({ slug, agent, type, prompt, cron: rest.cron })),
    grants: Object.fromEntries(Object.entries(table(raw.agents)).map(([name, block]) => [name, { connectors: table(block).connectors, secrets: table(block).secrets, apps: table(block).apps, environment: table(block).environment, permissions: permissions(block) }])),
    ...Object.fromEntries(['project', 'default_agent', 'env', 'environments', 'default_environment', 'apps', 'approvals', 'policy', 'policies'].map((key) => [key, raw[key] ?? null])),
    evals: (await readManifestEvals(project, head)).suites,
  };
  return sorted(JSON.parse(JSON.stringify(read))) as Table;
}
