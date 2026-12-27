import { afterAll, beforeEach, expect, test } from 'bun:test';
import { configureKortix, type ChangeRequest } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, create } from 'react-test-renderer';

import { ProjectFilesProvider } from '../context';
import { changeRequestKeys, useChangeRequest, useRevertChangeRequest } from './use-change-requests';

// Config Volume P1.8: Revert calls `POST …/change-requests/:crId/revert`
// through the SDK, and the request on screen refreshes to its `revert` record.
// A refusal keeps the server's message and status for the card to show.

const merged: ChangeRequest = {
  cr_id: 'cr-1',
  number: 4,
  title: 'Tidy the footer',
  status: 'merged',
  merge_mode: 'auto',
  base_ref: 'main',
  head_ref: 'session/footer',
  created_at: '2026-12-04T08:00:00.000Z',
} as ChangeRequest;
const reverted: ChangeRequest = {
  ...merged,
  revert: { commit_sha: 'abcdef1234567890', reverted_by: 'u-1', reverted_at: '2026-12-04T09:00:00.000Z' },
};

const calls: Array<{ method: string; path: string }> = [];
let answer: () => Response = () => Response.json({});
configureKortix({
  backendUrl: 'http://api.example.test/v1',
  getToken: async () => 'synthetic',
  fetch: async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    calls.push({ method, path: url.pathname });
    if (method === 'POST') return answer();
    // The refresh after a revert reads the request again.
    return Response.json({ change_request: reverted });
  },
});
afterAll(() => configureKortix({ backendUrl: '', getToken: async () => null }));
beforeEach(() => {
  calls.length = 0;
});

type Mutation = ReturnType<typeof useRevertChangeRequest>;

async function mountHook(client: QueryClient) {
  let mutation: Mutation | undefined;
  function Probe() {
    mutation = useRevertChangeRequest();
    return null;
  }
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(
      <QueryClientProvider client={client}>
        <ProjectFilesProvider value={{ projectId: 'p1', ref: 'main' }}>
          <Probe />
        </ProjectFilesProvider>
      </QueryClientProvider>,
    );
  });
  return { get: () => mutation!, unmount: () => act(async () => renderer?.unmount()) };
}

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

test('Revert posts to the revert route and the request on screen shows its revert record', async () => {
  answer = () =>
    Response.json({
      change_request: reverted,
      revert: { commit_sha: 'abcdef1234567890', merge_commit_sha: 'm1', base_sha_before: 'b0', base_sha_after: 'b1' },
    });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(changeRequestKeys.detail('p1', 'cr-1'), { change_request: merged });
  client.setQueryData(changeRequestKeys.list('p1', 'merged'), { change_requests: [merged] });
  client.setQueryData(qk.project.reviewSummary('p1'), { needs_you: 0 });
  const hook = await mountHook(client);

  await act(async () => {
    await hook.get().mutateAsync('cr-1');
  });
  await settle();

  expect(calls[0]).toEqual({ method: 'POST', path: '/v1/workspaces/p1/change-requests/cr-1/revert' });
  const detail = client.getQueryData<{ change_request: ChangeRequest }>(changeRequestKeys.detail('p1', 'cr-1'));
  expect(detail?.change_request.revert?.commit_sha).toBe('abcdef1234567890');
  // The project's change request reads are marked stale, so every list refetches.
  expect(client.getQueryState(changeRequestKeys.detail('p1', 'cr-1'))?.isInvalidated).toBe(true);
  // The lists and the Review count read the request too.
  expect(client.getQueryState(changeRequestKeys.list('p1', 'merged'))?.isInvalidated).toBe(true);
  expect(client.getQueryState(qk.project.reviewSummary('p1'))?.isInvalidated).toBe(true);
  await hook.unmount();
  client.clear();
});

test('a 409 refusal keeps the server message and code', async () => {
  answer = () =>
    Response.json(
      { error: 'Change request #4 is already reverted. Nothing was reverted.', code: 'CR_ALREADY_REVERTED' },
      { status: 409 },
    );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const hook = await mountHook(client);

  let error: (Error & { status?: number; code?: string }) | undefined;
  await act(async () => {
    error = await hook.get().mutateAsync('cr-1').then(() => undefined, (err) => err);
  });

  expect(error?.message).toBe('Change request #4 is already reverted. Nothing was reverted.');
  expect(error?.status).toBe(409);
  await hook.unmount();
  client.clear();
});

test('a refused revert reads the request and the lists again, so the card shows what is true now', async () => {
  // Another person reverted it first: the card must stop offering Revert.
  answer = () =>
    Response.json(
      { error: 'Change request #4 is already reverted. Nothing was reverted.', code: 'CR_ALREADY_REVERTED' },
      { status: 409 },
    );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(changeRequestKeys.detail('p1', 'cr-1'), { change_request: merged });
  client.setQueryData(changeRequestKeys.list('p1', 'merged'), { change_requests: [merged] });
  client.setQueryData(qk.project.reviewSummary('p1'), { needs_you: 0 });
  const hook = await mountHook(client);

  await act(async () => {
    await hook.get().mutateAsync('cr-1').catch(() => undefined);
  });

  expect(client.getQueryState(changeRequestKeys.detail('p1', 'cr-1'))?.isInvalidated).toBe(true);
  expect(client.getQueryState(changeRequestKeys.list('p1', 'merged'))?.isInvalidated).toBe(true);
  expect(client.getQueryState(qk.project.reviewSummary('p1'))?.isInvalidated).toBe(true);
  await hook.unmount();
  client.clear();
});

test('a refusal shows once, in the dialog: the app-wide mutation error toast stays quiet', async () => {
  answer = () =>
    Response.json(
      { error: 'Change request #4 is already reverted. Nothing was reverted.', code: 'CR_ALREADY_REVERTED' },
      { status: 409 },
    );
  // The web app's QueryClient toasts every mutation error by default
  // ("Failed to perform action: …"); the revert dialog shows its own.
  const toasted: string[] = [];
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { onError: (err) => void toasted.push(String(err)) } },
  });
  const hook = await mountHook(client);

  await act(async () => {
    await hook.get().mutateAsync('cr-1').catch(() => undefined);
  });

  expect(toasted).toEqual([]);
  await hook.unmount();
  client.clear();
});

test('a 403 refusal keeps the server message', async () => {
  answer = () => Response.json({ error: 'You need project.gitops.merge to do this.' }, { status: 403 });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const hook = await mountHook(client);

  let error: (Error & { status?: number }) | undefined;
  await act(async () => {
    error = await hook.get().mutateAsync('cr-1').then(() => undefined, (err) => err);
  });

  expect(error?.message).toBe('You need project.gitops.merge to do this.');
  expect(error?.status).toBe(403);
  await hook.unmount();
  client.clear();
});

// An open detail (Review pane, dialog, link card) reads the request again by
// itself: often while it is open (a push, a conflict, auto-merge change it),
// now and then while it is merged and not reverted (another person or an
// agent can revert it) or closed (they can reopen it), and never once it is
// reverted. Before the first answer, and after a failed first read, it polls.
test('the detail polls by the request\'s state', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Probe() {
    useChangeRequest('cr-1');
    return null;
  }
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(
      <QueryClientProvider client={client}>
        <ProjectFilesProvider value={{ projectId: 'p1', ref: 'main' }}>
          <Probe />
        </ProjectFilesProvider>
      </QueryClientProvider>,
    );
  });
  const query = client.getQueryCache().find({ queryKey: changeRequestKeys.detail('p1', 'cr-1') })!;
  // The observer's options: `refetchInterval` lives on the observer, not the query.
  const interval = (query.observers[0]?.options as { refetchInterval?: unknown } | undefined)?.refetchInterval;
  const intervalFor = (data: { change_request: ChangeRequest } | undefined) =>
    typeof interval === 'function' ? (interval as (q: unknown) => unknown)({ state: { data } }) : interval;
  expect(intervalFor(undefined)).toBe(8_000);
  expect(intervalFor({ change_request: { ...merged, status: 'open' } })).toBe(8_000);
  expect(intervalFor({ change_request: merged })).toBe(60_000);
  expect(intervalFor({ change_request: { ...merged, status: 'closed' } })).toBe(60_000);
  expect(intervalFor({ change_request: reverted })).toBe(false);
  await act(async () => renderer?.unmount());
  client.clear();
});
