import { expect, test } from 'bun:test';

import { cleanSignupSource, decodeSignupSource, encodeSignupSource, signupSourceProperties } from './signup-source';

test('keeps the known fields and drops everything else', () => {
  expect(
    cleanSignupSource({
      referrer: 'www.google.com',
      landing_path: '/stories/go-home',
      utm_source: ' google ',
      utm_medium: 'cpc',
      gclid: 'abc',
      nested: {},
    }),
  ).toEqual({ referrer: 'www.google.com', landing_path: '/stories/go-home', utm_source: 'google', utm_medium: 'cpc' });
});

test('an email address, a URL, a script or an object is never kept', () => {
  expect(
    cleanSignupSource({
      referrer: 'direct',
      utm_source: 'person@example.test',
      utm_campaign: 'person%40example.test',
      utm_medium: { a: 1 },
      landing_path: '/a?email=x',
    }),
  ).toEqual({ referrer: 'direct' });
  for (const referrer of ['https://a.test/x', 'A B', '<script>', '', 'x'.repeat(200)]) {
    expect(cleanSignupSource({ referrer })).toBeNull();
  }
});

test('nothing that names a source is null', () => {
  for (const value of [null, undefined, 'google', 3, {}, { landing_path: '/' }, { utm_medium: 'cpc' }]) {
    expect(cleanSignupSource(value)).toBeNull();
  }
});

test('signup_source is the campaign, else the referring site', () => {
  expect(signupSourceProperties({ referrer: 'direct', utm_source: 'chatgpt.com' })).toEqual({
    signup_source: 'chatgpt.com',
    signup_referrer: 'direct',
    signup_utm_source: 'chatgpt.com',
  });
  expect(signupSourceProperties({ referrer: 'www.bing.com', landing_path: '/' })).toEqual({
    signup_source: 'www.bing.com',
    signup_referrer: 'www.bing.com',
    signup_landing_path: '/',
  });
});

test('a source survives the URL, and anything malformed is null', () => {
  const source = { referrer: 'news.example.test', landing_path: '/blog/a', utm_campaign: 'Früh/jahr+?&' };
  const encoded = encodeSignupSource(source);
  expect(encoded).toMatch(/^[\w-]+$/);
  expect(decodeSignupSource(encoded)).toEqual(source);
  for (const bad of [null, '', 'not base64 !', btoa('{"referrer":'), btoa('"x"'), 'A'.repeat(2000), ['a']]) {
    expect(decodeSignupSource(bad)).toBeNull();
  }
});
