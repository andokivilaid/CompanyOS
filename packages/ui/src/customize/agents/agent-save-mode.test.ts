import { describe, expect, test } from 'bun:test';
import { ApiError } from '@kortix/sdk';

import { agentSaveMode, changedAgentKeys, saveAgentParts } from './agent-save-mode';

const WRITE = { level: 'write' as const, saves: ['description', 'model', 'prompt', 'skills', 'temperature'] };

describe('agentSaveMode (A7.2): the level on the agent\'s file decides Save or Suggest', () => {
  test('a writer\'s prompt change saves; a connector or a secret becomes a suggestion', () => {
    const base = { connectors: ['crm'], secrets: [], behavior: { prompt: 'Old.', model: 'm1' } };
    const prompt = changedAgentKeys(base, { ...base, behavior: { ...base.behavior, prompt: 'New.' } });
    expect(prompt).toEqual(['prompt']);
    expect(agentSaveMode(WRITE, prompt, false)).toBe('save');
    const connector = changedAgentKeys(base, { ...base, connectors: ['crm', 'mail'] });
    expect(connector).toEqual(['connectors']);
    expect(agentSaveMode(WRITE, connector, false)).toBe('suggest');
    expect(agentSaveMode(WRITE, changedAgentKeys(base, { ...base, secrets: ['API_KEY'] }), false)).toBe('suggest');
  });

  test('approval rules in the behavior are a permission line', () => {
    const base = { behavior: { prompt: 'p' } };
    const keys = changedAgentKeys(base, { behavior: { prompt: 'p', permission: { bash: 'ask' } } });
    expect(keys).toEqual(['permission']);
    expect(agentSaveMode(WRITE, keys, false)).toBe('suggest');
  });

  test('the Kortix rules editor\'s draft is a suggestion at write', () => {
    expect(agentSaveMode(WRITE, [], true)).toBe('suggest');
  });

  test('an open suggestion: every save of the writer joins it, so Save says Suggest', () => {
    expect(agentSaveMode(WRITE, ['prompt'], false, true)).toBe('suggest');
  });

  test('a reader suggests every change, the prompt included (AD2: read makes a change request)', () => {
    // The API names no key a reader's save applies; the mode does not lean on that list.
    for (const saves of [[], WRITE.saves]) {
      expect(agentSaveMode({ level: 'read', saves }, ['prompt'], false)).toBe('suggest');
      expect(agentSaveMode({ level: 'read', saves }, ['description'], false)).toBe('suggest');
      expect(agentSaveMode({ level: 'read', saves }, [], true)).toBe('suggest');
    }
  });

  test('manage saves everything; with the flag off (no access) Save saves', () => {
    expect(agentSaveMode({ level: 'manage', saves: WRITE.saves }, ['connectors'], true)).toBe('save');
    expect(agentSaveMode(undefined, ['connectors'], true)).toBe('save');
  });

  test('key order and an undefined key are no change; the server-owned file is ignored', () => {
    expect(changedAgentKeys({ connectors: ['a'], tools: { exclude: ['x'] } }, { tools: { exclude: ['x'] }, connectors: ['a'], apps: undefined })).toEqual([]);
    expect(changedAgentKeys({ file: 'agents/a.yaml' }, { file: 'agents/b.yaml' })).toEqual([]);
  });
});

describe('saveAgentParts (A7.7): each part reports its own outcome', () => {
  const message = 'Sent to a person with manage on /Config/agents/scout.yaml.';
  const held = (code: string) =>
    new ApiError(message, { status: 202, code, details: { ok: true, held: true, message, change_request: { cr_id: 'cr-1', number: 4, url: 'https://kortix.example.test/review?id=cr:cr-1' } } });
  const ok = async () => {};

  test('the block saves and the rules are held: both outcomes', async () => {
    const outcome = await saveAgentParts({ block: ok, rules: async () => { throw held('connector_rules_held'); } });
    expect(outcome).toEqual({ saved: true, blockHeld: null, rulesHeld: true, error: null });
  });

  test('the block is held (202): a suggestion, and the rules still run', async () => {
    let rulesRan = false;
    const outcome = await saveAgentParts({ block: async () => { throw held('agent_config_held'); }, rules: async () => { rulesRan = true; } });
    expect(outcome.blockHeld?.change_request.number).toBe(4);
    expect(outcome.saved).toBe(true);
    expect(rulesRan).toBe(true);
  });

  test('a failed block stops the rules; a failed rules save keeps the block saved', async () => {
    let rulesRan = false;
    const failed = await saveAgentParts({ block: async () => { throw new Error('Could not save'); }, rules: async () => { rulesRan = true; } });
    expect(failed.saved).toBe(false);
    expect((failed.error as Error).message).toBe('Could not save');
    expect(rulesRan).toBe(false);
    const partial = await saveAgentParts({ block: ok, rules: async () => { throw new Error('rules refused'); } });
    expect(partial.saved).toBe(true);
    expect((partial.error as Error).message).toBe('rules refused');
  });
});
