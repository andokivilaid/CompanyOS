import { afterEach, beforeEach, expect, test } from 'bun:test';
import { FakeVolume } from '../__tests__/helpers/memory-fake-volume';
import type { DriveRow } from '../drives/service';
import { getPage, listPages } from './files';
import { listMyMemory, saveMyMemory, viewMyMemory } from './my-memory';
import { deleteStorePage, getStorePage, listStore, saveStorePage, storePageHistory, type StoreLayer } from './stores';
import { storeIndexText } from './store-turn';
import { setVolumeOpsForTests } from './volume-ops';

let volume: FakeVolume;
beforeEach(() => { volume = new FakeVolume(); setVolumeOpsForTests(volume); });
afterEach(() => setVolumeOpsForTests(null));
const wiki: StoreLayer = {
  store: 'workspace', agent: null, personal: 'none', key: 'company', scope: 'company', name: 'Wiki',
  drive: { driveId: 'test-memory-v2' } as DriveRow, projectId: 'demo', spaceId: null,
  root: '/Project/Memory', skip: ['/Project/Memory/agents'], agentFolder: null, canWrite: true, readOnly: false, isDefault: false,
};
const me: StoreLayer = { ...wiki, store: 'me', personal: 'private', root: '/Users/person/Memory', skip: [] };
const input = { description: 'One topic', type: 'decision', body: 'A new value.' } as const;

test('index excludes other store paths and superseded pages; sort pins before newest', async () => {
  volume.put(`${wiki.root}/agents/writer/canary.md`, '# Agent only');
  volume.put(`${wiki.root}/MEMORY.md`, '# Old index');
  await saveStorePage(wiki, 'one', 'Editor', { ...input, pin: true, folder: 'decisions' });
  await saveStorePage(wiki, 'two', 'Editor', input);
  await saveStorePage(wiki, 'old', 'Editor', { ...input, status: 'superseded', superseded_by: 'two' });
  volume.put(`${wiki.root}/weird-title.md`, '# No front matter');
  const list = await listStore(wiki);
  expect(list.entries[0]?.name).toBe('one');
  expect(list.entries.find((page) => page.name === 'weird-title')?.description).toBe('No front matter');
  expect(list.entries.map((p) => p.name).sort()).toEqual(['one', 'two', 'weird-title']);
  await expect(getStorePage(wiki, 'canary')).rejects.toMatchObject({ status: 404 });
  await expect(saveStorePage(wiki, 'canary', 'Editor', { ...input, folder: 'agents/writer' })).rejects.toMatchObject({ status: 400 });
});

test('shared personal access checks the page type for direct reads and writes', async () => {
  const shared: StoreLayer = { ...me, personal: 'shared' };
  volume.put(`${me.root}/private.md`, '---\ntype: work\ndescription: Private canary\n---\n# Hidden');
  volume.put(`${me.root}/legacy/buried.md`, '---\ntype: feedback\n---\n# Hidden legacy page');
  volume.put(`${me.root}/legacy-user.md`, '---\ntype: user\n---\n# Legacy personal profile');
  volume.put(`${me.root}/profile.md`, '---\ntype: profile\n---\n# Visible');
  expect((await listStore(shared)).entries.map((p) => p.name)).toEqual(['profile']);
  await expect(getStorePage(shared, 'private')).rejects.toMatchObject({ status: 404 });
  await expect(saveStorePage(shared, 'private', 'Editor', { ...input, type: 'profile' })).rejects.toMatchObject({ status: 404 });
  expect((await getStorePage(me, 'private')).type).toBe('work');
});

test('conditional save retries once without an expected version, and preserves unknown front matter', async () => {
  const path = `${wiki.root}/one.md`;
  volume.put(path, '---\nextra:\n  - item\n---\n# Title\n\nBefore.');
  const before = await getStorePage(wiki, 'one');
  volume.beforeWrite = () => { volume.beforeWrite = null; volume.put(path, '---\nextra:\n  - newer\n---\n# Title\n\nRace.'); };
  await expect(saveStorePage(wiki, 'one', 'Editor', { ...input, etag: before.etag ?? '' })).rejects.toMatchObject({ code: 'version_conflict' });
  volume.beforeWrite = () => { volume.beforeWrite = null; volume.put(path, '---\nextra:\n  - newest\n---\n# Title\n\nRace.'); };
  const saved = await saveStorePage(wiki, 'one', 'Editor', input);
  expect(saved.page).toMatchObject({ body: input.body, updated_by: 'Editor' });
  expect(volume.files.get(path)?.text).toContain('extra:\n  - newest');
  await expect(deleteStorePage(wiki, 'one', before.etag ?? '')).rejects.toMatchObject({ code: 'version_conflict' });
  await expect(deleteStorePage(wiki, 'one')).resolves.toMatchObject({ ok: true });
});

test.each(['created', 'replaced'])('a %s page answers with its own text and version when another writer saves right after it', async (outcome) => {
  const path = `${wiki.root}/one.md`;
  if (outcome === 'replaced') await saveStorePage(wiki, 'one', 'Editor', input);
  volume.afterWrite = () => { volume.afterWrite = null; volume.put(path, '# One\n\nLater writer.'); };
  const saved = await saveStorePage(wiki, 'one', 'Editor', { ...input, body: 'My write.' });
  expect(saved.page).toMatchObject({ name: 'one', body: 'My write.', updated_by: 'Editor' });
  await expect(saveStorePage(wiki, 'one', 'Editor', { ...input, body: 'My next draft.', etag: saved.page.etag ?? '' })).rejects.toMatchObject({ code: 'version_conflict' });
  expect((await getStorePage(wiki, 'one')).body).toBe('Later writer.');
});

test('the version a save answers with is the one the next save names', async () => {
  const first = await saveStorePage(wiki, 'one', 'Editor', input);
  expect(first.page).toEqual(await getStorePage(wiki, 'one'));
  const second = await saveStorePage(wiki, 'one', 'Editor', { ...input, body: 'Second.', etag: first.page.etag ?? '' });
  expect(second.page).toEqual(await getStorePage(wiki, 'one'));
  expect(second.page.etag).not.toBe(first.page.etag);
});

test('delete refuses a newer write at mutation time, and the deleted address can be reused', async () => {
  const path = `${wiki.root}/one.md`;
  const saved = await saveStorePage(wiki, 'one', 'Editor', input);
  const raced = () => { volume.put(path, '# Newer\n\nConcurrent work'); };
  volume.beforeWrite = raced;
  volume.beforeRemove = raced;
  await expect(deleteStorePage(wiki, 'one', saved.page.etag ?? undefined)).rejects.toMatchObject({ code: 'version_conflict' });
  expect((await getStorePage(wiki, 'one')).body).toBe('Concurrent work');
  volume.beforeWrite = null;
  volume.beforeRemove = null;
  await deleteStorePage(wiki, 'one');
  await expect(getStorePage(wiki, 'one')).rejects.toMatchObject({ status: 404 });
  expect((await listStore(wiki)).entries).toEqual([]);
  expect((await saveStorePage(wiki, 'one', 'Editor', input)).created).toBe(true);
  expect((await getStorePage(wiki, 'one')).body).toBe(input.body);
});

test('refuses secrets and does not create a page', async () => {
  const secret = '-----BEGIN PRIVATE KEY-----';
  await expect(saveStorePage(wiki, 'one', 'Editor', { ...input, body: secret })).rejects.toMatchObject({ code: 'secret_detected' });
  expect(volume.files.size).toBe(0);
});

test('personal migration dry run changes nothing, then copies once with a collision suffix and source hash', async () => {
  const { migratePersonalStore } = await import('./store-migration');
  volume.put(`${me.root}/handle.md`, '# Existing page');
  volume.put(`${me.root}/mykortix/handle.md`, '---\ntype: user\nsummary: Handle for replies\n---\n# Legacy\n\nExample');
  volume.put(`${me.root}/bots/bot.md`, '# Bot unchanged');
  const addresses = await Promise.all((await listStore(me)).entries.map(async ({ name }) => ({ name, body: (await getStorePage(me, name)).body })));
  const plan = await migratePersonalStore(me, true);
  expect(plan.pages).toEqual([{ source: 'mykortix/handle.md', destination: 'handle-mykortix.md', sha256: expect.stringMatching(/^[a-f0-9]{64}$/), outcome: 'copy' }]);
  expect(volume.files.size).toBe(3);
  expect((await migratePersonalStore(me, false)).pages[0]?.outcome).toBe('copied');
  expect((await getStorePage(me, 'handle')).description).toBe('Handle for replies');
  expect(await Promise.all(addresses.map(async ({ name }) => ({ name, body: (await getStorePage(me, name)).body })))).toEqual(addresses);
  expect((await migratePersonalStore(me, false)).pages[0]?.outcome).toBe('already_copied');
  expect(volume.files.size).toBe(4);
});

test('personal migration keeps the history of the original path', async () => {
  const { migratePersonalStore } = await import('./store-migration');
  const layer = { ...me, drive: { ...me.drive, driveId: 'legacy-history' } };
  const path = `${layer.root}/mykortix/tone.md`;
  volume.put(path, '# Tone\n\nOriginal text');
  volume.put(path, '# Tone\n\nUpdated text');
  const before = (await storePageHistory(layer, 'tone')).versions;
  expect(before.map(({ snapshot }) => snapshot.body.trim())).toEqual(['Updated text', 'Original text']);
  expect((await migratePersonalStore(layer, false)).pages[0]?.outcome).toBe('copied');
  volume.put(path, '# Tone\n\nLater rollback write');
  const after = (await storePageHistory(layer, 'tone')).versions;
  expect(after.slice(1).map(({ version_id }) => version_id)).toEqual(before.map(({ version_id }) => version_id));
});

test('deleting a migrated copy hides it in v2 without removing the rollback source', async () => {
  const { migratePersonalStore } = await import('./store-migration');
  const path = `${me.root}/mykortix/recall.md`;
  const original = '---\ntype: work\n---\n# Recall\n\nOriginal text';
  volume.put(path, original);
  expect((await migratePersonalStore(me, false)).pages[0]?.outcome).toBe('copied');
  const page = await getStorePage(me, 'recall');
  expect(await deleteStorePage(me, 'recall', page.etag ?? undefined)).toEqual({ ok: true, name: 'recall' });
  expect(volume.files.get(path)?.text).toBe(original);
  expect(volume.files.get(`${me.root}/recall.md`)?.text).not.toContain('Original text');
  expect((await listStore(me)).entries).toEqual([]);
  await expect(getStorePage(me, 'recall')).rejects.toMatchObject({ status: 404 });
  expect((await migratePersonalStore(me, false)).pages[0]?.outcome).toBe('already_copied');
  await expect(saveStorePage({ ...me, personal: 'shared' }, 'recall', 'Editor', { ...input, type: 'profile' })).rejects.toMatchObject({ status: 404 });
  expect((await saveStorePage(me, 'recall', 'Editor', { ...input, type: 'work' })).created).toBe(true);
  expect(await getStorePage(me, 'recall')).toMatchObject({ body: input.body, title: 'Recall' });
  await deleteStorePage(me, 'recall');
  expect(volume.files.get(path)?.text).toBe(original);
  expect((await listStore(me)).entries).toEqual([]);
});

test('a legacy personal edit is conditional on the original path and keeps same-name pages', async () => {
  const path = `${me.root}/mykortix/recall.md`;
  volume.put(path, '---\ntype: work\n---\n# Recall\n\nOriginal text');
  volume.put(`${me.root}/recall.md`, '---\ntype: work\n---\n# Recall\n\nDifferent page');
  const page = await getStorePage(me, 'recall');
  volume.beforeWrite = () => { volume.put(path, '# Recall\n\nConcurrent work'); };
  const edit = { ...input, type: 'work', etag: page.etag ?? undefined } as const;
  await expect(saveStorePage(me, 'recall', 'Editor', edit)).rejects.toMatchObject({ code: 'version_conflict' });
  expect((await getStorePage(me, 'recall')).body).toBe('Concurrent work');
  volume.beforeWrite = null;
  const current = await getStorePage(me, 'recall');
  expect((await saveStorePage(me, 'recall', 'Editor', { ...edit, etag: current.etag ?? undefined })).created).toBe(false);
  expect(volume.files.get(path)?.text).toContain(input.body);
  expect((await getStorePage(me, 'recall')).path).toBe(path);
  expect(volume.files.get(`${me.root}/recall.md`)?.text).toContain('Different page');
  expect(volume.files.size).toBe(2);
});

test('a legacy personal delete is conditional on the original path', async () => {
  const path = `${me.root}/mykortix/recall.md`;
  volume.put(path, '# Recall\n\nOriginal text');
  const page = await getStorePage(me, 'recall');
  volume.beforeWrite = () => { volume.put(path, '# Recall\n\nConcurrent work'); };
  await expect(deleteStorePage(me, 'recall', page.etag ?? undefined)).rejects.toMatchObject({ code: 'version_conflict' });
  expect((await getStorePage(me, 'recall')).body).toBe('Concurrent work');
  volume.beforeWrite = null;
  const current = await getStorePage(me, 'recall');
  await deleteStorePage(me, 'recall', current.etag ?? undefined);
  expect(volume.files.get(path)?.text).not.toContain('Concurrent work');
  expect(volume.files.size).toBe(1);
  await expect(getStorePage(me, 'recall')).rejects.toMatchObject({ status: 404 });

  const legacy = { ...me, root: `${me.root}/mykortix` };
  await expect(viewMyMemory(legacy, 'recall')).rejects.toMatchObject({ status: 404 });
  expect((await listMyMemory(legacy)).entries).toEqual([]);
  await expect(getPage(legacy, 'recall.md')).rejects.toMatchObject({ status: 404 });
  expect((await listPages(legacy)).pages).toEqual([]);
  const { migratePersonalStore } = await import('./store-migration');
  expect((await migratePersonalStore(me, false)).pages).toEqual([]);

  await expect(saveMyMemory(legacy, 'recall', 'Editor', { description: 'Restored', type: 'user', body: 'Restored note' })).resolves.toMatchObject({ created: true });
  expect((await getStorePage(me, 'recall')).body).toBe('Restored note');
});

test('index keeps complete lines within its budget and points to the omitted pages', async () => {
  await saveStorePage(wiki, 'pinned', 'Editor', { ...input, description: 'First item', pin: true });
  await saveStorePage(wiki, 'long-description', 'Editor', { ...input, description: 'x'.repeat(175) });
  const text = storeIndexText('Workspace wiki', 'kortix memory ls --store workspace', await listStore(wiki), 115);
  expect(text).toContain('- pinned — First item');
  expect(text).not.toContain('long-description');
  expect(text).toContain('1 more: `kortix memory ls --store workspace`');
  expect(text.length).toBeLessThanOrEqual(115);
});

test('legacy personal and nested DM pages resolve without a copy; same slugs get separate readable addresses', async () => {
  volume.put(`${me.root}/mykortix/tone.md`, '---\ntype: feedback\n---\n# Tone\n\nOld note');
  volume.put(`${me.root}/worker/archive/tone.md`, '# Tone\n\nAgent note');
  volume.put(`${me.root}/bots/bot.md`, '# Bot\n\nUnchanged');
  const { entries } = await listStore(me);
  expect(entries).toHaveLength(2);
  expect((await getStorePage(me, 'tone')).body).toBe('Old note');
  const worker = entries.find((entry) => entry.name !== 'tone');
  expect(worker?.name).toMatch(/^tone-[a-f0-9]+$/);
  expect((await getStorePage(me, worker?.name ?? '')).body).toBe('Agent note');
  await expect(getStorePage(me, 'bot')).rejects.toMatchObject({ status: 404 });
});


test('two wiki subfolders with the same slug keep separate readable pages', async () => {
  volume.put(`${wiki.root}/decisions/ship.md`, '# Ship\n\nDecision');
  volume.put(`${wiki.root}/playbooks/ship.md`, '# Ship\n\nPlaybook');
  const { entries } = await listStore(wiki);
  expect(entries.map((entry) => entry.name).sort()).toEqual(['ship', expect.stringMatching(/^ship-[a-f0-9]+$/)]);
  expect((await Promise.all(entries.map(async ({ name }) => (await getStorePage(wiki, name)).body))).sort()).toEqual(['Decision', 'Playbook']);
  const alias = entries.find(({ name }) => name !== 'ship')?.name ?? '';
  await deleteStorePage(wiki, 'ship');
  expect((await getStorePage(wiki, alias)).body).toBe('Playbook');
  expect((await saveStorePage(wiki, alias, 'Editor', input)).created).toBe(false);
  expect((await getStorePage(wiki, alias)).body).toBe(input.body);
  expect((await listStore(wiki)).entries.map(({ name }) => name)).toEqual([alias]);
});
