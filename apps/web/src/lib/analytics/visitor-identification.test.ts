import { describe, expect, test } from 'bun:test';

import {
  leadfeederScriptUrl,
  leadfeederStep,
  visitorIdentificationMayLoad,
} from './visitor-identification';

const GRANTED = 'cookieyes-consent=' + encodeURIComponent('consentid:x,consent:yes,action:yes,necessary:yes,analytics:yes,advertisement:yes');
const DENIED = 'cookieyes-consent=' + encodeURIComponent('consentid:x,consent:no,action:yes,necessary:yes,analytics:no,advertisement:no');
// A US visitor before answering: the region default writes the grant without an action.
const US_DEFAULT = 'cookieyes-consent=' + encodeURIComponent('consentid:x,consent:yes,action:,necessary:yes,analytics:yes,advertisement:yes');
// Elsewhere before answering: no grant, no action.
const UNANSWERED = 'cookieyes-consent=' + encodeURIComponent('consentid:x,consent:no,action:,necessary:yes,analytics:no,advertisement:no');

const base = { hostname: 'kortix.com', desktop: false, cookie: GRANTED, localOptIn: false };

describe('visitorIdentificationMayLoad', () => {
  test('kortix.com loads it once advertising is granted, by the visitor or by the US default', () => {
    expect(visitorIdentificationMayLoad(base)).toBe(true);
    expect(visitorIdentificationMayLoad({ ...base, hostname: 'www.kortix.com' })).toBe(true);
    expect(visitorIdentificationMayLoad({ ...base, cookie: US_DEFAULT })).toBe(true);
  });

  test('no grant, no script: rejected, unanswered, or no banner cookie yet', () => {
    expect(visitorIdentificationMayLoad({ ...base, cookie: DENIED })).toBe(false);
    expect(visitorIdentificationMayLoad({ ...base, cookie: UNANSWERED })).toBe(false);
    expect(visitorIdentificationMayLoad({ ...base, cookie: '' })).toBe(false);
  });

  test('never in the desktop app', () => {
    expect(visitorIdentificationMayLoad({ ...base, desktop: true })).toBe(false);
  });

  test('never on dev, staging, previews, self-hosted or white-label hosts', () => {
    for (const hostname of ['dev.kortix.com', 'staging.kortix.com', 'preview.kortix.com', 'kortix.example.com', 'app.customer.test']) {
      expect(visitorIdentificationMayLoad({ ...base, hostname })).toBe(false);
    }
  });

  test('a local run loads it only with the opt-in', () => {
    expect(visitorIdentificationMayLoad({ ...base, hostname: 'localhost' })).toBe(false);
    expect(visitorIdentificationMayLoad({ ...base, hostname: 'localhost', localOptIn: true })).toBe(true);
    expect(visitorIdentificationMayLoad({ ...base, hostname: 'visitors.localhost', localOptIn: true })).toBe(true);
    // The opt-in never widens a deployed host.
    expect(visitorIdentificationMayLoad({ ...base, hostname: 'dev.kortix.com', localOptIn: true })).toBe(false);
  });
});

describe('Leadfeeder', () => {
  test('the script URL is the one from the tracker snippet', () => {
    expect(leadfeederScriptUrl('a1b2c3d4e5f6')).toBe('https://sc.lfeeder.com/lftracker_v1_a1b2c3d4e5f6.js');
  });

  const OPTED_OUT = `${GRANTED}; ldfdr_opt_out=1`;

  test('leaving the marketing pages or losing consent stops every send', () => {
    expect(leadfeederStep({ wanted: false, cookie: GRANTED })).toBe('opt-out');
    expect(leadfeederStep({ wanted: false, cookie: OPTED_OUT })).toBe('opt-out');
  });

  test('a visit opted out earlier resumes, and the current page is counted', () => {
    expect(leadfeederStep({ wanted: true, cookie: OPTED_OUT })).toBe('resume');
    expect(leadfeederStep({ wanted: true, cookie: 'ldfdr_opt_out=1' })).toBe('resume');
  });

  test('a visit that was never opted out needs nothing: the script counts the page itself', () => {
    expect(leadfeederStep({ wanted: true, cookie: GRANTED })).toBe('none');
    expect(leadfeederStep({ wanted: true, cookie: '' })).toBe('none');
    // Another cookie whose name only ends the same is not the opt-out.
    expect(leadfeederStep({ wanted: true, cookie: 'x_ldfdr_opt_out=1' })).toBe('none');
    expect(leadfeederStep({ wanted: true, cookie: 'ldfdr_opt_out=0' })).toBe('none');
  });
});
