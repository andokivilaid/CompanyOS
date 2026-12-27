import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { QueryClient, type FetchQueryOptions } from '@tanstack/react-query';
import type { ProviderListResponse } from './keys';
import * as realAbort from '../../core/http/abort';
import { ApiError } from '../../core/http/api/errors';
import { configureKortix } from '../../core/http/config';

// KRTX-5451: a failing `/model-picker` must settle fast, so the picker can offer
// a retry instead of a spinner that only a hard refresh ends. A real
// QueryClient with the web app's default query retry (`apps/web/src/lib/
// query-retry.ts`: a 429 or a transient failure 3 times, no other 4xx) and the
// real REST client; only the network and the REST client's retry wait are fake.

function webAppRetry(failures: number, error: unknown): boolean {
  const status = error instanceof ApiError ? error.status : undefined;
  if (status !== undefined && status >= 400 && status < 500 && status !== 429) return false;
  return failures < 3;
}

const client = new QueryClient({
  defaultOptions: { queries: { retry: webAppRetry, retryDelay: 0 } },
});

type GatewayQuery = FetchQueryOptions<ProviderListResponse> & { queryKey: readonly unknown[] };

let gateway: GatewayQuery | undefined;
mock.module('@tanstack/react-query', () => ({
  QueryClient,
  useQueryClient: () => client,
  useQuery: (config: GatewayQuery) => {
    if (config.queryKey[0] === 'project-providers') gateway = config;
    return config;
  },
}));
// The REST client waits 250 ms, then 500 ms, between its transient retries.
const abort = { ...realAbort };
mock.module('../../core/http/abort', () => ({ ...abort, abortableDelay: async () => {} }));
mock.module('../route-project', () => ({ useKortixRouteWorkspaceId: () => 'P1' }));
mock.module('./keys', () => ({
  useRuntimeReady: () => true,
  runtimeKeys: { providers: () => ['runtime', 'providers'] },
}));

const { useRuntimeProviders } = await import('./providers');

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

const originalFetch = globalThis.fetch;
let pickerRequests = 0;
/** The HTTP status `/model-picker` answers with; `null` = the request never connects. */
let pickerStatus: number | null = 503;

beforeEach(() => {
  client.clear();
  pickerRequests = 0;
  const picker = async () => {
    pickerRequests += 1;
    if (pickerStatus === null) throw new TypeError('fetch failed');
    const body =
      pickerStatus === 200
        ? { models: { 'glm-5.3-flash': { name: 'GLM 5.3 Flash' } } }
        : { detail: 'unavailable' };
    return new Response(JSON.stringify(body), {
      status: pickerStatus,
      headers: { 'content-type': 'application/json' },
    });
  };
  globalThis.fetch = Object.assign(picker, { preconnect: originalFetch.preconnect });
});

function gatewayQuery(): GatewayQuery {
  useRuntimeProviders();
  if (!gateway) throw new Error('useRuntimeProviders built no gateway query');
  return gateway;
}

describe('useRuntimeProviders gateway catalog recovery', () => {
  test('a failing catalog settles after the 3 attempts of the REST client', async () => {
    pickerStatus = 503;

    await expect(client.fetchQuery(gatewayQuery())).rejects.toThrow();

    expect(pickerRequests).toBe(3);
  });

  test('a transport failure settles after the 3 attempts of the REST client', async () => {
    pickerStatus = null;

    await expect(client.fetchQuery(gatewayQuery())).rejects.toThrow();

    expect(pickerRequests).toBe(3);
  });

  // A 4xx is final for this request: a dead token (401), a denial (403), a
  // missing route (404), a bad request (400) or a rate limit (429). Retrying
  // replays the failure and logs a warn line on the API per attempt.
  for (const status of [400, 401, 403, 404, 429]) {
    test(`a ${status} is final after one request`, async () => {
      pickerStatus = status;

      await expect(client.fetchQuery(gatewayQuery())).rejects.toThrow();

      expect(pickerRequests).toBe(1);
    });
  }

  test('a retry after the failure loads the catalog without a page reload', async () => {
    pickerStatus = 503;
    const query = gatewayQuery();
    await expect(client.fetchQuery(query)).rejects.toThrow();

    pickerStatus = 200;
    const providers = await client.fetchQuery(query);

    expect(Object.keys(providers.all[0]?.models ?? {})).toEqual(['glm-5.3-flash']);
  });
});
