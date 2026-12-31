import { expect, mock, test } from 'bun:test';
import type { ReactElement, ReactNode } from 'react';

mock.module('react-native', () => ({ Text: 'Text' }));
const { literalChildren } = await import('./literal-text');

/** The runs the font sees: a nested `Text` is one, and strings between two of them are one. */
const runs = (value: ReactNode): string[] =>
  (Array.isArray(value) ? value : [value]).map((child: ReactNode) =>
    typeof child === 'string' ? child : (child as ReactElement<{ children: string }>).props.children
  );

test('the first character of every pair the font joins is a text of its own, and the words stay the same', () => {
  expect(runs(literalChildren('step (5) of'))).toEqual(['step ', '(', '5) of']);
  expect(runs(literalChildren('a -> b'))).toEqual(['a ', '-', '> b']);
  for (const text of ['(1)(9)', '(C) (R) (P)', '<-- a --> b', '<– –> <— —>', '1 << 2 <<< 3']) {
    const pieces = runs(literalChildren(text));
    expect(pieces.join('')).toBe(text);
    for (const piece of pieces) expect(piece).not.toMatch(/\([1-9CRP]\)|<[-–—<]|[-–—]>/);
  }
});

test('text without a pair is left as it is', () => {
  for (const text of ['plain (10) (a) - > x', '', 'a < b > c']) expect(literalChildren(text)).toBe(text);
  const children = ['a', 1, null];
  expect(literalChildren(children)).toBe(children);
});

test('the other children keep their place', () => {
  const [first, second, third] = literalChildren(['(1)', 7, 'b']) as ReactNode[];
  expect(runs(first)).toEqual(['', '(', '1)']);
  expect([second, third]).toEqual([7, 'b']);
});
