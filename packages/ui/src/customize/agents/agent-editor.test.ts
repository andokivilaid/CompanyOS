import type { AgentConfigBlock, Bot } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';
import { createElement, useState } from 'react';
import { type ReactTestRenderer, act, create } from 'react-test-renderer';

import { canOpenAgentEditorDialog } from './agent-editor-dialog';
import {
  agentEditorMode,
  agentEditorRows,
  blockWithBotFallback,
  botInstructionsLocked,
  botUpdateFromDraft,
  configBackedRow,
  rulesDraftReachesSaveBar,
  saveBarRows,
} from './agent-editor';
import { agentMemoryKey } from './agent-tabs';
import { IdentityHero } from './agent-editor-general';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const access = (configure: boolean) => ({ use: true, configure, share: configure });

describe('agentEditorMode: never takes editing from someone who has it', () => {
  test('a writer edits kortix.yaml', () => {
    expect(agentEditorMode({ canWriteConfig: true, bot: null })).toBe('config');
    expect(agentEditorMode({ canWriteConfig: true, bot: { access: access(true) } })).toBe('config');
  });
  test("a Personal agent's owner without project.agent.write edits through the Bot API", () => {
    expect(agentEditorMode({ canWriteConfig: false, bot: { access: access(true) } })).toBe('bot');
  });
  test('anyone else reads', () => {
    expect(agentEditorMode({ canWriteConfig: false, bot: { access: access(false) } })).toBe('read');
    expect(agentEditorMode({ canWriteConfig: false, bot: null })).toBe('read');
  });
  test('My Kortix is never written here, even by a writer', () => {
    expect(agentEditorMode({ canWriteConfig: true, bot: { access: access(true), builtin: true } })).toBe('read');
  });
});

describe('agentEditorRows', () => {
  test('a writer on a Bot with drives and a capability on gets every row, in nav order', () => {
    expect(agentEditorRows({ mode: 'config', isBot: true, drivesOn: true, capabilities: true })).toEqual([
      'general',
      'instructions',
      'model',
      'people',
      'channels',
      'triggers',
      'connections',
      'apps',
      'files',
      'secrets',
      'identity',
      'browser',
      'kortix',
      'rules',
      'skills',
      'tools',
      'extensions',
      'commands',
      'workspace',
    ]);
  });
  test('an agent not in the sidebar has no Identity and no Browser; without drives no Files', () => {
    const rows = agentEditorRows({ mode: 'config', isBot: false, drivesOn: false, capabilities: true });
    expect(rows).not.toContain('identity');
    expect(rows).not.toContain('browser');
    expect(rows).not.toContain('files');
    expect(rows).toContain('skills');
  });
  test('a Bot with no capability on has no Browser; Identity stays, people still reach it', () => {
    const rows = agentEditorRows({ mode: 'bot', isBot: true, drivesOn: false, capabilities: false });
    expect(rows).not.toContain('browser');
    expect(rows).toContain('identity');
    expect(rows).toContain('files');
  });
  test('a host with no Kortix Apps screen has no Apps row', () => {
    expect(agentEditorRows({ mode: 'config', isBot: true, drivesOn: true, capabilities: true, appsScreen: false })).not.toContain('apps');
  });
  test('the Bot API mode drops the rows only kortix.yaml saves', () => {
    expect(agentEditorRows({ mode: 'bot', isBot: true, drivesOn: true, capabilities: true })).toEqual([
      'general',
      'instructions',
      'model',
      'people',
      'channels',
      'triggers',
      'files',
      'identity',
      'browser',
      'kortix',
      'rules',
    ]);
  });
  test('My Kortix: General, and Browser while a capability is on', () => {
    expect(agentEditorRows({ mode: 'read', isBot: true, builtin: true, drivesOn: true, capabilities: true })).toEqual(['general', 'browser']);
    expect(agentEditorRows({ mode: 'read', isBot: true, builtin: true, drivesOn: true, capabilities: false })).toEqual(['general']);
  });
});

describe('agentEditorRows, simple nav (flag `kortix_v2_ux` on)', () => {
  const simple = { simple: true } as const;
  test('a writer on a Bot: Agent, Access and Work, Rules/Commands/Workspace merged away', () => {
    expect(agentEditorRows({ mode: 'config', isBot: true, drivesOn: true, capabilities: true, ...simple })).toEqual([
      'general',
      'instructions',
      'model',
      'identity',
      'people',
      'connections',
      'browser',
      'apps',
      'files',
      'secrets',
      'kortix',
      'triggers',
      'skills',
      'commands',
      'extensions',
      'tools',
    ]);
  });
  test('a writer on an agent not in the sidebar, no drives: no Files; Identity holds its channels', () => {
    expect(agentEditorRows({ mode: 'config', isBot: false, drivesOn: false, capabilities: true, ...simple })).toEqual([
      'general',
      'instructions',
      'model',
      'identity',
      'people',
      'connections',
      'apps',
      'secrets',
      'kortix',
      'triggers',
      'skills',
      'commands',
      'extensions',
      'tools',
    ]);
  });
  test('the Bot API mode: the rows it can see today, in the new order', () => {
    expect(agentEditorRows({ mode: 'bot', isBot: true, drivesOn: true, capabilities: true, ...simple })).toEqual([
      'general',
      'instructions',
      'model',
      'identity',
      'people',
      'browser',
      'files',
      'kortix',
      'triggers',
    ]);
  });
  test('a reader: no row that only kortix.yaml writers see', () => {
    expect(agentEditorRows({ mode: 'read', isBot: false, drivesOn: true, capabilities: false, ...simple })).toEqual([
      'general',
      'instructions',
      'model',
      'identity',
      'people',
      'kortix',
      'triggers',
    ]);
  });
  test('My Kortix: unchanged', () => {
    expect(agentEditorRows({ mode: 'read', isBot: true, builtin: true, drivesOn: true, capabilities: true, ...simple })).toEqual(['general', 'browser']);
    expect(agentEditorRows({ mode: 'read', isBot: true, builtin: true, drivesOn: true, capabilities: false, ...simple })).toEqual(['general']);
  });
  test('Memory: after Instructions, for every mode, while the Bot names a layer; none without one', () => {
    for (const mode of ['config', 'bot', 'read'] as const) {
      const rows = agentEditorRows({ mode, isBot: true, drivesOn: true, capabilities: true, memory: true, ...simple });
      expect(rows.slice(0, 4)).toEqual(['general', 'instructions', 'memory', 'model']);
      expect(agentEditorRows({ mode, isBot: true, drivesOn: true, capabilities: true, ...simple })).not.toContain('memory');
    }
    expect(agentEditorRows({ mode: 'read', isBot: true, builtin: true, drivesOn: true, capabilities: true, memory: true, ...simple })).toEqual(['general', 'memory', 'browser']);
  });
  test('the layer Memory opens: the agent\'s own, My Kortix\'s per person, none from an API that names none', () => {
    expect(agentMemoryKey({ memory_layer_keys: { bot: 'agent:ledger', mine: '' } })).toBe('agent:ledger');
    expect(agentMemoryKey({ memory_layer_keys: { bot: '', mine: 'mykortix' } })).toBe('mykortix');
    expect(agentMemoryKey({ memory_layer_keys: { bot: '', mine: '' } })).toBeNull();
    expect(agentMemoryKey(null)).toBeNull();
  });
  test('no mode sees a row in the simple nav that it cannot see with the flag off (merged rows map to their holder)', () => {
    const merged: Record<string, string> = { rules: 'kortix', workspace: 'general', channels: 'identity' };
    for (const mode of ['config', 'bot', 'read'] as const) {
      for (const isBot of [true, false]) {
        for (const drivesOn of [true, false]) {
          for (const capabilities of [true, false]) {
            const off = agentEditorRows({ mode, isBot, drivesOn, capabilities }).map((row) => merged[row] ?? row);
            const on = agentEditorRows({ mode, isBot, drivesOn, capabilities, simple: true });
            expect(on.filter((row) => !off.includes(row))).toEqual([]);
            expect([...new Set(off)].filter((row) => !on.includes(row as never))).toEqual([]);
          }
        }
      }
    }
  });
});

describe('the rules draft reaches the Save bar', () => {
  test('flag on: from the merged In Kortix row, for a kortix.yaml writer', () => {
    expect(rulesDraftReachesSaveBar({ mode: 'config', simple: true, row: 'kortix' })).toBe(true);
    expect(rulesDraftReachesSaveBar({ mode: 'bot', simple: true, row: 'kortix' })).toBe(false);
    expect(rulesDraftReachesSaveBar({ mode: 'read', simple: true, row: 'kortix' })).toBe(false);
  });
  test('flag off: only from the Rules row, as before', () => {
    expect(rulesDraftReachesSaveBar({ mode: 'config', simple: false, row: 'rules' })).toBe(true);
    expect(rulesDraftReachesSaveBar({ mode: 'config', simple: false, row: 'kortix' })).toBe(false);
    expect(rulesDraftReachesSaveBar({ mode: 'read', simple: false, row: 'rules' })).toBe(false);
  });
  test('flag on: a rules edit marks In Kortix in nav order', () => {
    expect(saveBarRows(['skills'], true, true)).toEqual(['kortix', 'skills']);
    expect(saveBarRows(['kortix'], true, true)).toEqual(['kortix']);
    expect(saveBarRows(['skills'], false, true)).toEqual(['skills']);
  });
  test('flag off: Rules goes last, as before', () => {
    expect(saveBarRows(['skills'], true, false)).toEqual(['skills', 'rules']);
    expect(saveBarRows(['rules', 'skills'], true, false)).toEqual(['rules', 'skills']);
    expect(saveBarRows([], false, false)).toEqual([]);
  });
});

describe('botUpdateFromDraft', () => {
  const baseline: AgentConfigBlock = {
    title: 'Scout',
    behavior: { description: 'd', prompt: 'old', model: 'a/b', color: '#2b91f7' },
  } as AgentConfigBlock;
  test('nothing changed: an empty write', () => {
    expect(botUpdateFromDraft(baseline, baseline)).toEqual({});
  });
  test('sends only trimmed fields that differ, in the Bot API names', () => {
    const draft = {
      title: ' Scout ',
      behavior: { description: 'new ', prompt: 'new prompt', model: undefined, color: undefined },
    } as unknown as AgentConfigBlock;
    expect(botUpdateFromDraft(baseline, draft)).toEqual({
      description: 'new',
      instructions: 'new prompt',
      model: null,
      color: null,
    });
    expect(botUpdateFromDraft(baseline, { ...baseline, title: 'Ranger' } as AgentConfigBlock)).toEqual({ name: 'Ranger' });
  });
  test('an unreadable prompt file never sends instructions', () => {
    const draft = { ...baseline, behavior: { ...baseline.behavior, prompt: 'new' } } as AgentConfigBlock;
    expect(botUpdateFromDraft(baseline, draft, { instructionsUnavailable: true })).toEqual({});
  });
  test('diffs avatar order-independently and sends null when cleared', () => {
    const withAvatar = {
      ...baseline,
      behavior: { ...baseline.behavior, avatar: { shape: 'vinyl-neko', finish: 'flat2d', color: '#7c3aed' } },
    } as AgentConfigBlock;
    const sameDifferentOrder = {
      ...baseline,
      behavior: { ...baseline.behavior, avatar: { color: '#7c3aed', finish: 'flat2d', shape: 'vinyl-neko' } },
    } as AgentConfigBlock;
    expect(botUpdateFromDraft(withAvatar, sameDifferentOrder)).toEqual({});
    expect(botUpdateFromDraft(baseline, withAvatar)).toEqual({
      avatar: { shape: 'vinyl-neko', finish: 'flat2d', color: '#7c3aed' },
    });
    expect(botUpdateFromDraft(withAvatar, baseline)).toEqual({ avatar: null });
  });
});

describe('a failed agent-config read: the editor starts from the Bot read', () => {
  const summary = { enabled: true, behavior: { description: 'from summary', model: 'a/b' } } as AgentConfigBlock;
  const bot = {
    name: 'Scout',
    description: 'Finds leads',
    instructions: 'Answer in German.',
    instructions_unavailable: false,
    model: null,
    color: '#2b91f7',
  } as Pick<Bot, 'name' | 'description' | 'instructions' | 'instructions_unavailable' | 'model' | 'color'>;
  test("the Bot's prompt seeds Instructions, so the field is never a blank stand-in", () => {
    expect(blockWithBotFallback(summary, bot)).toEqual({
      enabled: true,
      title: 'Scout',
      behavior: { description: 'Finds leads', prompt: 'Answer in German.', color: '#2b91f7' },
    } as AgentConfigBlock);
    expect(botInstructionsLocked(bot as Bot, true)).toBe(false);
  });
  test('without a prompt from the Bot, Instructions is locked and a Save never sends it', () => {
    const blank = { ...bot, instructions: '' };
    expect(blockWithBotFallback(summary, blank).behavior?.prompt).toBeUndefined();
    expect(botInstructionsLocked(blank as Bot, true)).toBe(true);
    expect(botInstructionsLocked({ ...bot, instructions_unavailable: true } as Bot, false)).toBe(true);
    expect(botInstructionsLocked(blank as Bot, false)).toBe(false);
  });
  test('a seeded field unchanged sends nothing', () => {
    const block = blockWithBotFallback(summary, bot);
    expect(botUpdateFromDraft(block, block)).toEqual({});
  });
  test('only rows the Bot read cannot fill show the error', () => {
    expect(configBackedRow('kortix', null)).toBe(true);
    expect(configBackedRow('model', { model: undefined })).toBe(true);
    expect(configBackedRow('model', { model: null })).toBe(false);
    for (const row of ['general', 'instructions', 'people', 'files', 'identity'] as const) {
      expect(configBackedRow(row, { model: null })).toBe(false);
    }
  });
});

describe('canOpenAgentEditorDialog', () => {
  test('a viewer who may not configure the agent gets no gear', () => {
    expect(canOpenAgentEditorDialog({ access: access(false) } as Bot)).toBe(false);
    expect(canOpenAgentEditorDialog({ access: access(true) } as Bot)).toBe(true);
  });
});

/** The hero over a draft title, as AgentGeneral wires it: the shown name trimmed, the field raw. */
function Harness() {
  const [title, setTitle] = useState('Scout');
  return createElement(IdentityHero, {
    slug: 'scout',
    name: title.trim() || 'Scout',
    nameValue: title,
    color: undefined,
    builtin: false,
    editable: true,
    onName: setTitle,
  });
}

describe('IdentityHero name field', () => {
  test('keeps a trailing space while typing and can be cleared', () => {
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(createElement(Harness));
    });
    act(() => {
      renderer.root.findByType('button').props.onClick();
    });
    const field = () => renderer.root.findAll((node) => node.type === 'input' && node.props['aria-label'] !== undefined)[0]!;
    act(() => field().props.onChange({ target: { value: 'Scout ' } }));
    expect(field().props.value).toBe('Scout ');
    act(() => field().props.onChange({ target: { value: '' } }));
    expect(field().props.value).toBe('');
    act(() => renderer.unmount());
  });
});
