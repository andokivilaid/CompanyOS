import { afterEach, expect, test } from 'bun:test';
import { FakeVolume } from '../__tests__/helpers/memory-fake-volume';
import type { DriveRow } from '../drives/service';
import { collect, listStore, searchStores, type StoreLayer } from './stores';
import { setVolumeOpsForTests } from './volume-ops';

afterEach(() => setVolumeOpsForTests(null));

for (const personal of ['private', 'shared'] as const) {
  test(`shared turn headers recheck unversioned page visibility after ${personal} cache warming`, async () => {
    const volume = new FakeVolume();
    const layer: StoreLayer = {
      store: 'me', agent: null, personal, key: 'person', scope: 'dm', name: 'Personal',
      drive: { driveId: `turn-privacy-${personal}` } as DriveRow, projectId: 'demo', spaceId: null,
      root: '/Users/person/Memory', skip: [], agentFolder: null, canWrite: true, readOnly: false, isDefault: false,
    };
    setVolumeOpsForTests(volume);
    const path = `${layer.root}/sensitive.md`;
    const before = '---\ntype: profile\ndescription: hidden canary\n---\n# Hidden';
    const after = before.replace('profile', 'feedback');
    // Equal byte length and mtime reproduce a Disk edit with no listed version.
    const initial = `${before}\n`;
    expect(Buffer.byteLength(initial)).toBe(Buffer.byteLength(after));
    volume.put(path, initial);
    const mtime = volume.files.get(path)!.mtime;
    expect((await listStore(layer, collect(layer, true))).entries).toHaveLength(1);
    volume.put(path, after);
    volume.files.get(path)!.mtime = mtime;
    const shared = { ...layer, personal: 'shared' as const };
    expect((await listStore(shared)).entries).toHaveLength(0);
    expect((await listStore(shared, collect(shared, true))).entries).toHaveLength(0);
  });
}

test('a warm shared listing of a Disk reads again only the pages it would show', async () => {
  const volume = new FakeVolume();
  const layer: StoreLayer = {
    store: 'me', agent: null, personal: 'shared', key: 'person', scope: 'dm', name: 'Personal',
    drive: { driveId: 'turn-shared-reads' } as DriveRow, projectId: 'demo', spaceId: null,
    root: '/Users/person/Memory', skip: [], agentFolder: null, canWrite: true, readOnly: false, isDefault: false,
  };
  setVolumeOpsForTests(volume);
  volume.put(`${layer.root}/about.md`, '---\ntype: profile\n---\n# About');
  for (let i = 0; i < 40; i++) volume.put(`${layer.root}/private-${i}.md`, '---\ntype: feedback\n---\n# Private');
  await collect(layer, true);
  const read = volume.read.bind(volume);
  const paths: string[] = [];
  volume.read = async (drive, path) => { paths.push(path); return read(drive, path); };
  expect((await listStore(layer, collect(layer, true))).entries.map(({ name }) => name)).toEqual(['about']);
  expect(paths).toEqual([`${layer.root}/about.md`]);
});

for (const versioned of [true, false]) {
  test(`search observes equal-size mounted edits with unchanged mtime (${versioned ? 'versioned' : 'unversioned'})`, async () => {
    const volume = new FakeVolume();
    const layer: StoreLayer = {
      store: 'workspace', agent: null, personal: 'none', key: 'company', scope: 'company', name: 'Wiki',
      drive: { driveId: `search-freshness-${versioned}` } as DriveRow, projectId: 'demo', spaceId: null,
      root: '/Project/Memory', skip: [], agentFolder: null, canWrite: true, readOnly: false, isDefault: false,
    };
    if (versioned) {
      const list = volume.list.bind(volume);
      volume.list = async (drive, folder) => (await list(drive, folder)).map((entry) => ({
        ...entry, version: volume.files.get(entry.path)?.version,
      }));
    }
    setVolumeOpsForTests(volume);
    const path = `${layer.root}/canary.md`;
    volume.put(path, '# Canary\n\ncanary-visible');
    const original = volume.files.get(path)!;
    expect((await searchStores([layer], 'canary')).hits[0]?.snippet).toBe('canary-visible');
    volume.put(path, '# Canary\n\ncanary-updated');
    volume.files.get(path)!.mtime = original.mtime;
    expect((await searchStores([layer], 'canary')).hits[0]?.snippet).toBe('canary-updated');
    expect((await searchStores([layer], 'canary-updated')).hits).toHaveLength(1);
    expect((await searchStores([layer], 'canary-visible')).hits).toHaveLength(0);
  });
}
