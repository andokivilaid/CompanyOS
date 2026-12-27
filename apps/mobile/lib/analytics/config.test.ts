import { describe, expect, test } from 'bun:test';

import {
  authKindOf,
  authMethodOf,
  isAllowedEvent,
  POSTHOG_PROJECT_KEY,
  posthogProjectFor,
  screenNameOf,
  SIGNUP_WINDOW_MS,
} from './config';

describe('posthogProjectFor: only a Kortix cloud release build reports', () => {
  test('a release build on api.kortix.com reports to the Kortix project as production', () => {
    expect(posthogProjectFor({ backendUrl: 'https://api.kortix.com/v1', dev: false })).toEqual({
      key: POSTHOG_PROJECT_KEY,
      host: 'https://eu.i.posthog.com',
      environment: 'production',
    });
  });

  test('dev, staging, a self-hosted instance and a LAN API send nothing', () => {
    for (const backendUrl of [
      'https://dev-api.kortix.com/v1',
      'https://staging-api.kortix.com/v1',
      'https://kortix.example.com/v1',
      'http://192.168.1.20:8008/v1',
      'https://api.kortix.com.evil.test/v1',
      'not a url',
    ]) {
      expect(posthogProjectFor({ backendUrl, dev: false })).toBeNull();
    }
  });

  test('a Metro dev build sends nothing, even against the production API', () => {
    expect(posthogProjectFor({ backendUrl: 'https://api.kortix.com/v1', dev: true })).toBeNull();
  });

  test('a local key enables a dev build as `local`, and never a release build', () => {
    const local = { backendUrl: 'http://localhost:8008/v1', localKey: 'phc_mine', localHost: 'http://127.0.0.1:9999' };
    expect(posthogProjectFor({ ...local, dev: true })).toEqual({
      key: 'phc_mine',
      host: 'http://127.0.0.1:9999',
      environment: 'local',
    });
    expect(posthogProjectFor({ ...local, backendUrl: 'https://api.kortix.com/v1', dev: false })).toBeNull();
  });
});

describe('screenNameOf: the route file, never an id', () => {
  test.each([
    [[], '/'],
    [['index'], '/'],
    [['auth'], '/auth'],
    [['auth', 'email'], '/auth/email'],
    [['projects', '[id]', 'sessions'], '/projects/:id/sessions'],
    [['projects', '[id]'], '/projects/:id'],
    [['(settings)', 'language'], '/language'],
    [['invites', '[id]'], '/invites/:id'],
    [['files', '[...path]'], '/files/:id'],
    // A segment that is not a plain file name never passes through.
    [['projects', 'Acme Corp'], '/projects/:id'],
  ])('%j → %s', (segments, name) => {
    expect(screenNameOf(segments)).toBe(name);
  });
});

describe('events: a closed list', () => {
  test('our events and the SDK screen and identity events pass', () => {
    for (const event of ['app_opened', 'auth_completed', 'auth_rejected', '$screen', '$identify', '$set']) {
      expect(isAllowedEvent(event)).toBe(true);
    }
  });

  test('anything else is dropped', () => {
    for (const event of ['Application Installed', '$autocapture', '$exception', '$feature_flag_called', 'prompt_sent']) {
      expect(isAllowedEvent(event)).toBe(false);
    }
  });
});

describe('sign-in method and kind', () => {
  test('methods are our kinds', () => {
    expect(authMethodOf('apple')).toBe('apple');
    expect(authMethodOf('Google')).toBe('google');
    expect(authMethodOf('sso:3f2a')).toBe('sso');
    expect(authMethodOf('email')).toBe('email');
    expect(authMethodOf('azure')).toBe('other');
    expect(authMethodOf(undefined)).toBe('other');
  });

  test('an account younger than the window is a sign-up', () => {
    const now = Date.parse('2026-11-30T12:00:00Z');
    expect(authKindOf(new Date(now - 60_000).toISOString(), now)).toBe('signup');
    expect(authKindOf(new Date(now - SIGNUP_WINDOW_MS - 1).toISOString(), now)).toBe('login');
    expect(authKindOf(undefined, now)).toBe('login');
  });
});
