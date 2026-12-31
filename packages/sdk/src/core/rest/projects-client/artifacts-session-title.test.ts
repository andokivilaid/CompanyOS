import { afterEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { listArtifacts, type Artifact } from './artifacts';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('a listed artifact carries the title of the session that made it; an older server omits it', async () => {
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  const artifacts = [{ artifact_id: 'a1', created_by_session_id: 's1', created_by_session_title: 'Hero variants' }, { artifact_id: 'a2', created_by_session_id: 's2' }];
  globalThis.fetch = mock(async () => new Response(JSON.stringify({ artifacts }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  const listed: Artifact[] = await listArtifacts('p1');
  expect(listed.map((a) => a.created_by_session_title)).toEqual(['Hero variants', undefined]);
});
