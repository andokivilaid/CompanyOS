import { expect, test } from 'bun:test';

import { needsYouHref } from './bot-needs-you-section';

test("an item that links an Agent's page opens it at /agent; other links keep their path", () => {
  expect(needsYouHref('p1', { href: '/bot/product-designer' })).toBe('/workspaces/p1/agent/product-designer');
  expect(needsYouHref('p1', { href: '/bot/a%20b' })).toBe('/workspaces/p1/agent/a%20b');
  expect(needsYouHref('p1', { href: '/review?item=r1' })).toBe('/workspaces/p1/review?item=r1');
  expect(needsYouHref('p1', { href: 'https://example.com' })).toBeNull();
});
