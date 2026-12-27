/**
 * A refusal a grant can fix (`request_access` on a 403) toasts its message
 * with one action, "Request access", which asks for exactly what the refusal
 * names. A 403 without `request_access` keeps the plain refusal toast.
 */
import { beforeEach, expect, mock, test } from 'bun:test';
import { ApiError } from '@kortix/sdk';
import { createTranslator, defaultUiMessages } from '../../i18n';

type Options = { actions?: { label: string; onClick: () => void }[]; description?: string };
const errorToast = mock((_message: string, _options?: Options) => undefined);
const successToast = mock((_message: string) => undefined);
mock.module('../../primitives/toast', () => ({ errorToast, successToast, warningToast: mock() }));
mock.module('../../lib/telemetry', () => ({ captureException: mock() }));
const { handleApiError } = await import('./error-handler');
const { configureKortix } = await import('@kortix/sdk');
const t = createTranslator({ locale: 'en', messages: defaultUiMessages, namespace: 'hardcodedUi.i18nComplete' });

const WORKSPACE = '11111111-2222-4333-8444-555555555555';
const body = (message: string, extra: Record<string, unknown> = {}) => ({ error: message, code: 'agent_not_accessible', ...extra });
const refusal = (message: string, extra: Record<string, unknown> = {}) =>
  new ApiError(message, { status: 403, code: 'agent_not_accessible', details: body(message, extra), data: body(message, extra) });

let posted: { url: string; body: unknown }[] = [];
beforeEach(() => {
  errorToast.mockClear();
  successToast.mockClear();
  posted = [];
  (globalThis as { window?: unknown }).window = { location: { pathname: `/workspaces/${WORKSPACE}/sessions/new` } };
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  globalThis.fetch = mock(async (url: unknown, opts: { body?: string } = {}) => {
    posted.push({ url: String(url), body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify({ request_id: 'r1', status: 'open' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

test('a requestable 403 offers Request access, which asks for the named resource', async () => {
  const ask = { request_access: { resource_type: 'agent', resource_id: 'reporter', level: 'use' } };
  handleApiError(refusal("You don't have access to the reporter agent.", ask), undefined, t);
  expect(errorToast).toHaveBeenCalledTimes(1);
  const [message, options] = errorToast.mock.calls[0]!;
  expect(message).toBe("You don't have access to the reporter agent.");
  expect(options?.actions?.map((action) => action.label)).toEqual(['Request access']);

  options!.actions![0]!.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(posted).toEqual([
    { url: `http://test.local/workspaces/${WORKSPACE}/grant-requests`, body: { resource_type: 'agent', resource_id: 'reporter', level: 'use' } },
  ]);
  expect(successToast.mock.calls[0]?.[0]).toBe('Requested — a person who may grant it decides');
});

test('a 403 no grant fixes keeps the plain refusal toast, with no action', () => {
  handleApiError(refusal('Only a person may do this.'), undefined, t);
  expect(errorToast).toHaveBeenCalledTimes(1);
  expect(errorToast.mock.calls[0]?.[1]?.actions).toBeUndefined();
});
