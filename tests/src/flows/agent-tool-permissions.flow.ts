/**
 * Agent tool permissions (AD93): `agents.<name>.permission` is now
 * `agents.<name>.tool_permissions`, with the same value. Spec:
 * `tests/spec/end-to-end.md` CFG-40..CFG-42.
 *
 * Every flow writes `kortix.yaml` through `PUT /files/content`, reads it back
 * through `GET /files/content`, and reads the compiled config the box
 * receives from the session's config release descriptor, as the owner.
 * Synthetic values only.
 */
import { flow } from '../core/flow';
import type { FlowContext } from '../core/types';
import { createDatabaseSession } from '../fixtures/database-project';

const CONTENT = '/v1/workspaces/:projectId/files/content';
const VALIDATE = '/v1/workspaces/:projectId/manifest/validate';
const AGENT_CONFIG = '/v1/workspaces/:projectId/agents/:agentName/config';
const DESCRIPTOR = '/v1/workspaces/:projectId/sessions/:sessionId/config-release';

/** The rules every flow writes, in JSON form (the compiled and the API form). */
const RULES = { bash: { '*': 'allow', 'git push *': 'ask' }, edit: 'deny' };

/** A kortix.yaml whose `writer` agent holds RULES under `key`. */
function manifest(key: 'permission' | 'tool_permissions', extra = ''): string {
  return [
    'default_agent: writer',
    'agents:',
    '  writer:',
    '    prompt: You write release notes.',
    '    tools: "*"',
    `    ${key}:`,
    '      bash:',
    '        "*": allow',
    '        "git push *": ask',
    '      edit: deny',
    extra,
    '  reader:',
    '    prompt: You read.',
    '    tools: "*"',
    '',
  ]
    .filter((line, i, all) => line !== '' || i === all.length - 1)
    .join('\n');
}

type Issue = { path: string; message: string; severity: 'error' | 'warning'; fix?: string; line?: number };
type AgentConfig = { block: Record<string, unknown> & { behavior: Record<string, unknown> } };

async function world(ctx: FlowContext) {
  const project = await ctx.fixtures.project({ managedGit: true });
  const params = { projectId: project.id };
  const owner = ctx.client.as(ctx.P.OWNER);
  const write = async (content: string) => {
    const current = (await owner.get(CONTENT, { params, query: { path: 'kortix.yaml' } }))
      .status(200)
      .json<{ ref: string; revision: string }>();
    (await owner.put(CONTENT, { path: 'kortix.yaml', ref: current.ref, content, expected_revision: current.revision }, { params })).status(200);
  };
  const read = async () =>
    (await owner.get(CONTENT, { params, query: { path: 'kortix.yaml' } })).status(200).json<{ content: string }>().content;
  const validate = async (raw: string) => {
    const r = await owner.post(VALIDATE, { raw }, { params });
    r.status(200);
    return r.json<{ valid: boolean; issues: Issue[] }>();
  };
  const agentConfig = async (agentName = 'writer') =>
    (await owner.get(AGENT_CONFIG, { params: { ...params, agentName }, timeoutMs: 60_000 })).status(200).json<AgentConfig>();
  /** The compiled agents of the release a new session of this project receives. */
  const compiled = async (): Promise<Record<string, Record<string, unknown>>> => {
    const sessionId = await createDatabaseSession(ctx.env, { projectId: project.id, accountId: project.accountId!, userId: ctx.P.OWNER.userId! });
    ctx.track('session', sessionId, { projectId: project.id });
    const r = await owner.post(DESCRIPTOR, {}, { params: { ...params, sessionId }, timeoutMs: 60_000 });
    r.status(200);
    const governance = r.json<{ compiled_governance: string | null }>().compiled_governance;
    if (!governance) throw new Error(`the descriptor carries no compiled governance: ${r.text().slice(0, 300)}`);
    return (JSON.parse(governance) as { agent?: Record<string, Record<string, unknown>> }).agent ?? {};
  };
  return { project, params, owner, write, read, validate, agentConfig, compiled };
}

function sameJson(actual: unknown, expected: unknown, what: string): void {
  const sorted = (v: unknown): unknown =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sorted(x)]))
      : v;
  if (JSON.stringify(sorted(actual)) !== JSON.stringify(sorted(expected))) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

/**
 * The compiled rules hold every rule of the file. The compiler adds its own
 * keys beside them (`skill: deny` for an agent with no skills, `memory`).
 */
function holdsRules(compiled: unknown, what: string): void {
  const rules = (compiled ?? {}) as Record<string, unknown>;
  for (const [key, value] of Object.entries(RULES)) sameJson(rules[key], value, `${what}.${key}`);
}

/** The lines of `agentName`'s block in a kortix.yaml text. */
function agentLines(text: string, agentName: string): string[] {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l === `  ${agentName}:`);
  if (start < 0) throw new Error(`no agent ${agentName} in:\n${text}`);
  const end = lines.findIndex((l, i) => i > start && /^ {0,2}\S/.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

flow(
  'CFG-40',
  {
    domain: 'config-releases',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [`GET ${CONTENT}`, `PUT ${CONTENT}`, `POST ${VALIDATE}`, `GET ${AGENT_CONFIG}`, `POST ${DESCRIPTOR}`],
  },
  async (ctx) => {
    const w = await world(ctx);
    let oldCompiled: Record<string, unknown> | undefined;

    await ctx.step('validate: an agent with `permission` → 200 valid:true, one warning at agents.writer.permission, fix agent-tool-permissions', async () => {
      const verdict = await w.validate(manifest('permission'));
      if (!verdict.valid) throw new Error(`valid:false: ${JSON.stringify(verdict.issues)}`);
      if (verdict.issues.length !== 1) throw new Error(`expected one issue: ${JSON.stringify(verdict.issues)}`);
      const [issue] = verdict.issues;
      if (issue!.path !== 'agents.writer.permission' || issue!.severity !== 'warning' || issue!.fix !== 'agent-tool-permissions' || issue!.line !== 6) {
        throw new Error(`unexpected issue: ${JSON.stringify(issue)}`);
      }
      if (!issue!.message.includes('tool_permissions')) throw new Error(`the warning does not name the new key: ${issue!.message}`);
    });

    await ctx.step('validate: the same file with `tool_permissions` → 200 valid:true, no issues', async () => {
      const verdict = await w.validate(manifest('tool_permissions'));
      if (!verdict.valid || verdict.issues.length) throw new Error(`issues on the new key: ${JSON.stringify(verdict.issues)}`);
    });

    await ctx.step('validate: both keys with different rules → 200 valid:false, an error at agents.writer.permission', async () => {
      const verdict = await w.validate(manifest('tool_permissions', '    permission: { bash: deny }'));
      if (verdict.valid) throw new Error('a conflict validated');
      const issue = verdict.issues.find((i) => i.path === 'agents.writer.permission');
      if (issue?.severity !== 'error') throw new Error(`no error at agents.writer.permission: ${JSON.stringify(verdict.issues)}`);
    });

    await ctx.step('OWNER commits the old spelling → the agent config reads the rules as `tool_permissions` and as `permission`', async () => {
      await w.write(manifest('permission'));
      const { block } = await w.agentConfig();
      sameJson(block.behavior.tool_permissions, RULES, 'behavior.tool_permissions');
      sameJson(block.behavior.permission, RULES, 'behavior.permission (the old name, for a client built before the rename)');
    });

    await ctx.step('the compiled config of the old spelling carries the rules under `permission`', async () => {
      const agents = await w.compiled();
      holdsRules(agents.writer?.permission, 'compiled writer.permission');
      oldCompiled = agents.writer;
    });

    await ctx.step('OWNER commits the new spelling → the compiled `writer` agent is identical to the old spelling', async () => {
      await w.write(manifest('tool_permissions'));
      const agents = await w.compiled();
      sameJson(agents.writer, oldCompiled, 'compiled writer (new spelling vs old spelling)');
    });

    await ctx.step('NONMEMBER → 403/404 on validate; ANON → 401', async () => {
      (await ctx.client.as(ctx.P.NONMEMBER).post(VALIDATE, { raw: manifest('permission') }, { params: w.params })).status([403, 404]);
      (await ctx.client.as(ctx.P.ANON).post(VALIDATE, { raw: manifest('permission') }, { params: w.params })).status(401);
    });
  },
);

flow(
  'CFG-41',
  {
    domain: 'config-releases',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [`GET ${CONTENT}`, `PUT ${CONTENT}`, `POST ${VALIDATE}`, `GET ${AGENT_CONFIG}`, `PUT ${AGENT_CONFIG}`],
  },
  async (ctx) => {
    const w = await world(ctx);
    const agentParams = { ...w.params, agentName: 'writer' };
    const changed = { ...RULES, webfetch: 'ask' };
    const put = (block: Record<string, unknown>, as = ctx.P.OWNER) => ctx.client.as(as).put(AGENT_CONFIG, block, { params: agentParams, timeoutMs: 60_000 });

    await ctx.step('OWNER commits the old spelling → kortix.yaml holds `permission:` under writer', async () => {
      await w.write(manifest('permission'));
      if (!agentLines(await w.read(), 'writer').includes('    permission:')) throw new Error('the old key was not committed');
    });

    await ctx.step('a save with changed rules as `tool_permissions` → 200; the file holds `tool_permissions:`, no `permission:`, and validates with no issue', async () => {
      const { block } = await w.agentConfig();
      const { permission: _old, ...behavior } = block.behavior;
      const r = await put({ ...block, behavior: { ...behavior, tool_permissions: changed } });
      r.status(200);
      const text = await w.read();
      const lines = agentLines(text, 'writer');
      if (!lines.includes('    tool_permissions:')) throw new Error(`no tool_permissions in:\n${lines.join('\n')}`);
      if (lines.some((l) => /^ {4}permission:/.test(l))) throw new Error(`the old key is still written:\n${lines.join('\n')}`);
      const verdict = await w.validate(text);
      if (!verdict.valid || verdict.issues.length) throw new Error(`the saved file has issues: ${JSON.stringify(verdict.issues)}`);
      sameJson((await w.agentConfig()).block.behavior.tool_permissions, changed, 'read back tool_permissions');
    });

    await ctx.step('a client built before the rename sends only `permission` → 200; the file holds `tool_permissions:` with those rules', async () => {
      await w.write(manifest('permission'));
      const { block } = await w.agentConfig();
      const { tool_permissions: _new, ...behavior } = block.behavior;
      (await put({ ...block, behavior: { ...behavior, permission: changed } })).status(200);
      const lines = agentLines(await w.read(), 'writer');
      if (!lines.includes('    tool_permissions:') || lines.some((l) => /^ {4}permission:/.test(l))) {
        throw new Error(`the old name was written:\n${lines.join('\n')}`);
      }
      sameJson((await w.agentConfig()).block.behavior.tool_permissions, changed, 'read back tool_permissions');
    });

    await ctx.step('both names changed to different rules → 400 invalid_config naming `tool_permissions`; the file is unchanged', async () => {
      const before = await w.read();
      const { block } = await w.agentConfig();
      const r = await put({ ...block, behavior: { ...block.behavior, tool_permissions: { bash: 'deny' }, permission: { edit: 'ask' } } });
      r.status(400).body().has('$.code', 'invalid_config');
      if (!r.text().includes('tool_permissions')) throw new Error(`the error does not name the key: ${r.text()}`);
      if ((await w.read()) !== before) throw new Error('a refused save changed kortix.yaml');
    });

    await ctx.step('NONMEMBER PUT → 403/404; ANON → 401', async () => {
      const { block } = await w.agentConfig();
      (await put(block, ctx.P.NONMEMBER)).status([403, 404]);
      (await put(block, ctx.P.ANON)).status(401);
    });
  },
);

flow(
  'CFG-42',
  {
    domain: 'config-releases',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [`GET ${CONTENT}`, `PUT ${CONTENT}`, `POST ${DESCRIPTOR}`],
  },
  async (ctx) => {
    const w = await world(ctx);

    await ctx.step('OWNER commits `tool_permissions` → the compiled writer agent carries the rules under the wire key `permission`, never `tool_permissions`', async () => {
      await w.write(manifest('tool_permissions'));
      const agents = await w.compiled();
      holdsRules(agents.writer?.permission, 'compiled writer.permission');
      if (agents.writer && 'tool_permissions' in agents.writer) throw new Error('the compiled agent carries `tool_permissions`');
    });

    await ctx.step('an agent with no rules compiles `allow` for bash and edit: its calls run', async () => {
      const agents = await w.compiled();
      if (!agents.reader || agents.reader.disable === true) throw new Error(`reader is not compiled: ${JSON.stringify(agents.reader)}`);
      // No rule means allow: the compiler writes `allow` (or nothing) for every tool.
      const rules = (agents.reader.permission ?? {}) as Record<string, unknown>;
      for (const key of ['bash', 'edit']) {
        if (rules[key] !== undefined && rules[key] !== 'allow') throw new Error(`reader.${key} is not allow: ${JSON.stringify(rules)}`);
      }
    });

    await ctx.step('both names with different rules → the writer agent compiles off; reader still compiles', async () => {
      await w.write(manifest('tool_permissions', '    permission: { bash: deny }'));
      const agents = await w.compiled();
      sameJson(agents.writer, { disable: true }, 'compiled writer');
      if (!agents.reader || agents.reader.disable === true) throw new Error(`reader is not compiled: ${JSON.stringify(agents.reader)}`);
    });

    await ctx.step('a non-member asking for the descriptor → 403/404', async () => {
      const sessionId = await createDatabaseSession(ctx.env, { projectId: w.project.id, accountId: w.project.accountId!, userId: ctx.P.OWNER.userId! });
      ctx.track('session', sessionId, { projectId: w.project.id });
      (await ctx.client.as(ctx.P.NONMEMBER).post(DESCRIPTOR, {}, { params: { ...w.params, sessionId } })).status([403, 404]);
    });
  },
);
