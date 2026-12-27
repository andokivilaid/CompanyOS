import { expect, test } from 'bun:test';

import { reviewFileLabel } from './review-file-label';

test('an output is called by its title, its name, or the folder of a page', () => {
  expect(reviewFileLabel({ path: 'site-2/index.html', title: 'Bakery website' })).toBe('Bakery website');
  expect(reviewFileLabel({ path: 'site-2/index.html' })).toBe('site-2');
  expect(reviewFileLabel({ path: 'index.html' })).toBe('index.html');
  expect(reviewFileLabel({ path: 'docs/Price-List.pdf' })).toBe('Price-List.pdf');
});
