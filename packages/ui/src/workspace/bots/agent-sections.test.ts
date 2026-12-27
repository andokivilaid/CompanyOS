import { describe, expect, test } from 'bun:test';

import { agentEditorRows } from '../../customize/agents/agent-editor';
import {
  AGENT_SECTION_ROW,
  agentChatHref,
  agentSectionsFor,
  agentSettingsFocusOf,
  agentSettingsHref,
  agentSettingsRowOf,
} from './agent-sections';

const P = 'p1';
const rowsFor = (mode: 'config' | 'bot' | 'read', builtin = false) =>
  agentEditorRows({ mode, isBot: true, builtin, drivesOn: true, capabilities: true, simple: true });

describe('agent sections', () => {
  test('a config writer gets all three sidebar rows; each opens its settings row', () => {
    expect(agentSectionsFor(rowsFor('config'))).toEqual(['automations', 'knowledge', 'connections']);
    expect(AGENT_SECTION_ROW).toEqual({ automations: 'triggers', knowledge: 'files', connections: 'connections' });
  });

  test('a Personal-agent owner (bot mode) gets no Connections page: kortix.yaml grants are config-only', () => {
    expect(agentSectionsFor(rowsFor('bot'))).toEqual(['automations', 'knowledge']);
  });

  test('My Kortix (builtin) gets no section page', () => {
    expect(agentSectionsFor(rowsFor('read', true))).toEqual([]);
  });

  test('hrefs: the chat, and the chat with the settings dialog open on a row', () => {
    expect(agentChatHref(P, 'product-designer')).toBe('/workspaces/p1/agent/product-designer');
    expect(agentSettingsHref(P, 'a b')).toBe('/workspaces/p1/agent/a%20b?settings=general');
    expect(agentSettingsHref(P, 'x', 'triggers')).toBe('/workspaces/p1/agent/x?settings=triggers');
    expect(agentSettingsHref(P, 'x', 'files', 'drives')).toBe('/workspaces/p1/agent/x?settings=files&view=drives');
    expect(agentSettingsHref(P, 'x', 'skills', 'commands')).toBe('/workspaces/p1/agent/x?settings=skills&view=commands');
    expect(agentSettingsFocusOf('drives')).toBe('drives');
    expect(agentSettingsFocusOf('model')).toBeUndefined();
    expect(agentSettingsFocusOf(null)).toBeUndefined();
  });

  test('a ?view= word whose row folds into another names that row\'s section', () => {
    // Commands is a row of its own.
    expect(agentSettingsFocusOf('commands')).toBeUndefined();
    expect(agentSettingsRowOf('commands')).toBe('commands');
    expect(agentSettingsFocusOf('workspace')).toBe('workspace');
    expect(agentSettingsFocusOf('rules')).toBe('actions');
    expect(agentSettingsFocusOf('agents')).toBe('agents');
  });

  test('a ?settings= word names an editor row; unknown words name none', () => {
    expect(agentSettingsRowOf('skills')).toBe('skills');
    expect(agentSettingsRowOf('general')).toBe('general');
    // Old links to Channels: Identity holds it.
    expect(agentSettingsRowOf('channels')).toBe('identity');
    expect(agentSettingsRowOf('nope')).toBeNull();
    expect(agentSettingsRowOf(null)).toBeNull();
  });
});
