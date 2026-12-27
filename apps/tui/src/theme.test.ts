import { afterEach, expect, test } from 'bun:test';

import { applyTerminalThemeMode, resolveThemeName, theme, themeFor, themeFromEnvironment } from './theme.ts';

const original = { ...theme };
afterEach(() => {
  Object.assign(theme, original);
});

test('KORTIX_TUI_THEME or COLORFGBG decides; otherwise the terminal is asked', () => {
  expect(themeFromEnvironment({ KORTIX_TUI_THEME: 'light' })).toBe(true);
  expect(themeFromEnvironment({ COLORFGBG: '0;15' })).toBe(true);
  expect(themeFromEnvironment({})).toBe(false);
  expect(resolveThemeName({ COLORFGBG: '0;15' })).toBe('light');
});

test("the terminal's answer switches the colors in place; no answer keeps them", () => {
  applyTerminalThemeMode(null);
  expect(theme).toEqual(original);
  applyTerminalThemeMode('light');
  expect(theme).toEqual(themeFor('light'));
  applyTerminalThemeMode('dark');
  expect(theme).toEqual(themeFor('dark'));
});
