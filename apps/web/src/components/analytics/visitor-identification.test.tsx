/**
 * The Leadfeeder loader on a marketing page: it loads after consent, it keeps
 * a visitor's id across a layout switch, and it opts out before the URL of a
 * page outside the marketing site can reach Leadfeeder.
 */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const TRACKER = 'testtracker01';
const real = await import('@/lib/analytics/visitor-identification');
mock.module('@/lib/analytics/visitor-identification', () => ({ ...real, LEADFEEDER_TRACKER_ID: TRACKER }));
mock.module('next/navigation', () => ({ usePathname: () => '/' }));

// No network: the test plays the script's load itself.
const win = new Window({ url: 'https://kortix.com/', settings: { disableJavaScriptFileLoading: true } });
Object.assign(globalThis, { window: win, document: win.document, navigator: win.navigator, Event: win.Event });

const { VisitorIdentification } = await import('./visitor-identification');

const GRANTED = encodeURIComponent('consentid:x,consent:yes,action:yes,advertisement:yes');
const DENIED = encodeURIComponent('consentid:x,consent:no,action:yes,advertisement:no');

let calls: string[] = [];
const ldfdr = {
  optOut: () => calls.push('optOut'),
  optIn: () => calls.push('optIn'),
  pageview: () => calls.push('pageview'),
};

let root: Root;
const host = document.createElement('div');
document.body.appendChild(host);

const leadfeederScript = () => document.getElementById('leadfeeder-script');
/**
 * The script finished loading. Like the real tracker, it throws when the
 * snippet's `window.ldfdr` queue is missing, and otherwise adds its methods
 * to that queue. Then it fires `load`.
 */
const scriptLoads = () => {
  if (typeof window.ldfdr !== 'function') throw new TypeError("Cannot set properties of undefined (setting 'getTracker')");
  Object.assign(window.ldfdr, ldfdr);
  leadfeederScript()?.dispatchEvent(new Event('load'));
};
const setCookie = (cookie: string) => {
  document.cookie = cookie;
};

beforeEach(() => {
  calls = [];
  setCookie('ldfdr_opt_out=; Max-Age=0; path=/');
});

afterAll(() => {
  win.happyDOM.abort();
});

test('no consent, no script; consent loads it once, and a fresh visit needs no call', async () => {
  setCookie(`cookieyes-consent=${DENIED}; path=/`);
  root = createRoot(host);
  await act(async () => root.render(<VisitorIdentification key="marketing" />));
  expect(leadfeederScript()).toBeNull();

  setCookie(`cookieyes-consent=${GRANTED}; path=/`);
  await act(async () => {
    document.dispatchEvent(new Event('cookieyes_consent_update'));
  });
  expect(leadfeederScript()?.getAttribute('src')).toBe(`https://sc.lfeeder.com/lftracker_v1_${TRACKER}.js`);
  // The snippet's queue exists before the script runs: the real script starts only on it.
  expect(typeof window.ldfdr).toBe('function');

  scriptLoads();
  expect(calls).toEqual([]);
});

test('another marketing layout in the same commit keeps the visitor: no opt-out', async () => {
  await act(async () => root.render(<VisitorIdentification key="seo" />));
  expect(calls).toEqual([]);
  expect(document.querySelectorAll('#leadfeeder-script')).toHaveLength(1);
});

test('leaving the marketing pages opts out before the next macrotask', async () => {
  await act(async () => root.render(null));
  // The script counts a URL change in a setTimeout after pushState: the opt-out lands first.
  await Promise.resolve();
  expect(calls).toEqual(['optOut']);
});

test('back on a marketing page, an opted-out visit resumes and counts the page', async () => {
  setCookie('ldfdr_opt_out=1; path=/');
  await act(async () => root.render(<VisitorIdentification key="marketing" />));
  expect(calls).toEqual(['optIn', 'pageview']);
});

test('withdrawing consent opts out', async () => {
  setCookie(`cookieyes-consent=${DENIED}; path=/`);
  await act(async () => {
    document.dispatchEvent(new Event('cookieyes_consent_update'));
  });
  expect(calls).toEqual(['optOut']);
  await act(async () => root.unmount());
});
