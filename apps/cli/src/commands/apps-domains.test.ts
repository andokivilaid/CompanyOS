import { describe, expect, test } from 'bun:test';
import type { AppDomain, AppDomainList } from '@kortix/sdk';
import { domainRecordsText, domainTable, pickDomain, waitForDomain } from './apps-domains';

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

const domain = (hostname: string, status: AppDomain['status'], extra: Partial<AppDomain> = {}): AppDomain => ({
  domain_id: `${hostname.replaceAll('.', '-')}-0000-4000-a000-000000000000`,
  hostname,
  status,
  url: `https://${hostname}`,
  message: status === 'pending' ? `Add the TXT record _kortix.${hostname}, then verify.` : null,
  dns_records: [
    { type: 'TXT', name: `_kortix.${hostname}`, value: 'kortix-verify=0123456789abcdef0123456789abcdef', purpose: 'ownership', done: status !== 'pending' },
    { type: 'CNAME', name: hostname, value: 'cname.apps.kortix.com', purpose: 'routing', done: status === 'active' },
  ],
  credits_per_month: 30,
  next_charge_at: status === 'active' ? '2027-01-04T12:00:00.000Z' : null,
  verified_at: null,
  activated_at: null,
  last_checked_at: null,
  created_at: '2026-12-05T12:00:00.000Z',
  ...extra,
});

const list = (domains: AppDomain[], extra: Partial<AppDomainList> = {}): AppDomainList => ({
  available: true, reason: null, cname_target: 'cname.apps.kortix.com', credits_per_month: 30, max_domains: 5, domains, ...extra,
});

describe('kortix apps domains', () => {
  test('the list shows each domain, its status and what is next, then the price', () => {
    const text = strip(domainTable(list([domain('app.shop.example', 'active'), domain('www.shop.example', 'pending')])));
    expect(text).toContain('app.shop.example');
    expect(text).toContain('active');
    expect(text).toContain('Add the TXT record _kortix.www.shop.example, then verify.');
    expect(text).toContain('30 credits per 30 days');
    expect(text).toContain('2 of 5');
  });

  test('an empty list says how to add one; an unavailable deployment says why', () => {
    expect(strip(domainTable(list([])))).toContain('kortix apps domains add');
    expect(strip(domainTable(list([], { available: false, reason: 'Custom domains are not set up on this deployment.' }))))
      .toContain('Custom domains are not set up on this deployment.');
  });

  test('the records are printed with what each one does, missing ones marked, and the root-domain rule', () => {
    const text = strip(domainRecordsText(domain('shop.example', 'connecting')));
    expect(text).toMatch(/TXT\s+_kortix\.shop\.example\s+kortix-verify=0123456789abcdef0123456789abcdef\s+done/);
    expect(text).toMatch(/CNAME\s+shop\.example\s+cname\.apps\.kortix\.com\s+missing/);
    expect(text).toContain('ALIAS');
  });

  test('a domain is named by hostname, id, or id prefix; anything else is a clear error', () => {
    const domains = [domain('app.shop.example', 'active'), domain('www.shop.example', 'pending')];
    expect(pickDomain(domains, 'WWW.shop.example').hostname).toBe('www.shop.example');
    expect(pickDomain(domains, 'https://app.shop.example/').hostname).toBe('app.shop.example');
    expect(pickDomain(domains, domains[0]!.domain_id).hostname).toBe('app.shop.example');
    expect(pickDomain(domains, 'www-shop').hostname).toBe('www.shop.example');
    expect(() => pickDomain(domains, 'other.example')).toThrow('No domain "other.example"');
  });

  test('--wait checks until the domain is active or failed, or the time is up', async () => {
    const seen: string[] = [];
    const states: AppDomain['status'][] = ['pending', 'connecting', 'active'];
    let now = 0;
    const result = await waitForDomain(
      async () => domain('app.shop.example', states.shift()!),
      { seconds: 60, intervalMs: 10_000, sleep: async (ms) => { now += ms; }, now: () => now, onCheck: (checked) => seen.push(checked.status) },
    );
    expect(result.status).toBe('active');
    expect(seen).toEqual(['pending', 'connecting', 'active']);

    now = 0;
    const timedOut = await waitForDomain(async () => domain('app.shop.example', 'pending'), {
      seconds: 25, intervalMs: 10_000, sleep: async (ms) => { now += ms; }, now: () => now,
    });
    expect(timedOut.status).toBe('pending');
    // The last pause ends at the deadline, not past it.
    expect(now).toBe(25_000);
  });
});
