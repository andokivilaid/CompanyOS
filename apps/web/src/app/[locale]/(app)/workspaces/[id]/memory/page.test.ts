import { afterAll, expect, mock, test } from 'bun:test';

let userAgent = 'Browser';
mock.module('next/headers', () => ({ headers: async () => new Headers({ 'user-agent': userAgent }) }));
mock.module('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 'synthetic-token' } } }) } }),
}));
mock.module('@/lib/env-config', () => ({ getEnv: () => ({ BACKEND_URL: 'https://api.example.test/v1' }) }));
const sdk = await import('@kortix/sdk/server');
const readPage = mock(async (id: string) => {
  if (id === 'missing') throw new Error('Memory page not found');
  if (id === 'other-layer') return { layer_id: 'dm', path: '/Users/other/Memory/private.md' };
  if (id === 'one-tree-page') return { layer_id: 'company', path: '/Memory/people/ana.md' };
  return { layer_id: 'company', path: '/Project/Memory/team & plans/Café #1.md' };
});
mock.module('@kortix/sdk/server', () => ({
  ...sdk,
  createScopedKortix: () => ({ project: () => ({ memory: { pages: { get: readPage } } }) }),
}));
const { default: page } = await import('./page');
afterAll(() => mock.restore());

async function destination(query: { page?: string | string[]; history?: string }, agent = 'Browser') {
  userAgent = agent;
  try {
    await page({ params: Promise.resolve({ id: 'memory-demo' }), searchParams: Promise.resolve(query) });
  } catch (error) {
    if (error instanceof Error && 'digest' in error) return error.digest;
    throw error;
  }
}

const wiki = '/workspaces/memory-demo/drive?path=Project/Memory';
const file = '/workspaces/memory-demo/drive?path=Project/Memory/team%20%26%20plans&file=Caf%C3%A9+%231.md';

test('the legacy workspace Memory URL goes to the Wiki without a page lookup', async () => {
  readPage.mockClear();
  expect(await destination({})).toBe(`NEXT_REDIRECT;replace;${wiki};307;`);
  expect(readPage).not.toHaveBeenCalled();
});

test('a legacy page or history bookmark opens that same Markdown file in Files', async () => {
  expect(await destination({ page: 'company-page' })).toBe(`NEXT_REDIRECT;replace;${file};307;`);
  expect(await destination({ page: 'company-page', history: '1' }, 'KortixDesktop')).toBe(
    `NEXT_REDIRECT;replace;${file.replace('/workspaces/', '/projects/')};307;`,
  );
  expect(readPage).toHaveBeenLastCalledWith('company-page');
});

test('a bookmark in a workspace with one tree opens the file in /Memory', async () => {
  expect(await destination({ page: 'one-tree-page' })).toBe('NEXT_REDIRECT;replace;/workspaces/memory-demo/drive?path=Memory/people&file=ana.md;307;');
});

test('a removed, malformed, or non-workspace bookmark falls back to the Wiki', async () => {
  readPage.mockClear();
  for (const query of [{ page: 'missing' }, { page: 'other-layer' }, { page: '../search' }, { page: ['one', 'two'], history: '1' }]) {
    expect(await destination(query)).toBe(`NEXT_REDIRECT;replace;${wiki};307;`);
  }
  expect(readPage.mock.calls).toEqual([['missing'], ['other-layer']]);
});
