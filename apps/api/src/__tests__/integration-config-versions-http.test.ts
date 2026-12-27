/**
 * Integration test (the app over HTTP, real Postgres, Platinum faked at
 * `fetch`): the config version routes (Config Volume Plan P4.3) against the
 * caller's agent and skill scope. The versions, members and agent sessions
 * are `helpers/config-versions-http.ts`. IAM, the repository gate, the
 * restore race and the credential fence are
 * `integration-config-versions-guards.test.ts`.
 *
 * - Reads hide a path by the scope at the head AND at the version read (and
 *   its parent): OUT never sees the V1 paths in the detail of V1 or V2 or in
 *   the list, nor the head paths; IN and OWNER see them. The scope reads each
 *   config by its manifest alone: OUT's list lists no folder recursively and
 *   reads no file but `kortix.yaml`, and each compile lists a folder in at
 *   most `CONFIG_LIST_MAX_PAGES` pages (past them OUT sees none of that
 *   version's paths).
 * - Writes that touch a hidden path answer 404 naming no path; a restore of
 *   every path leaves hidden paths out.
 * - Fail closed: when the config at a version (or its parent) cannot be read,
 *   OUT sees none of that version's paths in the list or the detail, and a
 *   write that touches a path answers 404; OWNER reads as before.
 * - A scoped list holds at most 20 versions a page.
 *
 * Synthetic names and `@example.test` only.
 */
import { describe, expect, test } from 'bun:test';
import {
  HIDDEN,
  LIST_PAGE_CAP,
  OLD_PATHS,
  OLD_PROMPT,
  V,
  V1,
  V2,
  V2_FILES,
  V3,
  V3_FILES,
  configVersionsHttpSuite,
  pathsOf,
  sha256,
} from './helpers/config-versions-http';
import { CONFIG_LIST_MAX_PAGES } from '../projects/config-volume';

const { fake, workspace } = configVersionsHttpSuite('integration-config-versions-http');

describe('reads hide a path by the scope at the version, not only at the head', () => {
  test('detail of V1: OUT sees no V1 path of writer or notes, nor their sha256; IN and OWNER see them', async () => {
    const w = await workspace();
    const out = await w.call('OUT', 'GET', `/config/versions/${V1}`);
    expect(out.status).toBe(200);
    expect(pathsOf(out.body.files)).toEqual(['agents/editor.md', 'docs/guide.md', 'kortix.yaml']);
    expect(out.text).not.toContain(sha256(OLD_PROMPT));
    for (const who of ['IN', 'OWNER'] as const) {
      const r = await w.call(who, 'GET', `/config/versions/${V1}`);
      expect([who, pathsOf(r.body.files)]).toEqual([who, ['agents/editor.md', 'docs/guide.md', 'kortix.yaml', ...OLD_PATHS].sort()]);
    }
  });

  test('detail of V2: OUT sees neither the V1 paths it removed nor the head paths, in paths, files or diff, and no patch of them', async () => {
    const w = await workspace();
    const out = await w.call('OUT', 'GET', `/config/versions/${V2}`);
    expect(out.status).toBe(200);
    expect(out.body.version.paths).toEqual(['docs/guide.md', 'kortix.yaml']);
    expect(pathsOf(out.body.diff)).toEqual(['docs/guide.md', 'kortix.yaml']);
    expect(pathsOf(out.body.files)).toEqual(['agents/editor.md', 'docs/guide.md', 'kortix.yaml']);
    expect(out.text).not.toContain('private prompt');
    const owner = await w.call('OWNER', 'GET', `/config/versions/${V2}`);
    expect(owner.body.version.paths).toEqual([...HIDDEN, 'docs/guide.md', 'kortix.yaml'].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
    expect(owner.body.diff.find((d: { path: string }) => d.path === 'prompts/writer.md')).toMatchObject({ status: 'removed' });
    expect(owner.body.files_truncated).toBe(false);
  });

  test('the list: OUT sees no hidden path in any version; IN sees them; every page names the head', async () => {
    const w = await workspace();
    const out = await w.call('OUT', 'GET', '/config/versions');
    expect(out.status).toBe(200);
    expect(out.body.head).toBe(V3);
    const byId = Object.fromEntries(out.body.versions.map((v: { id: string; paths: string[] }) => [v.id, v.paths]));
    expect(byId).toEqual({ [V3]: ['docs/guide.md'], [V2]: ['docs/guide.md', 'kortix.yaml'], [V1]: [] });
    const inside = await w.call('IN', 'GET', '/config/versions');
    expect(inside.body.versions.find((v: { id: string }) => v.id === V2).paths).toEqual(expect.arrayContaining(HIDDEN));
    expect(inside.body.versions.find((v: { id: string }) => v.id === V3).paths).toEqual(['agents/writer.md', 'docs/guide.md']);
  });
});

describe('the scope reads each config by its manifest, never the whole tree', () => {
  test("OUT's list: no recursive listing at any version, and no file read but kortix.yaml (no SKILL.md)", async () => {
    const w = await workspace();
    const seeded = new Set([V1, V2, V3]);
    const [listed, read] = [fake.listings.length, fake.reads.length];
    const out = await w.call('OUT', 'GET', '/config/versions');
    expect(out.status).toBe(200);
    const listings = fake.listings.slice(listed).filter((l) => l.at !== null && seeded.has(l.at));
    const files = fake.reads.slice(read).filter((r) => r.route === 'content' && r.at !== null && seeded.has(r.at));
    expect(listings.length).toBeGreaterThan(0);
    expect(listings.filter((l) => l.recursive)).toEqual([]);
    expect([...new Set(files.map((r) => r.path))]).toEqual(['/kortix.yaml']);
  });

  test(`a root that fills more than ${CONFIG_LIST_MAX_PAGES} listing pages: each compile of the scope stops after ${CONFIG_LIST_MAX_PAGES} pages, and OUT sees no path of those versions (fail closed); OWNER sees them`, async () => {
    const w = await workspace();
    // 2 entries a page: each version's root (its files' folders and 25 empty folders) fills more than 10 pages.
    fake.pagesListings = true;
    fake.listPageMax = 2;
    fake.emptyFolders.push(...Array.from({ length: 25 }, (_, i) => `e${String(i).padStart(2, '0')}`));
    try {
      const listed = fake.listings.length;
      const out = await w.call('OUT', 'GET', '/config/versions');
      expect(out.status).toBe(200);
      expect(out.body.versions.map((v: { id: string; paths: string[] }) => [v.id, v.paths])).toEqual([
        [V3, []],
        [V2, []],
        [V1, []],
      ]);
      const pages = new Map<string, number>();
      for (const l of fake.listings.slice(listed)) if (l.at && [V1, V2, V3].includes(l.at)) pages.set(l.at, (pages.get(l.at) ?? 0) + 1);
      expect(Object.fromEntries(pages)).toEqual({ [V1]: CONFIG_LIST_MAX_PAGES, [V2]: CONFIG_LIST_MAX_PAGES, [V3]: CONFIG_LIST_MAX_PAGES });
      const owner = await w.call('OWNER', 'GET', '/config/versions');
      expect(owner.body.versions.find((v: { id: string }) => v.id === V3).paths).toEqual(['agents/writer.md', 'docs/guide.md']);
    } finally {
      fake.pagesListings = false;
      fake.listPageMax = LIST_PAGE_CAP;
      fake.emptyFolders.length = 0;
    }
  });
});

describe('writes respect the scope', () => {
  test('OUT: a change, a restore and a revert that touch a hidden path answer 404 naming no path; nothing saved', async () => {
    const w = await workspace();
    const attempts = [
      await w.call('OUT', 'POST', '/config/changes', { files: [{ path: 'agents/writer.md', content: 'Mine.\n' }], removes: [], base: V3, message: 'x' }),
      await w.call('OUT', 'POST', '/config/changes', { files: [], removes: ['skills/notes/SKILL.md'], base: V3, message: 'x' }),
      await w.call('OUT', 'POST', '/config/restore', { version: V1, paths: ['prompts/writer.md'] }),
      // The V1 skill path: neither side holds it at the head, so a visible path would answer 400 config_path_not_found.
      await w.call('OUT', 'POST', '/config/restore', { version: V1, paths: ['lib/skills/notes/SKILL.md'] }),
      await w.call('OUT', 'POST', `/config/versions/${V3}/revert`, {}),
    ];
    for (const r of attempts) {
      expect(r.status).toBe(404);
      expect(r.body).toMatchObject({ status: 'refused', http_status: 404, code: 'config_file_not_found' });
      for (const path of HIDDEN) expect(r.text).not.toContain(path);
    }
    expect(w.head()).toBe(V3);
  });

  test('OUT restores every path to V2: the visible paths are restored, the hidden ones left as they are', async () => {
    const w = await workspace();
    const r = await w.call('OUT', 'POST', '/config/restore', { version: V2 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'applied', noop: false, version: { message: `Restore all to ${V2}` } });
    expect(w.fileAtHead('docs/guide.md')).toBe(V2_FILES['docs/guide.md']);
    expect(w.fileAtHead('agents/writer.md')).toBe(V3_FILES['agents/writer.md']);
  });

  test('IN restores every path to V2: the writer prompt is restored too', async () => {
    const w = await workspace();
    expect((await w.call('IN', 'POST', '/config/restore', { version: V2 })).status).toBe(200);
    expect(w.fileAtHead('agents/writer.md')).toBe(V2_FILES['agents/writer.md']);
  });
});

describe('fail closed: the config at a version cannot be read', () => {
  /** Platinum fails every read of the manifest at V2: the config at V2 cannot be read, and so neither can V3's parent. */
  const breakConfigAtV2 = () => fake.inject(/^content \/kortix\.yaml$/, 500, 'internal_error', 1_000, { at: V2 });

  test('detail: OUT sees no path, file, hash or patch of V2, nor of V3; a restore to V2 answers 404; OWNER reads as before', async () => {
    const w = await workspace();
    // OWNER first: the scope does not apply to OWNER, and the detail's files and diff stay in the memo.
    const before = { [V2]: await w.call('OWNER', 'GET', `/config/versions/${V2}`), [V3]: await w.call('OWNER', 'GET', `/config/versions/${V3}`) };
    breakConfigAtV2();
    try {
      for (const id of [V2, V3]) {
        const out = await w.call('OUT', 'GET', `/config/versions/${id}`);
        expect([id, out.status]).toEqual([id, 200]);
        expect([id, out.body.version.paths, out.body.files, out.body.diff]).toEqual([id, [], [], []]);
        for (const file of before[id]!.body.files as Array<{ sha256: string }>) expect(out.text).not.toContain(file.sha256);
        const owner = await w.call('OWNER', 'GET', `/config/versions/${id}`);
        expect(owner.status).toBe(200);
        expect(owner.body).toEqual(before[id]!.body);
      }
      const restore = await w.call('OUT', 'POST', '/config/restore', { version: V2, paths: ['docs/guide.md'] });
      expect(restore.status).toBe(404);
      expect(restore.body).toMatchObject({ status: 'refused', code: 'config_file_not_found' });
      expect(w.head()).toBe(V3);
    } finally {
      fake.clearFaults();
    }
  });

  test('list: OUT sees no path of V2, nor of V3; OWNER sees them', async () => {
    const w = await workspace();
    breakConfigAtV2();
    try {
      const out = await w.call('OUT', 'GET', '/config/versions');
      expect(out.status).toBe(200);
      expect(Object.fromEntries(out.body.versions.map((v: { id: string; paths: string[] }) => [v.id, v.paths]))).toEqual({ [V3]: [], [V2]: [], [V1]: [] });
      const owner = await w.call('OWNER', 'GET', '/config/versions');
      expect(owner.body.versions.find((v: { id: string }) => v.id === V2).paths).toEqual(expect.arrayContaining(['docs/guide.md', 'kortix.yaml', ...HIDDEN]));
      expect(owner.body.versions.find((v: { id: string }) => v.id === V3).paths).toEqual(['agents/writer.md', 'docs/guide.md']);
    } finally {
      fake.clearFaults();
    }
  });
});

describe('the page size of a scoped list', () => {
  test('OUT asks for 100 versions of 25 and gets 20 and a cursor; OWNER gets all 25', async () => {
    const versions = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [V(i + 1), { ...V3_FILES, 'docs/guide.md': `A guide, version ${i + 1}.\n` }]));
    const w = await workspace({ versions });
    const out = await w.call('OUT', 'GET', '/config/versions?limit=100');
    expect(out.status).toBe(200);
    expect(out.body.versions.map((v: { id: string }) => v.id)).toEqual(Array.from({ length: 20 }, (_, i) => V(25 - i)));
    expect(out.body.next_cursor).toBe(V(6));
    const owner = await w.call('OWNER', 'GET', '/config/versions?limit=100');
    expect(owner.body.versions).toHaveLength(25);
    expect(owner.body.next_cursor).toBeNull();
  });
});
