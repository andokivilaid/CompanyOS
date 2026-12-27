/**
 * Publishing the rail it already holds changes nothing (KRTX-5749).
 *
 * Workspace settings publishes its rail from an effect that runs again after
 * every tab switch, each time with a freshly built object. Every new object
 * re-rendered the whole settings sidebar (~230 components), twice per switch,
 * with nothing on screen to change.
 */
import { afterEach, expect, test } from 'bun:test';
import { GearIcon, KeyIcon } from '@phosphor-icons/react';

import { useWorkspaceSettingsRailStore, type WorkspaceSettingsRail } from './workspace-settings-rail-store';

const generalRow = { key: 'general', href: '/workspaces/project-a/admin/general', label: 'General', icon: GearIcon, linkOut: false };
const apiKeysRow = { key: 'api-keys', href: '/workspaces/project-a/admin/api-keys', label: 'API keys', icon: KeyIcon, linkOut: false };

/** A freshly built rail each call, as the publishers' effects build one. */
function rail(overrides: Partial<WorkspaceSettingsRail> = {}): WorkspaceSettingsRail {
  return {
    projectId: 'project-a',
    groups: [{ id: 'workspace', label: 'Workspace', rows: [{ ...generalRow }, { ...apiKeysRow }] }],
    footer: null,
    active: 'general',
    ...overrides,
  };
}

let notified = 0;
const unsubscribe = useWorkspaceSettingsRailStore.subscribe(() => {
  notified++;
});

afterEach(() => {
  useWorkspaceSettingsRailStore.setState({ rail: null });
  notified = 0;
});

test('an equal rail, built again, keeps the stored rail and notifies nobody', () => {
  const { setRail } = useWorkspaceSettingsRailStore.getState();
  setRail(rail());
  const stored = useWorkspaceSettingsRailStore.getState().rail;
  setRail(rail());
  setRail(rail());
  expect(notified).toBe(1);
  expect(useWorkspaceSettingsRailStore.getState().rail).toBe(stored);
});

test('a new active section, label, row or project replaces the rail', () => {
  const { setRail } = useWorkspaceSettingsRailStore.getState();
  setRail(rail());
  setRail(rail({ active: 'api-keys' }));
  expect(useWorkspaceSettingsRailStore.getState().rail?.active).toBe('api-keys');
  setRail(rail({ active: 'api-keys', groups: [{ id: 'workspace', label: 'Settings', rows: [generalRow, apiKeysRow] }] }));
  setRail(rail({ active: 'api-keys', groups: [{ id: 'workspace', label: 'Settings', rows: [generalRow] }] }));
  setRail(rail({ projectId: 'project-b', active: 'api-keys', groups: [{ id: 'workspace', label: 'Settings', rows: [generalRow] }] }));
  expect(notified).toBe(5);
  expect(useWorkspaceSettingsRailStore.getState().rail?.projectId).toBe('project-b');
});

test('an empty rail after the access probe fails still replaces a full one', () => {
  const { setRail } = useWorkspaceSettingsRailStore.getState();
  setRail(rail());
  setRail({ projectId: 'project-a', groups: [], footer: null, active: undefined });
  expect(useWorkspaceSettingsRailStore.getState().rail?.groups).toEqual([]);
  expect(notified).toBe(2);
});

process.on('exit', unsubscribe);
