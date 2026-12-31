import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { AuthError } from '../../http/api/errors';
import { configureKortix } from '../../http/config';
import { downloadCompleteAccountAudit } from './host-boundary';

const originalFetch = globalThis.fetch;
const requests: Array<{ url: URL; headers: Headers; signal: RequestInit['signal'] }> = [];
let pages: Response[];

/** One export page as `GET /accounts/:id/audit/export` answers it. `next` absent: the last page. */
function page(body: string, { rows, next, date = '2026-12-31' }: { rows?: number; next?: string; date?: string } = {}) {
  return new Response(body, {
    headers: {
      ...(date ? { 'content-disposition': `attachment; filename="audit-${date}.csv"` } : {}),
      ...(rows === undefined ? {} : { 'x-audit-row-count': String(rows) }),
      'x-audit-complete': next === undefined ? 'true' : 'false',
      'x-audit-next-cursor': next ?? '',
    },
  });
}

const cursors = () => requests.map(({ url }) => url.searchParams.get('cursor'));

beforeEach(() => {
  requests.length = 0;
  configureKortix({ backendUrl: 'https://api.example.test/v1', getToken: async () => 'host-token' });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: new URL(String(input)), headers: new Headers(init?.headers), signal: init?.signal });
    const next = pages.shift();
    if (!next) throw new Error('requested a page past the end');
    return next;
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  configureKortix({ backendUrl: '', getToken: async () => null });
});

describe('downloadCompleteAccountAudit', () => {
  test('CSV pages join under the first header, with the first filename and the summed rows', async () => {
    pages = [
      page('id,note\n1,"a, b"\n2,é', { rows: 2, next: 'c1' }),
      page('id,note\r\n3,c\r\n', { rows: 1, next: 'c2', date: '2027-01-01' }),
      page('id,note\n4,d', { rows: 1, date: '2027-01-01' }),
    ];
    const result = await downloadCompleteAccountAudit('acc/1', { format: 'csv', action: 'iam.', actor_type: 'human' });

    expect(await result.blob.text()).toBe('id,note\n1,"a, b"\n2,é\n3,c\n4,d');
    expect(result.blob.type).toStartWith('text/csv');
    expect(result.filename).toBe('audit-2026-12-31.csv');
    expect(result.rowCount).toBe(4);
    expect(cursors()).toEqual([null, 'c1', 'c2']);
    for (const { url, headers } of requests) {
      expect(url.pathname).toBe('/v1/accounts/acc%2F1/audit/export');
      expect(url.searchParams.get('format')).toBe('csv');
      expect(url.searchParams.get('action')).toBe('iam.');
      expect(url.searchParams.get('actor_type')).toBe('human');
      expect(headers.get('authorization')).toBe('Bearer host-token');
    }
  });

  test('JSONL pages join by line and keep the first line of every page', async () => {
    pages = [page('{"id":1}\n{"id":2}\n', { rows: 2, next: 'c1' }), page('{"id":3}', { rows: 1 })];
    const result = await downloadCompleteAccountAudit('a', { format: 'jsonl' });
    expect(await result.blob.text()).toBe('{"id":1}\n{"id":2}\n{"id":3}');
    expect(result.blob.type).toBe('application/x-ndjson');
    expect(result.rowCount).toBe(3);
  });

  test('a page with no rows adds no line', async () => {
    pages = [page('id\n1', { rows: 1, next: 'c1' }), page('id', { rows: 0, next: 'c2' }), page('id\n2', { rows: 1 })];
    const csv = await downloadCompleteAccountAudit('a', { format: 'csv' });
    expect(await csv.blob.text()).toBe('id\n1\n2');
    expect(csv.rowCount).toBe(2);

    pages = [page('', { rows: 0, next: 'c1' }), page('{"id":1}', { rows: 1 })];
    expect(await (await downloadCompleteAccountAudit('a', { format: 'jsonl' })).blob.text()).toBe('{"id":1}');
  });

  test('an export with no events is the CSV header alone, or an empty JSONL file', async () => {
    pages = [page('id,note', { rows: 0 })];
    const csv = await downloadCompleteAccountAudit('a', { format: 'csv' });
    expect(await csv.blob.text()).toBe('id,note');
    expect(csv.rowCount).toBe(0);
    pages = [page('', { rows: 0 })];
    expect((await downloadCompleteAccountAudit('a', { format: 'jsonl' })).blob.size).toBe(0);
  });

  test('without the API headers it names the file by today and counts no rows', async () => {
    pages = [page('{"id":1}', { date: '' })];
    const result = await downloadCompleteAccountAudit('a', { format: 'jsonl' });
    expect(result.filename).toMatch(/^audit-\d{4}-\d{2}-\d{2}\.jsonl$/);
    expect(result.rowCount).toBe(0);
  });

  test('an incomplete page with no cursor, or the cursor just used, rejects', async () => {
    const invalid = 'Export returned an invalid continuation cursor';
    pages = [page('id\n1', { next: '' })];
    await expect(downloadCompleteAccountAudit('a', { format: 'csv' })).rejects.toThrow(invalid);
    expect(requests).toHaveLength(1);

    pages = [page('id\n1', { next: 'c1' }), page('id\n2', { next: 'c1' }), page('id\n3')];
    await expect(downloadCompleteAccountAudit('a', { format: 'csv' })).rejects.toThrow(invalid);
    expect(pages).toHaveLength(1);
  });

  test('a page that fails mid-export rejects with the API message and status', async () => {
    pages = [
      page('id\n1', { rows: 1, next: 'c1' }),
      Response.json({ error: 'Audit archive unavailable' }, { status: 503 }),
      page('id\n2', { rows: 1 }),
    ];
    await expect(downloadCompleteAccountAudit('a', { format: 'csv' })).rejects.toMatchObject({
      name: 'HostBoundaryError',
      message: 'Audit archive unavailable',
      status: 503,
    });
    expect(pages).toHaveLength(1);
  });
});

describe('downloadCompleteAccountAudit transport', () => {
  test('a token rejected mid-export is refreshed once and the export completes', async () => {
    const tokens = ['old', 'new'];
    const getToken = Object.assign(async () => tokens[0]!, { invalidate: () => void tokens.shift() });
    configureKortix({ backendUrl: 'https://api.example.test/v1', getToken });
    pages = [page('id\n1', { rows: 1, next: 'c1' }), new Response('', { status: 401 }), page('id\n2', { rows: 1 })];
    const result = await downloadCompleteAccountAudit('a', { format: 'csv' });
    expect(await result.blob.text()).toBe('id\n1\n2');
    expect(requests.map(({ headers }) => headers.get('authorization'))).toEqual(['Bearer old', 'Bearer old', 'Bearer new']);
  });

  test('a page request has no deadline: a large archive page takes as long as it needs', async () => {
    pages = [page('id\n1', { rows: 1 })];
    await downloadCompleteAccountAudit('a', { format: 'csv' });
    expect(requests.map(({ signal }) => signal ?? null)).toEqual([null]);
  });

  describe('while the host has no token', () => {
    /** Each wait the export asks for, in ms. A wait ends at once, so no test sleeps. */
    let waits: number[];
    let timers: { mockRestore(): void };
    /** What each read of `getToken` answers; the last answer repeats. */
    let answers: Array<string | null>;
    let reads: number;
    let invalidated: string[];

    beforeEach(() => {
      waits = [];
      reads = 0;
      invalidated = [];
      const realSetTimeout = globalThis.setTimeout;
      const endAtOnce = (done: () => void, ms: number) => {
        waits.push(ms);
        return realSetTimeout(done, 0);
      };
      timers = spyOn(globalThis, 'setTimeout').mockImplementation(Object.assign(endAtOnce, realSetTimeout));
      const getToken = async () => answers[Math.min(reads++, answers.length - 1)] ?? null;
      configureKortix({
        backendUrl: 'https://api.example.test/v1',
        getToken: Object.assign(getToken, { invalidate: (token: string) => void invalidated.push(token) }),
      });
    });
    afterEach(() => timers.mockRestore());

    test('it waits for a session that is still loading, then exports', async () => {
      answers = [null, null, null, 'late'];
      pages = [page('id\n1', { rows: 1 })];
      const result = await downloadCompleteAccountAudit('a', { format: 'csv' });
      expect(await result.blob.text()).toBe('id\n1');
      expect(requests.map(({ headers }) => headers.get('authorization'))).toEqual(['Bearer late']);
      expect(waits).toEqual([600, 600, 600]);
    });

    test('a gap between two pages drops the cached token and does not end the export', async () => {
      answers = ['first', null, 'second'];
      pages = [page('id\n1', { rows: 1, next: 'c1' }), page('id\n2', { rows: 1 })];
      const result = await downloadCompleteAccountAudit('a', { format: 'csv' });
      expect(await result.blob.text()).toBe('id\n1\n2');
      expect(requests.map(({ headers }) => headers.get('authorization'))).toEqual(['Bearer first', 'Bearer second']);
      expect(invalidated).toEqual(['first']);
    });

    test('with nobody signed in it stops after 4 reads, rejects with AuthError and sends nothing', async () => {
      answers = [null];
      await expect(downloadCompleteAccountAudit('a', { format: 'csv' })).rejects.toBeInstanceOf(AuthError);
      expect(reads).toBe(4);
      expect(waits).toEqual([600, 600, 600]);
      expect(requests).toHaveLength(0);
    });
  });

  test('explicit host options win over the configured client, from the given cursor on', async () => {
    pages = [page('id\n1', { rows: 1, next: 'c2' }), page('id\n2', { rows: 1 })];
    await downloadCompleteAccountAudit(
      'a',
      { format: 'csv', cursor: 'c1', limit: 1 },
      { backendUrl: 'https://other.example.test', accessToken: 'cli-token' },
    );
    expect(cursors()).toEqual(['c1', 'c2']);
    for (const { url, headers } of requests) {
      expect(url.origin).toBe('https://other.example.test');
      expect(url.searchParams.get('limit')).toBe('1');
      expect(headers.get('authorization')).toBe('Bearer cli-token');
    }
  });
});
