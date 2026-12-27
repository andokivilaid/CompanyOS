import { describe, expect, test } from 'bun:test';

import { AGENT_CONFIG_SECTIONS } from '../sections/view/agent-config-sections';
import type { AgentConfigSectionKey } from '../sections/view/agent-editor';
import {
  ACCESS_VIEWS,
  AGENT_EDITOR_GROUPS,
  AGENT_EDITOR_GROUPS_SIMPLE,
  AGENT_EDITOR_ROWS,
  AGENT_EDITOR_ROWS_SIMPLE,
  AGENT_TABS,
  type AgentEditorRow,
  agentEditorHref,
  agentLocationHref,
  changedEditorRows,
  changedItems,
  closestAgentName,
  RUNTIME_VIEWS,
  resolveAgentEditorRow,
  resolveAgentLocation,
  sectionLocationHref,
  YAML_KEY_EDITOR_ROW,
  YAML_KEY_EDITOR_ROW_SIMPLE,
} from './agent-tabs';

describe('changedItems', () => {
  test('no change, no row', () => {
    expect(changedItems({ skills: ['a'] }, { skills: ['a'] })).toEqual([]);
  });
  test('each field lands on the rail row that edits it', () => {
    expect(
      changedItems(
        {
          behavior: { prompt: 'new', model: 'x/y', permission: { bash: 'ask' } },
          connectors: ['github'],
          kortix_permissions: 'all',
          sandbox: 'gpu',
          enabled: false,
        },
        { behavior: { prompt: 'old' } },
      ).sort(),
    ).toEqual(['actions', 'basics', 'connectors', 'model', 'overview', 'tools', 'workspace']);
  });
});

describe('closestAgentName', () => {
  test('a typo finds the agent, a stranger finds none', () => {
    expect(closestAgentName('reseacher', ['researcher', 'release-writer'])).toBe('researcher');
    expect(closestAgentName('market-scan', ['researcher', 'kortix'])).toBeNull();
  });
});

const ALL_VIEWS: AgentConfigSectionKey[] = [
  'skills',
  'connectors',
  'secrets',
  'apps',
  'drives',
  'actions',
  'model',
  'tools',
  'workspace',
];
const at = (params: Partial<Record<'tab' | 'view' | 'section', string>>, views = ALL_VIEWS) =>
  resolveAgentLocation(
    { tab: params.tab ?? null, view: params.view ?? null, section: params.section ?? null },
    AGENT_TABS,
    views,
  );

describe('resolveAgentLocation', () => {
  test('no params opens Overview', () => {
    expect(at({})).toEqual({ tab: 'overview', view: null });
  });

  test('Access opens its first view, Tools (kortix.yaml order); Runtime opens Model', () => {
    expect(at({ tab: 'access' })).toEqual({ tab: 'access', view: 'tools' });
    expect(at({ tab: 'runtime' })).toEqual({ tab: 'runtime', view: 'model' });
  });

  test('an old Runtime > Tools link opens Access > Tools', () => {
    expect(at({ tab: 'runtime', view: 'tools' })).toEqual({ tab: 'access', view: 'tools' });
  });

  test('view=permissions is the Kortix permissions view', () => {
    expect(at({ tab: 'access', view: 'permissions' })).toEqual({ tab: 'access', view: 'actions' });
  });

  test('every legacy ?section= maps to a tab and view', () => {
    const cases: Record<string, { tab: string; view: string | null; open?: string }> = {
      overview: { tab: 'overview', view: null },
      instructions: { tab: 'overview', view: null, open: 'instructions' },
      people: { tab: 'overview', view: null, open: 'share' },
      triggers: { tab: 'triggers', view: null },
      basics: { tab: 'basics', view: null },
      skills: { tab: 'access', view: 'skills' },
      connectors: { tab: 'access', view: 'connectors' },
      secrets: { tab: 'access', view: 'secrets' },
      apps: { tab: 'access', view: 'apps' },
      drives: { tab: 'access', view: 'drives' },
      actions: { tab: 'access', view: 'actions' },
      permissions: { tab: 'access', view: 'actions' },
      model: { tab: 'runtime', view: 'model' },
      tools: { tab: 'access', view: 'tools' },
      workspace: { tab: 'runtime', view: 'workspace' },
    };
    for (const [section, expected] of Object.entries(cases)) {
      expect(at({ section })).toEqual(expected as never);
    }
  });

  test('the retired Instructions and People tabs open the Overview with the editor or Share', () => {
    expect(at({ tab: 'instructions' })).toEqual({ tab: 'overview', view: null, open: 'instructions' });
    expect(at({ tab: 'people' })).toEqual({ tab: 'overview', view: null, open: 'share' });
  });

  test('a view the agent lacks falls back to the first one it has', () => {
    expect(at({ tab: 'access', view: 'drives' }, ['skills', 'connectors'])).toEqual({
      tab: 'access',
      view: 'skills',
    });
  });

  test('a tab the agent lacks falls back to its first tab', () => {
    expect(resolveAgentLocation({ tab: 'access', view: null, section: null }, ['overview', 'triggers'], [])).toEqual({
      tab: 'overview',
      view: null,
    });
  });
});

describe('hrefs', () => {
  test('Overview is the bare path', () => {
    expect(agentLocationHref('/a', 'overview')).toBe('/a');
  });
  test('a view writes tab and view', () => {
    expect(agentLocationHref('/a', 'access', 'actions')).toBe('/a?tab=access&view=permissions');
    expect(sectionLocationHref('/a', 'basics')).toBe('/a?tab=basics');
    expect(sectionLocationHref('/a', 'model')).toBe('/a?tab=runtime&view=model');
  });
});

describe('YAML_KEY_ROW', () => {
  test('every agents.<name> key in kortix.yaml (v3) has a row on the agent page', async () => {
    const { AGENT_BLOCK_KEYS_V3 } = await import('@kortix/manifest-schema');
    const { YAML_KEY_ROW } = await import('./agent-tabs');
    const missing = AGENT_BLOCK_KEYS_V3.filter((key) => !(key in YAML_KEY_ROW));
    expect(missing).toEqual([]);
  });
});

// ─── The one agent editor (flag `kortix_v2_ux`) ───────────────────────────────

const row = (params: Partial<Record<'tab' | 'view' | 'section', string>>, rows: readonly AgentEditorRow[] = AGENT_EDITOR_ROWS) =>
  resolveAgentEditorRow({ tab: params.tab ?? null, view: params.view ?? null, section: params.section ?? null }, rows);

describe('the one editor nav', () => {
  test('five groups hold all nineteen rows once, in nav order', () => {
    expect(AGENT_EDITOR_GROUPS.flatMap((group) => group.rows)).toEqual([...AGENT_EDITOR_ROWS]);
    expect(AGENT_EDITOR_ROWS).toHaveLength(20);
    expect(AGENT_EDITOR_GROUPS.map((group) => group.key)).toEqual(['agent', 'reach', 'work', 'boundary', 'build']);
  });

  test('no params opens General; each row resolves to itself', () => {
    expect(row({})).toEqual({ row: 'general' });
    for (const key of AGENT_EDITOR_ROWS) expect(row({ tab: key }).row).toBe(key);
  });

  test('every old ?tab= lands on the row that holds it', () => {
    const cases: Record<string, { row: AgentEditorRow; focus?: string }> = {
      overview: { row: 'general' },
      basics: { row: 'general', focus: 'basics' },
      // The old Access tab opened Tools.
      access: { row: 'tools' },
      runtime: { row: 'model' },
      triggers: { row: 'triggers' },
      // Retired tabs: the instructions editor and the Share dialog.
      instructions: { row: 'instructions' },
      people: { row: 'people' },
    };
    for (const [tab, expected] of Object.entries(cases)) expect(row({ tab })).toEqual(expected as never);
  });

  test('every old ?tab=&view= and ?section= lands on the row that holds it', () => {
    const cases: Record<string, { row: AgentEditorRow; focus?: string }> = {
      overview: { row: 'general' },
      instructions: { row: 'instructions' },
      people: { row: 'people' },
      triggers: { row: 'triggers' },
      basics: { row: 'general', focus: 'basics' },
      agents: { row: 'rules', focus: 'agents' },
      channels: { row: 'channels' },
      tools: { row: 'tools' },
      skills: { row: 'skills' },
      commands: { row: 'commands' },
      extensions: { row: 'extensions' },
      connectors: { row: 'connections' },
      secrets: { row: 'secrets' },
      apps: { row: 'apps' },
      actions: { row: 'rules', focus: 'actions' },
      permissions: { row: 'rules', focus: 'actions' },
      drives: { row: 'files', focus: 'drives' },
      model: { row: 'model' },
      workspace: { row: 'workspace' },
    };
    // Every old section key, and every old Access and Runtime view, has a case.
    const oldWords = new Set<string>([...AGENT_CONFIG_SECTIONS.map((s) => s.key), ...ACCESS_VIEWS, ...RUNTIME_VIEWS, 'permissions']);
    expect([...oldWords].filter((word) => !(word in cases))).toEqual([]);
    for (const [word, expected] of Object.entries(cases)) {
      expect(row({ section: word })).toEqual(expected as never);
      // Old Access and Runtime links carried the view under its tab.
      if ((ACCESS_VIEWS as readonly string[]).includes(word) || word === 'permissions') {
        expect(row({ tab: 'access', view: word })).toEqual(expected as never);
      }
      if ((RUNTIME_VIEWS as readonly string[]).includes(word)) expect(row({ tab: 'runtime', view: word })).toEqual(expected as never);
    }
    // An old Runtime > Tools link.
    expect(row({ tab: 'runtime', view: 'tools' })).toEqual({ row: 'tools' });
  });

  test("every old href the page and its callers build resolves (agentGrantHref, the agent rail's settings rows)", () => {
    const at = (href: string) => {
      const params = new URL(href, 'http://x').searchParams;
      return row({ tab: params.get('tab') ?? undefined, view: params.get('view') ?? undefined });
    };
    // agentGrantHref: the OAuth return lands on Connections, which reads `?grant=`.
    expect(at(`${agentLocationHref('/a', 'access', 'connectors')}&grant=github`)).toEqual({ row: 'connections' });
    expect(at(agentLocationHref('/a', 'access', 'actions'))).toEqual({ row: 'rules', focus: 'actions' });
    expect(at(sectionLocationHref('/a', 'model'))).toEqual({ row: 'model' });
    expect(at(sectionLocationHref('/a', 'basics'))).toEqual({ row: 'general', focus: 'basics' });
    expect(at(sectionLocationHref('/a', 'skills'))).toEqual({ row: 'skills' });
  });

  test("the Bot modal's panes and the rows' first names map onto rows", () => {
    expect(row({ tab: 'general' }).row).toBe('general');
    expect(row({ tab: 'capabilities' }).row).toBe('browser');
    expect(row({ tab: 'abilities' }).row).toBe('browser');
    // The modal's Apps pane was the connector grant.
    expect(row({ tab: 'access', view: 'connectors' }).row).toBe('connections');
    expect(row({ tab: 'apps' }).row).toBe('apps');
  });

  test('a row this viewer lacks falls back to the first row it has; an unknown word too', () => {
    expect(row({ tab: 'secrets' }, ['general', 'instructions', 'model'])).toEqual({ row: 'general' });
    expect(row({ tab: 'nope' })).toEqual({ row: 'general' });
    expect(row({ tab: '__proto__' })).toEqual({ row: 'general' });
  });

  test('hrefs: General is the bare path; a focus writes view', () => {
    expect(agentEditorHref('/a', 'general')).toBe('/a');
    expect(agentEditorHref('/a', 'apps')).toBe('/a?tab=apps');
    expect(agentEditorHref('/a', 'kortix', 'actions')).toBe('/a?tab=kortix&view=actions');
    const params = new URL(agentEditorHref('/a', 'files', 'drives'), 'http://x').searchParams;
    expect(row({ tab: params.get('tab')!, view: params.get('view')! })).toEqual({ row: 'files', focus: 'drives' });
    // The retired Advanced row opens Skills.
    expect(row({ tab: 'advanced' })).toEqual({ row: 'skills' });
  });

  test('every agents.<name> key in kortix.yaml (v3) has an editor row', async () => {
    const { AGENT_BLOCK_KEYS_V3 } = await import('@kortix/manifest-schema');
    expect(AGENT_BLOCK_KEYS_V3.filter((key) => !(key in YAML_KEY_EDITOR_ROW))).toEqual([]);
  });

  test('changedEditorRows: each edited field marks the row that edits it, in nav order', () => {
    expect(changedEditorRows({ skills: ['a'] }, { skills: ['a'] })).toEqual([]);
    expect(
      changedEditorRows(
        {
          title: 'Scout',
          behavior: { prompt: 'new', model: 'x/y', permission: { bash: 'ask' }, primary: true },
          connectors: ['github'],
          secrets: 'all',
          kortix_permissions: 'all',
          sandbox: 'gpu',
        },
        { behavior: { prompt: 'old' } },
      ),
    ).toEqual(['general', 'instructions', 'model', 'connections', 'secrets', 'kortix', 'tools', 'workspace']);
  });
});

// ─── The simple nav (flag `kortix_v2_ux` on): three groups, merged rows ───────

const simple = (params: Partial<Record<'tab' | 'view' | 'section', string>>, rows: readonly AgentEditorRow[] = AGENT_EDITOR_ROWS_SIMPLE) =>
  resolveAgentEditorRow({ tab: params.tab ?? null, view: params.view ?? null, section: params.section ?? null }, rows, { simple: true });

describe('the simple editor nav', () => {
  test('three plain groups: Agent, Access, Work', () => {
    expect(AGENT_EDITOR_GROUPS_SIMPLE.map((group) => [group.key, [...group.rows]])).toEqual([
      ['agent', ['general', 'instructions', 'memory', 'model', 'identity']],
      ['access', ['people', 'connections', 'browser', 'apps', 'files', 'secrets', 'kortix']],
      ['work', ['triggers', 'skills', 'commands', 'extensions', 'tools']],
    ]);
    expect([...AGENT_EDITOR_ROWS_SIMPLE]).toEqual(AGENT_EDITOR_GROUPS_SIMPLE.flatMap((group) => [...group.rows]));
  });

  test('Rules, Workspace and Channels are no rows of their own', () => {
    for (const merged of ['rules', 'workspace', 'channels'] as const) expect(AGENT_EDITOR_ROWS_SIMPLE).not.toContain(merged);
  });

  test('old deep links land on the row that holds them now', () => {
    const cases: Record<string, { row: AgentEditorRow; focus?: string }> = {
      rules: { row: 'kortix', focus: 'actions' },
      agents: { row: 'kortix', focus: 'agents' },
      actions: { row: 'kortix', focus: 'actions' },
      permissions: { row: 'kortix', focus: 'actions' },
      commands: { row: 'commands' },
      advanced: { row: 'commands' },
      workspace: { row: 'general', focus: 'workspace' },
      channels: { row: 'identity' },
      kortix: { row: 'kortix' },
      skills: { row: 'skills' },
      general: { row: 'general' },
    };
    for (const [word, expected] of Object.entries(cases)) {
      expect(simple({ tab: word })).toEqual(expected as never);
      expect(simple({ section: word })).toEqual(expected as never);
    }
    expect(simple({ tab: 'access', view: 'permissions' })).toEqual({ row: 'kortix', focus: 'actions' });
    expect(simple({ tab: 'runtime', view: 'workspace' })).toEqual({ row: 'general', focus: 'workspace' });
    expect(simple({ tab: 'access', view: 'commands' })).toEqual({ row: 'commands' });
    // The dialog's local state carries the row and its focus the same way.
    expect(simple({ tab: 'skills', view: 'commands' })).toEqual({ row: 'commands' });
    expect(simple({ tab: 'general', view: 'workspace' })).toEqual({ row: 'general', focus: 'workspace' });
  });

  test('every old word a link carried resolves to a row the simple nav has', () => {
    const oldWords = [...AGENT_CONFIG_SECTIONS.map((s) => s.key), ...ACCESS_VIEWS, ...RUNTIME_VIEWS, 'permissions', ...AGENT_EDITOR_ROWS];
    for (const word of oldWords) {
      const found = simple({ tab: word });
      expect(AGENT_EDITOR_ROWS_SIMPLE).toContain(found.row);
      // Nothing an old link named lands on the fallback by accident.
      if (word !== 'general' && word !== 'overview' && word !== 'basics' && word !== 'workspace') {
        expect(found.row === 'general' && !found.focus).toBe(false);
      }
    }
  });

  test('a merged row the viewer lacks still falls back to the first row', () => {
    expect(simple({ tab: 'commands' }, ['general', 'instructions', 'model'])).toEqual({ row: 'general' });
    expect(simple({ tab: 'rules' }, ['general', 'model'])).toEqual({ row: 'general' });
  });

  test('flag off: a row the viewer lacks falls back to the first row, never to a merged holder', () => {
    // The flag-off nav folds nothing: Rules missing means the first row, as before.
    expect(row({ tab: 'rules' }, ['general', 'kortix'])).toEqual({ row: 'general' });
    expect(row({ tab: 'commands' }, ['general', 'skills'])).toEqual({ row: 'general' });
    expect(row({ tab: 'workspace' }, ['general', 'model'])).toEqual({ row: 'general' });
    expect(row({ tab: 'advanced' })).toEqual({ row: 'skills' });
  });

  test('flag off: the old rows still resolve to themselves', () => {
    expect(row({ tab: 'rules' })).toEqual({ row: 'rules' });
    expect(row({ tab: 'commands' })).toEqual({ row: 'commands' });
    expect(row({ tab: 'workspace' })).toEqual({ row: 'workspace' });
  });

  test('every agents.<name> key in kortix.yaml (v3) has a row in the simple nav', async () => {
    const { AGENT_BLOCK_KEYS_V3 } = await import('@kortix/manifest-schema');
    for (const key of AGENT_BLOCK_KEYS_V3) {
      expect(AGENT_EDITOR_ROWS_SIMPLE).toContain((YAML_KEY_EDITOR_ROW_SIMPLE as Record<string, AgentEditorRow>)[key]);
    }
    // Temperature, Top-p and provider options are shown by the Model row's Tuning line.
    expect(YAML_KEY_EDITOR_ROW_SIMPLE.temperature).toBe('model');
    expect(YAML_KEY_EDITOR_ROW_SIMPLE.top_p).toBe('model');
    expect(YAML_KEY_EDITOR_ROW_SIMPLE.options).toBe('model');
    expect(YAML_KEY_EDITOR_ROW_SIMPLE.environment).toBe('general');
    expect(YAML_KEY_EDITOR_ROW_SIMPLE.commands).toBe('commands');
    expect(YAML_KEY_EDITOR_ROW_SIMPLE.subagents).toBe('kortix');
  });

  test('changedEditorRows (simple): merged rows mark the row that holds them; an unknown field marks General', () => {
    expect(
      changedEditorRows(
        {
          behavior: { prompt: 'new', model: 'x/y', permission: { bash: 'ask' } },
          commands: ['weekly'],
          subagents: ['scout'],
          sandbox: 'gpu',
          surprise: 1,
        },
        { behavior: { prompt: 'old' } },
        { simple: true },
      ),
    ).toEqual(['general', 'instructions', 'model', 'kortix', 'commands', 'tools']);
    // Flag off: unchanged.
    expect(changedEditorRows({ surprise: 1, commands: ['a'] }, {})).toEqual(['commands', 'workspace']);
  });
});
