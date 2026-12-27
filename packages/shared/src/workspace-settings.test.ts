import { describe, expect, test } from 'bun:test';

import {
  WORKSPACE_SETTINGS_LABELS,
  WORKSPACE_SETTINGS_SECTION_ALIASES,
  WORKSPACE_SETTINGS_SECTIONS,
  parseWorkspaceSettingsSection,
  workspaceSettingsAnchor,
  workspaceSettingsPath,
} from './workspace-settings';

describe('workspace settings registry', () => {
  test('every section has one label and appears once', () => {
    expect(new Set(WORKSPACE_SETTINGS_SECTIONS).size).toBe(WORKSPACE_SETTINGS_SECTIONS.length);
    expect(Object.keys(WORKSPACE_SETTINGS_LABELS).sort()).toEqual([...WORKSPACE_SETTINGS_SECTIONS].sort());
  });

  test('every alias names a current section and never shadows one', () => {
    for (const [alias, section] of Object.entries(WORKSPACE_SETTINGS_SECTION_ALIASES)) {
      expect(WORKSPACE_SETTINGS_SECTIONS).toContain(section);
      expect(WORKSPACE_SETTINGS_SECTIONS as readonly string[]).not.toContain(alias);
    }
  });

  test('parse resolves current ids, old ids and nothing else', () => {
    expect(parseWorkspaceSettingsSection('audit-log')).toBe('audit');
    expect(parseWorkspaceSettingsSection('members')).toBe('members');
    expect(parseWorkspaceSettingsSection(' Access ')).toBe('members');
    expect(parseWorkspaceSettingsSection('tokens')).toBe('api-keys');
    expect(parseWorkspaceSettingsSection('loops')).toBe('triggers');
    expect(parseWorkspaceSettingsSection('toString')).toBeNull();
    expect(parseWorkspaceSettingsSection('nope')).toBeNull();
    expect(parseWorkspaceSettingsSection('')).toBeNull();
    expect(parseWorkspaceSettingsSection(undefined)).toBeNull();
  });

  test('Security folded into General: its old links land on General at Sign-in', () => {
    expect(WORKSPACE_SETTINGS_SECTIONS as readonly string[]).not.toContain('security');
    expect(parseWorkspaceSettingsSection('security')).toBe('general');
    expect(parseWorkspaceSettingsSection('settings')).toBe('general');
    expect(parseWorkspaceSettingsSection('legal')).toBe('general');
    expect(workspaceSettingsAnchor('security')).toBe('general-sign-in');
    expect(workspaceSettingsAnchor('legal')).toBe('general-compliance');
    expect(workspaceSettingsAnchor('general')).toBeNull();
    expect(workspaceSettingsAnchor('toString')).toBeNull();
  });

  test('path is /workspaces/<id>/settings[/<page>], the page that hosts the section', () => {
    const id = '0b6e4c1a-7f2d-4a8e-9c3b-1d2e3f4a5b6c';
    expect(workspaceSettingsPath(id)).toBe(`/workspaces/${id}/settings`);
    expect(workspaceSettingsPath(id, 'api-keys')).toBe(`/workspaces/${id}/settings/keys`);
    expect(workspaceSettingsPath(id, 'connectors')).toBe(`/workspaces/${id}/settings/connectors`);
    expect(workspaceSettingsPath(id, 'groups')).toBe(`/workspaces/${id}/settings/people?tab=groups`);
    expect(workspaceSettingsPath(id, 'danger-zone')).toBe(`/workspaces/${id}/settings/general#general-danger-zone`);
  });

  test('a query joins the page address; the id is encoded', () => {
    expect(workspaceSettingsPath('a b/2', 'connectors', { scope: 'channels', teams: 'published' })).toBe(
      '/workspaces/a%20b%2F2/settings/connectors?scope=channels&teams=published',
    );
    expect(workspaceSettingsPath('p1', 'usage', { from: 'x' })).toBe('/workspaces/p1/settings/billing?from=x&tab=usage');
  });
});
