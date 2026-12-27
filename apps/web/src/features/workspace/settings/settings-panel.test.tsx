import { expect, mock, test } from 'bun:test';
import { createElement } from 'react';
import { act, create } from 'react-test-renderer';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
let pathname = '/workspaces/w1';
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: { location: { get pathname() { return pathname; } } },
});
const calls: string[] = [];
const router = {
  push: (href: string) => calls.push(`push ${href}`),
  replace: (href: string) => calls.push(`replace ${href}`),
};
mock.module('next/navigation', () => ({ useRouter: () => router }));
mock.module('./use-settings-shortcut', () => ({ useSettingsKeyboardShortcut: () => {} }));
const { SettingsPanel } = await import('./settings-panel');
const { useSettingsPanelStore } = await import('@kortix/ui/internal/stores/settings-panel-store');

test('an open request goes to the settings page and draws nothing', async () => {
  let root!: ReturnType<typeof create>;
  await act(async () => { root = create(createElement(SettingsPanel, { projectId: 'w1' })); });
  expect(calls).toEqual([]);
  await act(async () => { useSettingsPanelStore.getState().openSettings('chrome'); });
  pathname = '/workspaces/w1/settings/connect';
  await act(async () => { useSettingsPanelStore.getState().openSettings('appearance'); });
  expect(calls).toEqual(['push /workspaces/w1/settings/connect', 'replace /workspaces/w1/settings/appearance']);
  expect(useSettingsPanelStore.getState().open).toBe(false);
  expect(root.toJSON()).toBeNull();
  await act(async () => { root.unmount(); });
});
