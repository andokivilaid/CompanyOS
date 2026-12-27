import { afterAll, expect, spyOn } from 'bun:test';
import { renameSync } from 'node:fs';
import { projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { buildConfigArchive } from '../config-releases/builder';
import { execFileSync } from 'node:child_process';
import * as archiveStore from '../config-releases/store';
import * as mirror from '../projects/git/mirror';
import { MemoryConfigArchiveStore } from '../config-releases/__tests__/fakes';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

const raw = 'kortix_version: 3\nagents:\n  helper:\n    prompt: Help.\n';
const upstream = createLocalGitUpstream('authorization-archives', { 'kortix.yaml': raw });
const tree = execFileSync('git', ['--git-dir', upstream.repoUrl, 'rev-parse', 'main^{tree}']).toString().trim();
const archives = new MemoryConfigArchiveStore();
const store = spyOn(archiveStore, 'getConfigArchiveStore').mockReturnValue(archives);
const lookup = spyOn(archives, 'downloadUrl');
const mirrorRead = spyOn(mirror, 'refreshMirror');
const archive = await buildConfigArchive(upstream.repoUrl, tree);
const objectServer = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch: () => new Response(new Uint8Array(archive)),
});
afterAll(() => { objectServer.stop(true); mirrorRead.mockRestore(); lookup.mockRestore(); store.mockRestore(); upstream.remove(); });

// Internal daemon RPC: agent policies do not apply. An active session's own
// sandbox credential reads its project's config archive. My Kortix still
// needs its person's live membership. Other non-session callers need file.read.
registerAuthorizationMatrix('git-internal-config-archive', {
  'config_archives.get': async cell => {
    const key = archiveStore.configArchiveKey(cell.projectId, tree);
    await archives.putIfAbsent(key, archive);
    lookup.mockImplementation(async requested => archives.objects.has(requested) ? objectServer.url.href : null);
    lookup.mockClear();
    mirrorRead.mockClear();
    // Cold project mirror + an absent real upstream: a stored archive needs neither.
    const offline = `${upstream.repoUrl}.offline`;
    renameSync(upstream.repoUrl, offline);
    let response: Response;
    try {
      response = await cell.request('config_archives.get', { params: { configTreeId: tree } });
    } finally {
      renameSync(offline, upstream.repoUrl);
    }
    const permitted = (cell.sessionCaller && !(cell.caller === 'my-kortix' && cell.role === 'none')) || (cell.caller === 'person' && ['owner', 'manager'].includes(cell.role));
    expect(mirrorRead).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledTimes(permitted ? 1 : 0);
    if (permitted) expect(lookup).toHaveBeenCalledWith(key, archiveStore.CONFIG_ARCHIVE_URL_TTL_SECONDS);
    expect(response.status, await response.clone().text()).toBe(permitted ? 200 : 403);
    if (!permitted) { expect(await response.json()).toMatchObject({ error: expect.anything() }); return; }
    expect(response.headers.get('content-type')).toBe('application/gzip');
    expect(response.headers.get('etag')).toBe(`"${tree}"`);
    expect(response.headers.get('x-kortix-config-archive-source')).toBe('store');
    expect(response.headers.get('content-length')).toBe(String(archive.length));
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(bytes.equals(archive)).toBe(true);

    const signed = 'https://store.example.test/archive?signature=test';
    lookup.mockResolvedValue(signed);
    lookup.mockClear();
    const redirect = await cell.request('config_archives.get', { params: { configTreeId: tree } });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('location')).toBe(signed);
    expect(redirect.headers.get('cache-control')).toBe('private, no-store');
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(mirrorRead).not.toHaveBeenCalled();

    lookup.mockClear();
    const unauthenticated = await cell.request('config_archives.get', { params: { configTreeId: tree }, credential: '' });
    expect(unauthenticated.status).toBe(401);
    const crossWorkspace = await cell.request('config_archives.get', {
      params: { workspaceId: '00000000-0000-4000-8000-000000000001', configTreeId: tree },
    });
    expect([403, 404]).toContain(crossWorkspace.status);
    if (cell.sessionId) {
      await db.update(projectSessions).set({ metadata: { repository_access: false } }).where(eq(projectSessions.sessionId, cell.sessionId));
      const restricted = await cell.request('config_archives.get', { params: { configTreeId: tree } });
      expect(restricted.status).toBe(403);
    }
    expect(lookup).not.toHaveBeenCalled();
    const files = execFileSync('tar', ['-tzf', '-'], { input: bytes }).toString().split('\n');
    expect(files).toContain('kortix.yaml');
    expect(execFileSync('tar', ['-xOzf', '-', 'kortix.yaml'], { input: bytes }).toString()).toBe(raw);
  },
}, { repoUrl: upstream.repoUrl });
