import { afterEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import { contextBoxFor, offerContextBox, type ContextImage } from './image-context';

const { document } = new Window();
const image: ContextImage = { name: 'chart.png', path: '/workspace/chart.png', read: async () => new Blob() };
const at = (id: string) => document.getElementById(id) as unknown as Element;
const leave: (() => void)[] = [];
const offer = (id: string, accepts = true) => {
  const box = { element: () => at(id), accepts: () => accepts, add: () => {} };
  leave.push(offerContextBox(box));
  return box;
};
afterEach(() => leave.splice(0).forEach((off) => off()));

document.body.innerHTML =
  '<main id="page"><div><p id="a"></p><form id="box-a"><i id="tile"></i></form></div><aside><p id="b"></p><form id="box-b"></form></aside></main>';

test('a picture goes to the message box of its own chat', () => {
  const a = offer('box-a');
  const b = offer('box-b');
  expect(contextBoxFor(at('a'), image)).toBe(a);
  expect(contextBoxFor(at('b'), image)).toBe(b);
});

test('no box, a box that cannot take it, or a picture already in a box: nothing is offered', () => {
  expect(contextBoxFor(at('a'), image)).toBeNull();
  offer('box-a', false);
  offer('box-b');
  expect(contextBoxFor(at('a'), image)).toBeNull();
  expect(contextBoxFor(at('tile'), image)).toBeNull();
  expect(contextBoxFor(null, image)).toBeNull();
});
