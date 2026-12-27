import { describe, expect, test } from 'bun:test';

import { WORKSPACE_SETTINGS_GROUPS } from '../../customize/project-settings/project-admin-sections';
import {
  foldV2AgentsGroup,
  isV2HiddenAdminSection,
  v2AdminRedirectHref,
  v2AgentIsBot,
  v2AgentPageMoves,
} from './v2-admin-sections';
import { buildRailPages } from './workspace-settings-rail';

const PID = 'project-test-1';
const none = new URLSearchParams();
const listed = (v2: boolean): string[] =>
  WORKSPACE_SETTINGS_GROUPS.flatMap((group) => group.sections).filter((key) => !(v2 && isV2HiddenAdminSection(key)));

describe('the Drill Rail groups', () => {
  const row = (key: string, href?: string) => ({ key, label: key, icon: () => null, project: true, account: false, href }) as never;
  const groupsOf = (rows: never[]) =>
    buildRailPages(rows, (key) => key).map((group) => [group.id, group.pages.map((page) => page.key)] as [string, string[]]);

  test('on: with no Agents row, Skills joins the Workspace group', () => {
    expect(groupsOf([row('skills'), row('general')])).toEqual([['workspace', ['skills', 'general']]]);
  });

  test('off: Agents and Skills keep the Agents group', () => {
    const groups = Object.fromEntries(groupsOf([row('agents'), row('skills'), row('triggers'), row('general')]));
    expect(groups).toEqual({ agents: ['agents', 'skills', 'triggers'], workspace: ['general'] });
  });
});

describe('Workspace settings with kortix_v2_ux', () => {
  test('on: no Agents, Triggers, Events or Connectors row; the workspace store stays', () => {
    const on = listed(true);
    for (const key of ['agents', 'triggers', 'events', 'connectors']) expect(on).not.toContain(key);
    // The skill library is a page of its own.
    expect(on).toContain('skills');
    for (const key of ['models', 'secrets', 'drives', 'members', 'general']) expect(on).toContain(key);
  });

  test('off: every row as before', () => {
    const off = listed(false);
    for (const key of ['agents', 'skills', 'triggers', 'events', 'connectors', 'models']) expect(off).toContain(key);
  });
});

describe('v2AdminRedirectHref', () => {
  test('the agent-level lists open the Agents list', () => {
    for (const section of ['agents', 'triggers', 'events', 'connectors', 'tools']) {
      expect(v2AdminRedirectHref(PID, section, undefined, none)).toBe(`/workspaces/${PID}/agent`);
    }
  });

  test('a root with any query stays: an OAuth return, one trigger or event, the full catalog', () => {
    expect(v2AdminRedirectHref(PID, 'connectors', undefined, new URLSearchParams('custom=1'))).toBeNull();
    expect(v2AdminRedirectHref(PID, 'connectors', undefined, new URLSearchParams('c=gmail'))).toBeNull();
    expect(v2AdminRedirectHref(PID, 'triggers', undefined, new URLSearchParams('id=nightly'))).toBeNull();
    expect(v2AdminRedirectHref(PID, 'events', undefined, new URLSearchParams('event=e1'))).toBeNull();
    expect(v2AdminRedirectHref(PID, 'agents', undefined, new URLSearchParams('all=1'))).toBeNull();
    expect(v2AdminRedirectHref(PID, 'tools', undefined, new URLSearchParams('x=1'))).toBeNull();
  });

  test('a page below another section stays: a connector, a skill', () => {
    expect(v2AdminRedirectHref(PID, 'connectors', 'gmail', none)).toBeNull();
    expect(v2AdminRedirectHref(PID, 'connectors', 'gmail', new URLSearchParams('connect=mcp'))).toBeNull();
    expect(v2AdminRedirectHref(PID, 'skills', 'writer', none)).toBeNull();
    expect(v2AdminRedirectHref(PID, 'tools', 'x', none)).toBeNull();
  });

  test('a section the workspace keeps does not move', () => {
    for (const section of ['models', 'secrets', 'drives', 'members', 'general']) {
      expect(v2AdminRedirectHref(PID, section, undefined, none)).toBeNull();
    }
    expect(v2AdminRedirectHref(PID, undefined, undefined, none)).toBeNull();
  });

  test("one Agent opens the settings dialog on the row its old address named", () => {
    const href = (query: string) => v2AdminRedirectHref(PID, 'agents', 'support', new URLSearchParams(query));
    expect(href('')).toBe(`/workspaces/${PID}/agent/support?settings=general`);
    expect(href('tab=triggers')).toBe(`/workspaces/${PID}/agent/support?settings=triggers`);
    expect(href('tab=files')).toBe(`/workspaces/${PID}/agent/support?settings=files`);
    expect(href('tab=access&view=connectors')).toBe(`/workspaces/${PID}/agent/support?settings=connections`);
    // A legacy `?section=` names the row too, after `view` and `tab`.
    expect(href('section=connectors')).toBe(`/workspaces/${PID}/agent/support?settings=connections`);
    expect(href('tab=model&section=connectors')).toBe(`/workspaces/${PID}/agent/support?settings=model`);
    expect(href('tab=model')).toBe(`/workspaces/${PID}/agent/support?settings=model`);
    // Commands is a row of its own.
    expect(href('tab=commands')).toBe(`/workspaces/${PID}/agent/support?settings=commands`);
    // An unknown word opens the settings dialog on General.
    expect(href('tab=nonsense')).toBe(`/workspaces/${PID}/agent/support?settings=general`);
  });

  test('a sub-section the old address named rides along as ?view=', () => {
    const href = (query: string) => v2AdminRedirectHref(PID, 'agents', 'support', new URLSearchParams(query));
    expect(href('tab=files&view=drives')).toBe(`/workspaces/${PID}/agent/support?settings=files&view=drives`);
    expect(href('tab=general&view=basics')).toBe(`/workspaces/${PID}/agent/support?settings=general&view=basics`);
    expect(href('view=agents')).toBe(`/workspaces/${PID}/agent/support?settings=kortix&view=agents`);
  });

  test('an agent outside the Bot roster (a subagent) keeps its editor; a Bot moves', () => {
    expect(v2AdminRedirectHref(PID, 'agents', 'helper', none, false)).toBeNull();
    expect(v2AdminRedirectHref(PID, 'agents', 'support', none, true)).toBe(`/workspaces/${PID}/agent/support?settings=general`);
    // The list itself still moves, whatever the roster says.
    expect(v2AdminRedirectHref(PID, 'agents', undefined, none, false)).toBe(`/workspaces/${PID}/agent`);
  });

  test("My Kortix's legacy name opens its Bot page under its Bot id", () => {
    expect(v2AdminRedirectHref(PID, 'agents', 'meta', none, true)).toBe(`/workspaces/${PID}/agent/mykortix?settings=general`);
    expect(v2AdminRedirectHref(PID, 'agents', 'meta', new URLSearchParams('tab=model'), true)).toBe(
      `/workspaces/${PID}/agent/mykortix?settings=model`,
    );
  });

  test('a connector sign-in coming back keeps its grant', () => {
    const query = new URLSearchParams('tab=access&view=connectors&grant=gmail&level=read');
    expect(v2AdminRedirectHref(PID, 'agents', 'support', query)).toBe(
      `/workspaces/${PID}/agent/support?settings=connections&grant=gmail&level=read`,
    );
  });
});

describe('v2AgentIsBot', () => {
  const roster = [{ bot_id: 'support' }, { bot_id: 'mykortix' }];
  test('undefined while the roster is unknown or no agent is named', () => {
    expect(v2AgentIsBot('support', undefined)).toBeUndefined();
    expect(v2AgentIsBot(undefined, roster)).toBeUndefined();
  });
  test('a primary agent in the roster is a Bot; a subagent is not', () => {
    expect(v2AgentIsBot('support', roster)).toBe(true);
    expect(v2AgentIsBot('helper', roster)).toBe(false);
    // My Kortix's legacy name maps to its Bot.
    expect(v2AgentIsBot('meta', roster)).toBe(true);
  });
});

describe('v2AgentPageMoves', () => {
  const roster = [
    { bot_id: 'support', access: { configure: true } },
    { bot_id: 'sales', access: { configure: false } },
  ];
  test('a Bot the caller may configure moves; a viewer and a subagent keep the agent page', () => {
    expect(v2AgentPageMoves('support', roster)).toBe(true);
    expect(v2AgentPageMoves('sales', roster)).toBe(false);
    expect(v2AgentPageMoves('helper', roster)).toBe(false);
    expect(v2AgentPageMoves('support', undefined)).toBeUndefined();
  });
});

describe('foldV2AgentsGroup', () => {
  test('the Agents group rows join Workspace, after its own rows', () => {
    const groups = [
      { id: 'workspace', rows: ['general', 'branding'] },
      { id: 'agents', rows: ['models'] },
      { id: 'data', rows: ['secrets'] },
    ];
    expect(foldV2AgentsGroup(groups)).toEqual([
      { id: 'workspace', rows: ['general', 'branding', 'models'] },
      { id: 'data', rows: ['secrets'] },
    ]);
  });

  test('no Agents rows, or no Workspace group: the groups stay as they are', () => {
    const empty = [{ id: 'workspace', rows: ['general'] }, { id: 'agents', rows: [] }];
    expect(foldV2AgentsGroup(empty)).toEqual(empty);
    const noWorkspace = [{ id: 'agents', rows: ['models'] }];
    expect(foldV2AgentsGroup(noWorkspace)).toEqual(noWorkspace);
  });
});

describe('v2AdminRedirectHref keeps pages the dialog cannot draw', () => {
  test('an Agent\'s Apps row stays on the agent page', () => {
    expect(v2AdminRedirectHref('p', 'agents', 'support', new URLSearchParams('tab=apps'), true)).toBeNull();
  });
});
