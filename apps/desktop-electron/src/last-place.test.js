const { expect, test } = require('bun:test');
const { placeAfter, startUrl } = require('./last-place');

const APP = 'https://kortix.com';
const HOME = `${APP}/`;

test('a workspace page is kept without its query', () => {
  expect(placeAfter(`${APP}/workspaces/p1/agents/nova?token=x#y`, APP)).toEqual({ origin: APP, path: '/workspaces/p1/agents/nova' });
});

test('signing out forgets the page; other pages keep it', () => {
  expect(placeAfter(`${APP}/auth`, APP)).toBeNull();
  for (const url of [`${APP}/`, `${APP}/workspaces/new`, `${APP}/workspaces/start`, 'https://checkout.stripe.com/x', 'nope']) {
    expect(placeAfter(url, APP)).toBeUndefined();
  }
});

test('the window starts on the saved page of the same instance only', () => {
  const place = { origin: APP, path: '/workspaces/p1/sessions/s1' };
  expect(startUrl(place, APP, HOME)).toBe(`${APP}/workspaces/p1/sessions/s1`);
  expect(startUrl(place, 'https://self.example', 'https://self.example/')).toBe('https://self.example/');
  expect(startUrl(null, APP, HOME)).toBe(HOME);
  expect(startUrl({ origin: APP, path: '//evil.test' }, APP, HOME)).toBe(HOME);
});
