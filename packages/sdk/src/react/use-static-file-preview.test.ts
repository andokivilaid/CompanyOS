/**
 * CASA ADA 2.1.1: the static-file probe of a preview ORIGIN carries a
 * single-use preview ticket, never the session token. Only the network edges
 * are faked: the ticket mint, the origin trust check and the probe itself.
 */
import { afterAll, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create } from 'react-test-renderer';

const SESSION_TOKEN = 'session-jwt-never-in-a-url';
// A local preview origin: `p{port}-sbx1.localhost:8008`.
const SUBDOMAIN_OPTS = { sandboxId: 'sbx1', backendPort: 8008, apiBaseUrl: 'http://localhost:8008/v1' };

const mints: unknown[][] = [];
const realApiClient = await import('../core/http/api-client');
mock.module('../core/http/api-client', () => ({
  ...realApiClient,
  backendApi: {
    ...realApiClient.backendApi,
    post: async (...args: unknown[]) => {
      mints.push(args);
      return { success: true, data: { ticket: 'preview-ticket-1' } };
    },
  },
}));

mock.module('../core/session/preview-origin-trust', () => ({
  shouldAttachPreviewToken: async () => true,
}));

const probed: string[] = [];
const realProbe = await import('../core/session/preview-probe');
mock.module('../core/session/preview-probe', () => ({
  ...realProbe,
  probePreviewPort: async (url: string) => {
    probed.push(url);
    return 'reachable';
  },
}));

const realRuntimeActions = await import('./runtime-actions');
const PROXY_CONTEXT = { subdomainOpts: SUBDOMAIN_OPTS };
mock.module('./runtime-actions', () => ({
  ...realRuntimeActions,
  useActiveSandboxProxyContext: () => PROXY_CONTEXT,
}));

mock.module('./use-authenticated-preview-url', () => ({
  useAuthenticatedPreviewUrl: (url: string) => url || null,
}));

const { configureKortix } = await import('../core/http/config');
const { useStaticFilePreview } = await import('./use-static-file-preview');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterAll(() => mock.restore());

test('the probe of a preview origin carries a preview ticket, never the session token', async () => {
  configureKortix({ backendUrl: 'http://localhost:8008/v1', getToken: async () => SESSION_TOKEN });
  let preview: ReturnType<typeof useStaticFilePreview> | undefined;
  function Probe() {
    preview = useStaticFilePreview('/workspace/index.html');
    return null;
  }
  await act(async () => {
    create(React.createElement(Probe));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  expect(probed.length).toBeGreaterThan(0);
  const probe = new URL(probed[0]!);
  expect(probe.hostname).toBe('p3211-sbx1.localhost');
  expect(probe.searchParams.get('preview_ticket')).toBe('preview-ticket-1');
  expect(probe.searchParams.has('token')).toBe(false);
  expect(probed[0]).not.toContain(SESSION_TOKEN);
  expect(mints[0]?.[0]).toBe('/p/ticket');
  expect(preview?.status).toBe('ready');
});
