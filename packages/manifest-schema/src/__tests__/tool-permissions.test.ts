/**
 * AD93: an agent's tool rules are `tool_permissions`. The old key
 * `permission` still reads, with the `agent-tool-permissions` warning; a
 * block that holds both keys with different rules is an error, as every
 * renamed agent key is (`renameAgentKey`).
 */
import { describe, expect, test } from 'bun:test';
import { AGENT_BLOCK_KEYS_V3, fixManifestText, parseManifestText, validateManifest } from '../index.ts';

const agent = (lines: string) => `agents:\n  a:\n    prompt: x\n    tools: all\n${lines}`;
const errors = (text: string) => validateManifest(text).issues.filter((i) => i.severity === 'error');

describe('tool_permissions', () => {
  test('is the agent key; `permission` is not', () => {
    expect(AGENT_BLOCK_KEYS_V3).toContain('tool_permissions');
    expect(AGENT_BLOCK_KEYS_V3 as readonly string[]).not.toContain('permission');
  });

  test('validates with no issue', () => {
    expect(validateManifest(agent('    tool_permissions: { bash: ask, webfetch: deny }\n')).issues).toEqual([]);
    expect(validateManifest(agent('    tool_permissions: ask\n')).issues).toEqual([]);
  });

  test('its rules are checked at its own path', () => {
    expect(errors(agent('    tool_permissions: { bash: maybe }\n')).map((i) => i.path)).toEqual(['agents.a.tool_permissions.bash']);
    expect(errors(agent('    tool_permissions: { skill: allow }\n')).map((i) => i.path)).toEqual(['agents.a.tool_permissions.skill']);
    expect(errors(agent('    tool_permissions: { task: deny }\n')).map((i) => i.path)).toEqual(['agents.a.tool_permissions.task']);
  });

  test('both keys with the same rules: one warning, one key', () => {
    const text = agent('    permission: { bash: ask }\n    tool_permissions: { bash: ask }\n');
    const result = validateManifest(text);
    expect(result.issues.map((i) => [i.path, i.severity, i.fix])).toEqual([['agents.a.permission', 'warning', 'agent-tool-permissions']]);
    expect(parseManifestText(text)).toEqual({ agents: { a: { prompt: 'x', tools: 'all', tool_permissions: { bash: 'ask' } } } });
  });

  test('both keys with different rules: an error that names the new key, and no rewrite', () => {
    const text = agent('    permission: { bash: deny }\n    tool_permissions: { bash: ask }\n');
    const issues = errors(text);
    expect(issues.map((i) => i.path)).toEqual(['agents.a.permission']);
    expect(issues[0]!.message).toContain('use `tool_permissions`');
    expect(fixManifestText(text).text).toBe(text);
  });

  test('an agent file (`agents/<name>.yaml`) reads the old key the same way', () => {
    const text = 'agents:\n  scout:\n    prompt: Find bugs.\n    tools: "*"\n    permission: { edit: deny }\n';
    expect(parseManifestText(text)).toEqual({ agents: { scout: { prompt: 'Find bugs.', tools: '*', tool_permissions: { edit: 'deny' } } } });
    expect(fixManifestText(text).text).toBe('agents:\n  scout:\n    prompt: Find bugs.\n    tools: "*"\n    tool_permissions:\n      edit: deny\n');
  });

  test('a top-level `permission` names the agent key', () => {
    const [issue] = errors('permission: allow\n');
    expect(issue?.message).toContain('agents.<name>.tool_permissions');
  });
});
