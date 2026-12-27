import { beforeEach, expect, mock, test } from 'bun:test';

import { configureKortix } from '../../http/config';
import { ApiError } from '../../http/api/errors';
import type { App, AppCapability } from './apps';
import {
  addAppDomain,
  getAppDomain,
  listAppDomains,
  removeAppDomain,
  verifyAppDomain,
  type AppDomain,
  type AppDomainList,
  type AppDomainStatus,
} from './apps-domains';

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2)
    ? true
    : false;

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
let responses: Array<{ status?: number; body: unknown }> = [];

beforeEach(() => {
  calls = [];
  responses = [];
  configureKortix({ backendUrl: 'http://backend.test/v1', getToken: async () => 'token' });
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawBody = init?.body;
    calls.push({ url: String(input), method: init?.method ?? 'GET', body: typeof rawBody === 'string' ? JSON.parse(rawBody) : undefined });
    const response = responses.shift() ?? { body: {} };
    if (response.status === 204) return new Response(null, { status: 204 });
    return new Response(JSON.stringify(response.body), { status: response.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

const last = () => calls.at(-1)!;
const base = 'http://backend.test/v1/workspaces/p1/apps/a1/domains';

const pending: AppDomain = {
  domain_id: 'd1',
  hostname: 'app.shop.example',
  status: 'pending',
  url: 'https://app.shop.example',
  message: 'Add the TXT record _kortix.app.shop.example, then verify.',
  dns_records: [
    { type: 'TXT', name: '_kortix.app.shop.example', value: 'kortix-verify=abc', purpose: 'ownership', done: false },
    { type: 'CNAME', name: 'app.shop.example', value: 'cname.apps.kortix.com', purpose: 'routing', done: false },
  ],
  credits_per_month: 30,
  next_charge_at: null,
  verified_at: null,
  activated_at: null,
  last_checked_at: null,
  created_at: '2026-12-05T12:00:00.000Z',
};

test('listAppDomains reads the domains with the CNAME target, price and limit', async () => {
  const list: AppDomainList = {
    available: true, reason: null, cname_target: 'cname.apps.kortix.com', credits_per_month: 30, max_domains: 5, domains: [pending],
  };
  responses.push({ body: list });
  expect(await listAppDomains('p1', 'a1')).toEqual(list);
  expect(last()).toEqual({ url: base, method: 'GET', body: undefined });
});

test('addAppDomain posts the hostname as typed and returns the pending domain', async () => {
  responses.push({ status: 201, body: pending });
  expect(await addAppDomain('p1', 'a1', 'https://App.Shop.example/')).toEqual(pending);
  expect(last()).toEqual({ url: base, method: 'POST', body: { hostname: 'https://App.Shop.example/' } });
});

test('getAppDomain and verifyAppDomain address one domain by id', async () => {
  responses.push({ body: pending }, { body: { ...pending, status: 'connecting' } });
  expect(await getAppDomain('p1', 'a1', 'd1')).toEqual(pending);
  expect(last()).toEqual({ url: `${base}/d1`, method: 'GET', body: undefined });
  expect((await verifyAppDomain('p1', 'a1', 'd1')).status).toBe('connecting');
  expect(last()).toEqual({ url: `${base}/d1/verify`, method: 'POST', body: {} });
});

test('removeAppDomain deletes the domain and resolves on 204', async () => {
  responses.push({ status: 204, body: null });
  expect(await removeAppDomain('p1', 'a1', 'd1')).toBeUndefined();
  expect(last()).toEqual({ url: `${base}/d1`, method: 'DELETE', body: undefined });
});

test("a refusal surfaces as an ApiError with the API's code and message", async () => {
  responses.push({ status: 409, body: { error: 'app.shop.example is connected to another App.', code: 'app_domain_taken' } });
  const error = await addAppDomain('p1', 'a1', 'app.shop.example').catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ApiError);
  expect((error as ApiError).status).toBe(409);
  expect((error as ApiError).code).toBe('app_domain_taken');
  expect((error as ApiError).message).toContain('another App');
});

test('ids are encoded once into the route', async () => {
  responses.push({ body: pending });
  await getAppDomain('p 1', 'a/1', 'd?1');
  expect(last().url).toBe('http://backend.test/v1/workspaces/p%201/apps/a%2F1/domains/d%3F1');
});

test('the status union and the App fields are exact', () => {
  const status: Equal<AppDomainStatus, 'pending' | 'connecting' | 'active' | 'failed'> = true;
  const capability: Equal<Extract<AppCapability, 'custom_domains'>, 'custom_domains'> = true;
  const domains: Equal<App['custom_domains'], string[] | undefined> = true;
  expect([status, capability, domains]).toEqual([true, true, true]);
});
