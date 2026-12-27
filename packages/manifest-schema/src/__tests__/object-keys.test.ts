/**
 * Names that are JavaScript object keys (Drive-style Access Plan A7.8).
 *
 * The import merge indexes entries by name. A plain object answers
 * `constructor`, `toString` and every other `Object.prototype` key with an
 * inherited value, and an assignment to `__proto__` replaces its prototype.
 * Before this fix a manifest with `imports:` and an agent named
 * `constructor` did not load ("declared in both function Object() … and
 * agents/constructor.yaml"), and an entry named `__proto__` vanished from
 * the merged document. The validator refuses such an agent name; a project
 * that already runs one keeps it running (`newOnly`).
 */
import { describe, expect, test } from 'bun:test';
import {
  isReservedAgentName,
  type ManifestImportReader,
  newManifestErrors,
  resolveManifestImports,
  splitManifestByOrigin,
  usableManifest,
  validateManifest,
} from '../index.ts';
import { parseManifestText } from '../format.ts';

function repo(files: Record<string, string>): ManifestImportReader {
  return {
    async list(path) {
      const dir = path.replace(/\/+$/, '');
      return Object.keys(files)
        .filter((p) => p === dir || p.startsWith(`${dir}/`))
        .map((p) => ({ path: p, revision: `sha-${p}` }));
    },
    async read(path) {
      const text = files[path];
      if (text === undefined) throw new Error(`missing ${path}`);
      return text;
    },
  };
}

const ROOT = 'default_agent: worker\nimports:\n  - agents/\nagents:\n  worker:\n    prompt: You are worker.\n    tools: "*"\n';
const agentFile = (name: string) => `agents:\n  ${name}:\n    prompt: You are ${name}.\n    tools: "*"\n`;

async function resolve(files: Record<string, string>) {
  const text = files['kortix.yaml']!;
  return resolveManifestImports({ path: 'kortix.yaml', raw: parseManifestText(text), text }, repo({ ...files }));
}

/** Every `Object.prototype` key, and the two names the brief adds. */
const OBJECT_KEYS = [...new Set([...Object.getOwnPropertyNames(Object.prototype), 'prototype', '__proto__'])];

describe('the import merge never reads an inherited key', () => {
  test('an agent named constructor in its own file merges, and its origin is that file (dev: "declared in both function Object() …")', async () => {
    const resolved = await resolve({ 'kortix.yaml': ROOT, 'agents/constructor.yaml': agentFile('constructor') });
    expect(Object.keys(resolved.raw.agents as object).sort()).toEqual(['constructor', 'worker']);
    const origins: Record<string, string> = resolved.origins.agents;
    expect([origins['constructor'], origins['worker']]).toEqual(['agents/constructor.yaml', 'kortix.yaml']);
  });

  test.each(OBJECT_KEYS)('%s as an agent, an app, a skill and a trigger slug in an imported file: each merges once, origin its file', async (name) => {
    const quoted = JSON.stringify(name);
    const imported = `agents:\n  ${quoted}:\n    prompt: p\napps:\n  ${quoted}:\n    path: apps/x\nskills:\n  ${quoted}: skills/x\ntriggers:\n  - slug: ${quoted}\n    type: cron\n    cron: "0 9 * * *"\n    prompt: p\n`;
    const resolved = await resolve({ 'kortix.yaml': ROOT, 'agents/extra.yaml': imported });
    for (const key of ['agents', 'apps', 'skills'] as const) {
      const map = resolved.raw[key] as Record<string, unknown>;
      expect([key, Object.hasOwn(map, name)]).toEqual([key, true]);
      expect([key, Object.getPrototypeOf(map)]).toEqual([key, Object.prototype]);
      expect([key, Object.hasOwn(resolved.origins[key], name), resolved.origins[key][name]]).toEqual([key, true, 'agents/extra.yaml']);
    }
    expect((resolved.raw.triggers as Array<{ slug: string }>).map((t) => t.slug)).toEqual([name]);
    expect(resolved.origins.triggers[name]).toBe('agents/extra.yaml');
  });

  test('a name an inherited key answers is not "declared twice": only a name two files declare is', async () => {
    await expect(resolve({ 'kortix.yaml': ROOT, 'agents/a.yaml': agentFile('constructor'), 'agents/b.yaml': agentFile('constructor') })).rejects.toThrow(
      'agents "constructor" is declared in both agents/a.yaml and agents/b.yaml',
    );
  });

  test('an entry no file declares reads no inherited origin: the split writes it to the root', async () => {
    const resolved = await resolve({ 'kortix.yaml': ROOT, 'agents/a.yaml': agentFile('a') });
    expect(resolved.origins.agents.toString).toBeUndefined();
    const next = { ...resolved.raw, agents: { ...(resolved.raw.agents as object), toString: { prompt: 'p', tools: '*' } } };
    const [root, imported] = splitManifestByOrigin(resolved, next);
    expect(Object.keys(root!.raw.agents as object).sort()).toEqual(['toString', 'worker']);
    expect(imported!.changed).toBe(false);
  });

  test('the split keeps an entry named __proto__ in the file that declares it', async () => {
    const resolved = await resolve({ 'kortix.yaml': ROOT, 'agents/p.yaml': agentFile('__proto__') });
    const [root, imported] = splitManifestByOrigin(resolved, structuredClone(resolved.raw));
    expect(Object.keys(root!.raw.agents as object)).toEqual(['worker']);
    expect(Object.hasOwn(imported!.raw.agents as object, '__proto__')).toBe(true);
    expect(imported!.changed).toBe(false);
  });
});

describe('a reserved agent name', () => {
  test('is constructor, prototype, __proto__ and every Object.prototype key; any other name is not', () => {
    for (const name of OBJECT_KEYS) expect([name, isReservedAgentName(name)]).toEqual([name, true]);
    for (const name of ['worker', 'proto', 'constructors', 'my-prototype', 'kortix']) expect([name, isReservedAgentName(name)]).toEqual([name, false]);
  });

  test.each(['constructor', 'prototype'])('%s: one clear error at agents.%s, marked newOnly; the rest of the block is still checked', (name) => {
    const { valid, issues } = validateManifest(`default_agent: worker\nagents:\n  worker:\n    prompt: p\n    tools: "*"\n  ${name}:\n    prompt: p\n    tools: "*"\n    colour: red\n`);
    expect(valid).toBe(false);
    const errors = issues.filter((i) => i.severity === 'error');
    expect(errors.map((i) => [i.path, i.newOnly ?? false])).toEqual([
      [`agents.${name}`, true],
      [`agents.${name}.colour`, false],
    ]);
    expect(errors[0]!.message).toBe(`"${name}" is reserved: it is a built-in JavaScript object key, which Kortix cannot use as an agent name. Rename the agent.`);
  });

  test('a trigger and default_agent may still name it: no second error', () => {
    const { issues } = validateManifest(
      'default_agent: prototype\nagents:\n  prototype:\n    prompt: p\n    tools: "*"\ntriggers:\n  - slug: daily\n    type: cron\n    cron: "0 9 * * *"\n    agent: prototype\n    prompt: p\n',
    );
    expect(issues.filter((i) => i.severity === 'error').map((i) => i.path)).toEqual(['agents.prototype']);
  });

  test('a running project keeps such an agent on: usableManifest skips a newOnly error', () => {
    const { parsed, issues } = validateManifest('agents:\n  prototype:\n    prompt: p\n    tools: "*"\n');
    const usable = usableManifest(parsed, issues) as { agents: Record<string, unknown> };
    expect(usable.agents.prototype).toEqual({ prompt: 'p', tools: '*' });
  });

  test('__proto__ and toString stay refused by the name pattern, not marked newOnly', () => {
    const { issues } = validateManifest('agents:\n  toString:\n    prompt: p\n    tools: "*"\n');
    expect(issues.filter((i) => i.severity === 'error').map((i) => [i.path, i.newOnly ?? false])).toEqual([['agents.toString', false]]);
  });
});

describe('newManifestErrors: the errors that refuse a save', () => {
  const errors = (yaml: string) => validateManifest(yaml).issues;
  const BASE = 'agents:\n  prototype:\n    prompt: p\n    tools: "*"\n';

  test('a newOnly error the base has does not refuse; one it lacks does; every other error does', () => {
    const head = `${BASE}  constructor:\n    prompt: p\n    tools: "*"\n    colour: red\n`;
    expect(newManifestErrors(errors(head), errors(BASE)).map((i) => i.path)).toEqual(['agents.constructor', 'agents.constructor.colour']);
    expect(newManifestErrors(errors(BASE), errors(BASE))).toEqual([]);
  });

  test('without a base, every error refuses', () => {
    expect(newManifestErrors(errors(BASE), null).map((i) => i.path)).toEqual(['agents.prototype']);
  });

  test('warnings never refuse', () => {
    expect(newManifestErrors(errors('agents:\n  worker:\n    prompt: p\n'), null)).toEqual([]);
  });
});
