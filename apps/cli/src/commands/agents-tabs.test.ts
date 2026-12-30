import { describe, expect, test } from 'bun:test';

import { splitAgentTabsArgs } from './agents.ts';
import { editTabs } from './spaces.ts';

const AGENT_KINDS = ['artifact', 'app', 'goal', 'session', 'terminal', 'browser', 'page'];

describe('kortix agents tabs', () => {
  test('a first word that is a verb leaves the agent to the session; any other names the agent', () => {
    expect(splitAgentTabsArgs(['add', 'goal', 'Ship', 'g1'], 'Worker')).toEqual({ agent: 'worker', rest: ['add', 'goal', 'Ship', 'g1'] });
    expect(splitAgentTabsArgs(['ledger', 'rm', 'plan'], 'worker')).toEqual({ agent: 'ledger', rest: ['rm', 'plan'] });
    expect(splitAgentTabsArgs([], 'worker')).toEqual({ agent: 'worker', rest: [] });
    expect(splitAgentTabsArgs(['rm', 'plan'], undefined)).toEqual({ agent: undefined, rest: ['rm', 'plan'] });
    // The legacy My Kortix name reads as the current slug.
    expect(splitAgentTabsArgs([], 'meta').agent).toBe('mykortix');
  });

  test('add takes the Agent page kinds only, and a missing tab names the agent page', () => {
    const opts = { kinds: AGENT_KINDS, where: "worker's page" };
    expect(editTabs([], 'add', ['goal', 'Ship v2', 'g1'], opts)).toEqual([{ id: 'ship-v2', title: 'Ship v2', kind: 'goal', ref: 'g1' }]);
    expect(editTabs([], 'add', ['link', 'Docs', 'https://example.test'], opts)).toBe('kind must be one of: artifact, app, goal, session, terminal, browser, page');
    expect(editTabs([], 'rm', ['nope'], opts)).toBe('No tab "nope" in worker\'s page.');
    // A space keeps its own kinds and wording.
    expect(editTabs([], 'add', ['goal', 'Ship', 'g1'])).toBe('kind must be one of: file, folder, artifact, app, link');
    expect(editTabs([], 'rm', ['nope'])).toBe('No tab "nope" in this space.');
  });
});
