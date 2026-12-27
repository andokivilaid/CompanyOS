import { describe, expect, test } from 'bun:test';

import { SETTINGS_TABS } from '@kortix/ui/customize/settings/settings-tabs';

import { settingsDoor, withIncoming } from './settings-door-href';

const base = { rememberedId: 'w2', workspaceIds: ['w1', 'w2'], accountId: 'acc' };
const go = (segment: string | undefined, over = {}) => {
  const decision = settingsDoor({ segment, ...base, ...over });
  return decision.kind === 'go' ? decision.href : decision;
};

describe('settingsDoor', () => {
  test('every personal tab opens on the settings page of the last workspace', () => {
    for (const tab of SETTINGS_TABS) expect(go(tab), tab).toStartWith('/workspaces/w2/settings/');
    expect(go('chrome')).toBe('/workspaces/w2/settings/connect');
    expect(go('sessions')).toBe('/workspaces/w2/settings/notifications');
  });

  test("security is the person's two-factor page, never the workspace's Security", () => {
    expect(go('security')).toBe('/workspaces/w2/settings/account?tab=security');
  });

  test('no segment and an unknown one open Account', () => {
    expect(go(undefined)).toBe('/workspaces/w2/settings/account');
    expect(go('unknown')).toBe('/workspaces/w2/settings/account');
    expect(go('constructor')).toBe('/workspaces/w2/settings/account');
  });

  test('a remembered workspace the person cannot open is ignored', () => {
    expect(go('profile', { rememberedId: 'gone' })).toBe('/workspaces/w1/settings/account');
    expect(go('profile', { rememberedId: null })).toBe('/workspaces/w1/settings/account');
  });

  test("a workspace's own page never guesses between several workspaces", () => {
    expect(go('secrets')).toBe('/workspaces/w2/settings/secrets');
    expect(go('secrets', { rememberedId: null })).toBe('/workspaces');
    expect(go('secrets', { rememberedId: null, workspaceIds: ['w1'] })).toBe('/workspaces/w1/settings/secrets');
    expect(go('computers')).toBe('/workspaces/w2/settings/connectors');
    expect(go('computer', { rememberedId: null })).toEqual({ kind: 'choose-computer' });
  });

  test('account sections go through the account router', () => {
    expect(go('billing')).toBe('/workspaces?accountId=acc&accountTab=billing');
    expect(go('billing', { accountId: undefined })).toBe('/workspaces');
  });

  test('with no workspace, profile and security stay reachable; the rest go to the chooser', () => {
    const none = { rememberedId: null, workspaceIds: [] };
    expect(go(undefined, none)).toEqual({ kind: 'account', tab: 'profile' });
    expect(go('profile', none)).toEqual({ kind: 'account', tab: 'profile' });
    expect(go('security', none)).toEqual({ kind: 'account', tab: 'security' });
    expect(go('chrome', none)).toBe('/workspaces');
  });
});

test('withIncoming keeps the query and the anchor the link came with', () => {
  expect(withIncoming('/w/settings/account?tab=security', '?tab=x&notification=n1', '#devices')).toBe(
    '/w/settings/account?tab=security&notification=n1#devices',
  );
  expect(withIncoming('/w/settings/appearance#preferences-language', '', '#x')).toBe(
    '/w/settings/appearance#preferences-language',
  );
});
