import { expect, test } from 'bun:test';

import { resolveUrlToggle, urlToggleKey } from './url-toggle';

test('the key is namespaced', () => {
  expect(urlToggleKey('agent_switcher')).toBe('kortix:agent_switcher');
});

test('?name=1 turns the toggle on and remembers it once', () => {
  expect(resolveUrlToggle('1', null)).toEqual({ on: true, write: '1' });
  expect(resolveUrlToggle('true', null)).toEqual({ on: true, write: '1' });
  expect(resolveUrlToggle('1', '1')).toEqual({ on: true, write: undefined });
});

test('?name=0 turns the toggle off and forgets it', () => {
  expect(resolveUrlToggle('0', '1')).toEqual({ on: false, write: null });
  expect(resolveUrlToggle('off', '1')).toEqual({ on: false, write: null });
  expect(resolveUrlToggle('0', null)).toEqual({ on: false, write: undefined });
});

test('without the param the remembered value applies', () => {
  expect(resolveUrlToggle(null, '1')).toEqual({ on: true, write: undefined });
  expect(resolveUrlToggle(null, null)).toEqual({ on: false, write: undefined });
  expect(resolveUrlToggle(undefined, 'junk')).toEqual({ on: false, write: undefined });
});

test('an unknown param value is ignored', () => {
  expect(resolveUrlToggle('maybe', '1')).toEqual({ on: true, write: undefined });
  expect(resolveUrlToggle('', null)).toEqual({ on: false, write: undefined });
});
