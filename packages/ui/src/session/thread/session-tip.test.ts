import { describe, expect, test } from 'bun:test';

import { TIP_QUIET_MS, tipAllowed } from '../../internal/promo/promo-store';
import { isScreenshot, LONG_TURN_MS, nextUp, tipFor } from './session-tip';

const quiet = { working: false, runningMs: 0, backupAnswered: false, screenshot: false, inDesktopApp: false };

describe('tipFor', () => {
  test('most turns call for no tip', () => {
    expect(tipFor(quiet)).toBeNull();
    expect(tipFor({ ...quiet, working: true, runningMs: LONG_TURN_MS - 1 })).toBeNull();
  });

  test('a long turn offers the phone, and nothing else while it runs', () => {
    expect(tipFor({ ...quiet, working: true, runningMs: LONG_TURN_MS, backupAnswered: true })).toBe('phone');
    expect(tipFor({ ...quiet, working: true, runningMs: 0, backupAnswered: true, screenshot: true })).toBeNull();
  });

  test('a backup model that answered comes before the screenshot', () => {
    expect(tipFor({ ...quiet, backupAnswered: true, screenshot: true })).toBe('backup');
  });

  test('a screenshot offers the desktop app, except inside it', () => {
    expect(tipFor({ ...quiet, screenshot: true })).toBe('desktop');
    expect(tipFor({ ...quiet, screenshot: true, inDesktopApp: true })).toBeNull();
  });
});

describe('nextUp', () => {
  const all = ['chrome', 'phone', 'mcp', 'computer'] as const;
  test('offers the first thing not set up yet', () => {
    expect(nextUp(all, { chrome: false, computer: false })).toBe('chrome');
    expect(nextUp(all, { chrome: true, computer: false })).toBe('phone');
    expect(nextUp(['computer'], { chrome: true, computer: false })).toBe('computer');
    expect(nextUp(['chrome', 'computer'], { chrome: true, computer: true })).toBeNull();
  });
  test('waits while it does not know, and never skips ahead', () => {
    expect(nextUp(all, { chrome: undefined, computer: false })).toBeNull();
  });
});

describe('isScreenshot', () => {
  test.each(['Screenshot 2026-12-25 at 10.15.32.png', 'Screen Shot 1.png', 'Bildschirmfoto 1.png', 'Capture d’écran 1.png', 'スクリーンショット 1.png', 'スクリーンショット 1.png'.normalize('NFD')])(
    '%s',
    (name) => expect(isScreenshot({ mime: 'image/png', name })).toBe(true),
  );
  test('any other picture or file is not one', () => {
    expect(isScreenshot({ mime: 'image/png', name: 'logo.png' })).toBe(false);
    expect(isScreenshot({ mime: 'image/png' })).toBe(false);
    expect(isScreenshot({ mime: 'application/pdf', name: 'Screenshot.pdf' })).toBe(false);
  });
});

describe('tipAllowed', () => {
  const now = Date.UTC(2026, 0, 2);
  const last = { id: 'phone' as const, sessionId: 'a', at: now - 1000 };

  test('a closed tip never returns', () => {
    expect(tipAllowed({ tips: ['phone'], lastTip: null }, 'phone', 'a', now)).toBe(false);
  });
  test('one tip a day, and the one on screen stays', () => {
    expect(tipAllowed({ tips: [], lastTip: last }, 'phone', 'a', now)).toBe(true);
    expect(tipAllowed({ tips: [], lastTip: last }, 'phone', 'b', now)).toBe(false);
    expect(tipAllowed({ tips: [], lastTip: last }, 'desktop', 'a', now)).toBe(false);
    expect(tipAllowed({ tips: [], lastTip: { ...last, at: now - TIP_QUIET_MS } }, 'desktop', 'b', now)).toBe(true);
  });
  test('a tip shown in one session never shows in another', () => {
    expect(tipAllowed({ tips: [], lastTip: { ...last, at: now - TIP_QUIET_MS } }, 'phone', 'b', now)).toBe(false);
  });
});
