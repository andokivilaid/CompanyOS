import { describe, expect, test } from 'bun:test';

import {
  markLaunchedFromNotification,
  reloadScreenImageOption,
  resetLaunchedFromNotificationForTest,
  shouldInstallAtLaunch,
  shouldPromptPlayUpdate,
  wasLaunchedFromNotification,
} from './launch-update';

describe('shouldInstallAtLaunch', () => {
  const found = {
    enabled: true,
    updateFound: true,
    splashHidden: false,
    restartCount: 0,
    openedFromOutside: false,
  };

  test('installs an update found while the splash is up', () => {
    expect(shouldInstallAtLaunch(found)).toBe(true);
  });

  test.each([
    ['updates are off', { enabled: false }],
    ['nothing was found', { updateFound: false }],
    ['the first screen is already on', { splashHidden: true }],
    ['this launch already restarted once', { restartCount: 1 }],
    ['a link or notification opened the app', { openedFromOutside: true }],
  ])('leaves the launch alone when %s', (_name, change) => {
    expect(shouldInstallAtLaunch({ ...found, ...change })).toBe(false);
  });
});

describe('cold-start notification launch tracking', () => {
  test('remembers that the launch came from a notification tap', () => {
    resetLaunchedFromNotificationForTest();
    expect(wasLaunchedFromNotification()).toBe(false);
    markLaunchedFromNotification();
    expect(wasLaunchedFromNotification()).toBe(true);
    resetLaunchedFromNotificationForTest();
  });
});

describe('reloadScreenImageOption', () => {
  test('omits scheme-less Android drawable names so expo-updates does not trigger spinner fallback', () => {
    expect(reloadScreenImageOption('android', 'assets_images_splash', 80)).toBeUndefined();
    expect(reloadScreenImageOption('android', undefined, 80)).toBeUndefined();
    expect(reloadScreenImageOption('android', 'file:///splash.png', 80)).toEqual({
      url: 'file:///splash.png',
      width: 80,
      height: 80,
      scale: 1,
    });
    expect(reloadScreenImageOption('android', 'https://cdn.example.test/splash.png', 80)).toEqual({
      url: 'https://cdn.example.test/splash.png',
      width: 80,
      height: 80,
      scale: 1,
    });
    expect(reloadScreenImageOption('ios', 'assets_images_splash', 80)).toEqual({
      url: 'assets_images_splash',
      width: 80,
      height: 80,
      scale: 1,
    });
  });
});

describe('shouldPromptPlayUpdate', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const info = { available: true, versionCode: 42 };

  test('asks once per version, and again after a week', () => {
    expect(shouldPromptPlayUpdate(info, null, 0)).toBe(true);
    expect(shouldPromptPlayUpdate(info, { versionCode: 42, at: 0 }, 6 * DAY)).toBe(false);
    expect(shouldPromptPlayUpdate(info, { versionCode: 42, at: 0 }, 7 * DAY)).toBe(true);
    expect(shouldPromptPlayUpdate(info, { versionCode: 41, at: 0 }, DAY)).toBe(true);
  });

  test('never asks when Play has nothing', () => {
    expect(shouldPromptPlayUpdate({ available: false, versionCode: 42 }, null, 0)).toBe(false);
  });
});
