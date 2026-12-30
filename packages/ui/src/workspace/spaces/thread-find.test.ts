import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import { scrollToMatch } from './thread-find';

const page = new Window();
const before = { document: globalThis.document, getComputedStyle: globalThis.getComputedStyle };
beforeAll(() => {
  Object.assign(globalThis, { document: page.document, getComputedStyle: page.getComputedStyle.bind(page) });
});
afterAll(() => {
  Object.assign(globalThis, before);
});

test('a jump to a match moves the box that scrolls, never the one that only clips', () => {
  document.body.innerHTML = '<div id="clip" style="overflow-y:hidden"><div id="scroll" style="overflow-y:auto"><p>here</p></div></div>';
  const moved: string[] = [];
  for (const id of ['clip', 'scroll']) {
    const box = document.getElementById(id)!;
    Object.defineProperties(box, { scrollHeight: { value: 2000 }, clientHeight: { value: 500 } });
    box.scrollBy = () => void moved.push(id);
  }
  scrollToMatch(document.querySelector('p')!);
  expect(moved).toEqual(['scroll']);
});
