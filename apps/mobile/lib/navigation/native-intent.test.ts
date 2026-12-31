import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { redirectSystemPath } from '@/app/+native-intent';
import { takeInviteLink } from '@/lib/invites/invite-landing';
import { usePushStore } from '@/stores/push-store';

beforeEach(() => {
  usePushStore.setState({ pendingOpen: null });
  takeInviteLink();
});

afterEach(() => {
  usePushStore.setState({ pendingOpen: null });
  takeInviteLink();
});

describe('redirectSystemPath — auth callbacks and reset-password', () => {
  const authPaths = [
    'kortix://auth/callback?code=synthetic-code&state=synthetic-state',
    'kortix:///auth/callback?code=synthetic-code',
    'https://kortix.com/auth/callback?mobile_callback=1&state=synthetic-state',
    'https://www.kortix.com/auth/callback?mobile_callback=1',
    'https://staging.kortix.com/auth/callback?mobile_callback=1',
    'kortix://auth/reset-password#access_token=synthetic-token',
    'kortix:///auth/reset-password?token=synthetic-token',
    'https://kortix.com/auth/reset-password?token=synthetic-token',
    '/auth/callback?code=synthetic-code',
    '/auth/reset-password',
  ];

  test('routes to /auth/callback on cold launch (initial: true) and keeps current screen on warm launch (initial: false)', () => {
    for (const path of authPaths) {
      expect(redirectSystemPath({ path, initial: true })).toBe('/auth/callback');
      expect(redirectSystemPath({ path, initial: false })).toBeNull();
    }
  });

  test('does not hijack auth callback paths on untrusted hosts', () => {
    const untrusted = 'https://example.test/auth/callback?mobile_callback=1';
    expect(redirectSystemPath({ path: untrusted, initial: true })).toBe(untrusted);
    expect(redirectSystemPath({ path: untrusted, initial: false })).toBe(untrusted);
  });
});

describe('redirectSystemPath — share, browser-return, share-extension, and bare kortix:// links', () => {
  const rootOrStayPaths = [
    'https://kortix.com/share/abc123',
    'https://www.kortix.com/share/doc-1?ref=1',
    'https://staging.kortix.com/share/item-9#top',
    'kortix://share/abc123',
    'kortix://providers/connected',
    'kortix://connectors/done',
    'kortix://web',
    'kortix://',
    'kortix:///',
    'kortix://dataUrl=kortixShareKey#text',
  ];

  test('returns "/" on cold launch and null on warm launch', () => {
    for (const path of rootOrStayPaths) {
      expect(redirectSystemPath({ path, initial: true })).toBe('/');
      expect(redirectSystemPath({ path, initial: false })).toBeNull();
    }
  });
});

describe('redirectSystemPath — workspace and session links', () => {
  test('queues session open in push store for https session links on both initial states', () => {
    const url = 'https://kortix.com/workspaces/proj_123/sessions/sess_456';

    expect(redirectSystemPath({ path: url, initial: true })).toBe('/');
    expect(usePushStore.getState().pendingOpen).toEqual({
      projectId: 'proj_123',
      sessionId: 'sess_456',
      navigated: false,
    });

    usePushStore.setState({ pendingOpen: null });
    expect(redirectSystemPath({ path: url, initial: false })).toBeNull();
    expect(usePushStore.getState().pendingOpen).toEqual({
      projectId: 'proj_123',
      sessionId: 'sess_456',
      navigated: false,
    });
  });

  test('queues session open for kortix:// session links', () => {
    const url = 'kortix://workspaces/proj_9/sessions/sess_8/';

    expect(redirectSystemPath({ path: url, initial: false })).toBeNull();
    expect(usePushStore.getState().pendingOpen).toEqual({
      projectId: 'proj_9',
      sessionId: 'sess_8',
      navigated: false,
    });
  });

  test('keeps screen on non-session Kortix workspace web links without queuing a session open', () => {
    const url = 'https://kortix.com/workspaces/proj_123/settings';

    expect(redirectSystemPath({ path: url, initial: true })).toBe('/');
    expect(redirectSystemPath({ path: url, initial: false })).toBeNull();
    expect(usePushStore.getState().pendingOpen).toBeNull();
  });
});

describe('redirectSystemPath — invite links', () => {
  const inviteId = '11111111-2222-3333-4444-555555555555';

  test('preserves invite route path and remembers invite id for kortix:// and https:// links', () => {
    const schemeUrl = `kortix://invites/${inviteId}`;
    expect(redirectSystemPath({ path: schemeUrl, initial: true })).toBe(schemeUrl);
    expect(takeInviteLink()).toBe(inviteId);

    const webUrl = `https://kortix.com/invites/${inviteId.toUpperCase()}`;
    expect(redirectSystemPath({ path: webUrl, initial: false })).toBe(webUrl);
    expect(takeInviteLink()).toBe(inviteId);
  });
});

describe('redirectSystemPath — malformed URLs and unknown routes', () => {
  const malformedAndUnknown = [
    '',
    '   ',
    '://missing-scheme',
    'https://[::1',
    'kortix://workspaces/%E0%A4%A/sessions/bad',
    'not a url at all',
    '/projects/proj_1',
    'https://example.test/workspaces/proj_1/sessions/sess_1',
  ];

  test('never throws and returns path unchanged for both initial: true and initial: false', () => {
    for (const path of malformedAndUnknown) {
      expect(() => redirectSystemPath({ path, initial: true })).not.toThrow();
      expect(() => redirectSystemPath({ path, initial: false })).not.toThrow();
      expect(redirectSystemPath({ path, initial: true })).toBe(path);
      expect(redirectSystemPath({ path, initial: false })).toBe(path);
    }
    expect(usePushStore.getState().pendingOpen).toBeNull();
    expect(takeInviteLink()).toBeNull();
  });
});
