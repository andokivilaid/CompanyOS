import { describe, expect, test } from 'bun:test';
import { residentialProxyBillingRuns } from './residential-proxy-billing';

const on = { KORTIX_BILLING_INTERNAL_ENABLED: true, PLATINUM_API_KEY: 'pt_test', PLATINUM_API_URL: 'https://platinum.example.test', KORTIX_PLATINUM_RESIDENTIAL_PROXY: false };

describe('residentialProxyBillingRuns: managed-proxy bytes and CAPTCHA solves are charged wherever something can spend them', () => {
  test('browsers exist (Platinum configured): on, even with the sandbox residential proxy off', () => {
    expect(residentialProxyBillingRuns(on)).toBe(true);
  });
  test('sandboxes with the residential proxy on: on', () => {
    expect(residentialProxyBillingRuns({ ...on, PLATINUM_API_URL: '', KORTIX_PLATINUM_RESIDENTIAL_PROXY: true })).toBe(true);
  });
  test('billing off (self-host on its own Platinum key): off, so no proxy byte or CAPTCHA solve is charged', () => {
    expect(residentialProxyBillingRuns({ ...on, KORTIX_BILLING_INTERNAL_ENABLED: false })).toBe(false);
  });
  test('no Platinum key: off', () => {
    expect(residentialProxyBillingRuns({ ...on, PLATINUM_API_KEY: '' })).toBe(false);
  });
});
