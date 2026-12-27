import { describe, expect, test } from 'vitest';
import type { PlatinumApi } from '../src/core/platinum-ci';
import { allPlatinumPreviewSandboxes, reconcileStates, runningPlatinumSandboxes } from '../src/core/preview-reaper-io';

/**
 * The preview listings read the shared Platinum org (~18,000 live sandboxes,
 * 2026-12-07). With `paginated=true` Platinum counted the whole org for every
 * page, and a whole-list walk of 100-row pages took 14-77 s a page: most of
 * Platinum Prod's database IO. These pin no total, the state scope, and the
 * stop at the first short page.
 */
function fakeApi(byState: Record<string, number>) {
  const asked: string[] = [];
  const api = {
    async json(path: string) {
      asked.push(path);
      const url = new URL(path, 'https://platinum.test');
      const state = url.searchParams.get('state') ?? 'all';
      const offset = Number(url.searchParams.get('offset'));
      const limit = Number(url.searchParams.get('limit'));
      const total = state === 'all' ? Object.values(byState).reduce((a, b) => a + b, 0) : (byState[state] ?? 0);
      const count = Math.max(0, Math.min(limit, total - offset));
      return Array.from({ length: count }, (_, i) => ({ id: `sbx_${state}_${offset + i}`, state }));
    },
  } as unknown as PlatinumApi;
  return { api, asked };
}

describe('preview listings', () => {
  test('a suite waiting for capacity reads the running boxes in one page, with no total', async () => {
    const { api, asked } = fakeApi({ running: 37, stopped: 9_000, archived: 9_000 });
    const rows = await runningPlatinumSandboxes(api);
    expect(rows).toHaveLength(37);
    expect(asked).toEqual(['/v1/sandboxes?limit=200&regions=local&offset=0&state=running']);
  });

  test('a whole walk (the hourly reconcile) pages by 200 and stops at the first short page', async () => {
    const { api, asked } = fakeApi({ running: 37, stopped: 300 });
    const rows = await allPlatinumPreviewSandboxes(api);
    expect(rows).toHaveLength(337);
    expect(asked).toEqual([
      '/v1/sandboxes?limit=200&regions=local&offset=0',
      '/v1/sandboxes?limit=200&regions=local&offset=200',
    ]);
    expect(asked.some((path) => path.includes('paginated'))).toBe(false);
  });

  test('the hourly reconcile reads running and stopped boxes; every state only in the 03:00 UTC run', async () => {
    expect(reconcileStates(new Date('2026-12-07T14:17:00Z'))).toEqual(['running', 'stopped']);
    expect(reconcileStates(new Date('2026-12-07T03:17:00Z'))).toBeUndefined();
    const { api, asked } = fakeApi({ running: 37, stopped: 120, archived: 17_800 });
    const rows = await allPlatinumPreviewSandboxes(api, { states: reconcileStates(new Date('2026-12-07T14:17:00Z')) });
    expect(rows).toHaveLength(157);
    expect(asked).toEqual([
      '/v1/sandboxes?limit=200&regions=local&offset=0&state=running',
      '/v1/sandboxes?limit=200&regions=local&offset=0&state=stopped',
    ]);
  });
});
