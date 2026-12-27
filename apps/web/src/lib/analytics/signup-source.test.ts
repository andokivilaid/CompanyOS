import { expect, test } from 'bun:test';

import { signupSourceOf } from './signup-source';

const at = (referrer: string, path: string) => signupSourceOf({ referrer, url: `https://kortix.com${path}` }, 'kortix.com');

test('a referring site and a campaign name the source', () => {
  expect(at('https://www.google.com/', '/')).toEqual({ referrer: 'www.google.com', landing_path: '/' });
  expect(at('', '/?utm_source=chatgpt.com')).toEqual({ referrer: 'direct', landing_path: '/', utm_source: 'chatgpt.com' });
  expect(at('', '/pricing')).toEqual({ referrer: 'direct', landing_path: '/pricing' });
  // An in-app browser names the app that opened it.
  expect(at('android-app://com.google.android.gm/', '/')).toEqual({ referrer: 'com.google.android.gm', landing_path: '/' });
});

test('an ad click without tags is a paid click, and its id is never kept', () => {
  const source = at('https://www.google.com/', '/stories/go-home?gclid=SECRET');
  expect(source).toMatchObject({ utm_source: 'google', utm_medium: 'cpc', landing_path: '/stories/go-home' });
  expect(JSON.stringify(source)).not.toContain('SECRET');
});

test('our own pages, Google sign-in and Stripe are never the source', () => {
  for (const referrer of [
    'https://kortix.com/',
    'https://www.kortix.com/',
    'https://accounts.google.com/',
    'https://accounts.google.de/',
    'https://pay.kortix.com/c/x',
    'https://checkout.stripe.com/',
  ]) {
    expect(at(referrer, '/auth')).toBeNull();
  }
});

test('a full load from our own page keeps that page’s campaign', () => {
  expect(at('https://kortix.com/blog/a?utm_source=x&utm_campaign=launch', '/auth')).toEqual({
    landing_path: '/blog/a',
    utm_source: 'x',
    utm_campaign: 'launch',
  });
});

test('a path of a signed-in page is reduced to its route', () => {
  expect(at('', '/workspaces/0f4b2c1e-synthetic/sessions/abc')?.landing_path).toBe('/workspaces/:id/sessions/:id');
});
