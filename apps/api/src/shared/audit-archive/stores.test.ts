import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { type ArchiveBucket, archiveOver, nextArchiveProblem } from './stores';

const FROM = '2026-12-07';
const hex = (body: string) => createHash('sha256').update(body).digest('hex');
const key = (week: string) => `audit/acc/${week.slice(0, 4)}/${week}.000.jsonl.gz`;

function bucket(mode: 'COMPLIANCE' | 'GOVERNANCE' | null = 'COMPLIANCE') {
  const objects = new Map<string, Buffer>();
  const self: ArchiveBucket & { objects: typeof objects; down: boolean } = {
    objects,
    down: false,
    lockMode: async () => mode,
    putLocked: async ({ key, body }) => (objects.has(key) ? 'exists' : (objects.set(key, body), 'created')),
    checksum: async (key) => (objects.has(key) ? createHash('sha256').update(objects.get(key)!).digest('base64') : null),
    getBytes: async (key) => objects.get(key) ?? null,
    list: async (prefix) => {
      if (self.down) throw new Error('unreachable');
      return [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key }));
    },
  };
  return self;
}
const write = (store: ArchiveBucket, key: string) =>
  store.putLocked({ key, body: Buffer.from(key), contentType: 'x', retainUntil: new Date(), mode: 'COMPLIANCE' });

describe('audit archive over two buckets', () => {
  test('each week goes to one bucket by its Monday, manifests with it, and back again after UNTIL', async () => {
    const [a, b] = [bucket(), bucket()];
    const archive = archiveOver(a, { bucket: b, fromWeek: FROM, untilWeek: '2026-12-21' });
    const weeks = ['2026-11-30', FROM, '2026-12-14', '2026-12-21'];
    for (const week of weeks) for (const k of [key(week), `audit/_manifest/${week}.json`]) await write(archive, k);
    expect([a.objects.size, b.objects.size]).toEqual([4, 4]);
    expect([...b.objects.keys()].every((k) => k.includes(FROM) || k.includes('2026-12-14'))).toBe(true);
    // A copy of a week in the other bucket is never listed twice.
    b.objects.set(key('2026-11-30'), Buffer.from('copy'));
    expect((await archive.list('audit/acc/')).map((o) => o.key).sort()).toEqual(weeks.map(key));
    expect(Buffer.from((await archive.getBytes(key('2026-11-30')))!).toString()).toBe(key('2026-11-30'));
    expect(() => archive.checksum('audit/acc/other')).toThrow('not an audit archive key');
  });

  test('an unreachable bucket fails the listing, whichever it is', async () => {
    for (const broken of [0, 1]) {
      const pair = [bucket(), bucket()];
      pair[broken]!.down = true;
      await expect(archiveOver(pair[0]!, { bucket: pair[1]!, fromWeek: FROM, untilWeek: null }).list('audit/acc/')).rejects.toThrow('unreachable');
    }
  });

  test('a week looked for in the wrong bucket is an error, not an empty week', async () => {
    const [a, b] = [bucket(), bucket()];
    const manifest = `audit/_manifest/${FROM}.json`;
    await write(archiveOver(a, null), manifest);
    await archiveOver(a, null).verify(manifest, hex(manifest));
    await expect(archiveOver(a, { bucket: b, fromWeek: FROM, untilWeek: null }).verify(manifest, hex(manifest))).rejects.toThrow('missing from');
    await expect(archiveOver(a, null).verify(manifest, hex('other'))).rejects.toThrow('different in');
  });

  test('the lock is the weaker of the two buckets', async () => {
    const mode = (a: Parameters<typeof bucket>[0], b: Parameters<typeof bucket>[0]) =>
      archiveOver(bucket(a), { bucket: bucket(b), fromWeek: FROM, untilWeek: null }).lockMode();
    expect(await Promise.all([mode('COMPLIANCE', 'COMPLIANCE'), mode('COMPLIANCE', 'GOVERNANCE'), mode('COMPLIANCE', null)])).toEqual(['COMPLIANCE', 'GOVERNANCE', null]);
  });

  test('settings are all unset, or complete with Mondays in order', () => {
    const unset = {
      AUDIT_ARCHIVE_BUCKET: 'a', AUDIT_ARCHIVE_NEXT_FROM_WEEK: '', AUDIT_ARCHIVE_NEXT_UNTIL_WEEK: '', AUDIT_ARCHIVE_NEXT_BUCKET: '',
      AUDIT_ARCHIVE_NEXT_REGION: '', AUDIT_ARCHIVE_NEXT_ENDPOINT: '', AUDIT_ARCHIVE_NEXT_ACCESS_KEY_ID: '', AUDIT_ARCHIVE_NEXT_SECRET_ACCESS_KEY: '',
    };
    const full = {
      ...unset, AUDIT_ARCHIVE_NEXT_FROM_WEEK: FROM, AUDIT_ARCHIVE_NEXT_BUCKET: 'b', AUDIT_ARCHIVE_NEXT_REGION: 'r',
      AUDIT_ARCHIVE_NEXT_ENDPOINT: 'https://s3.test', AUDIT_ARCHIVE_NEXT_ACCESS_KEY_ID: 'k', AUDIT_ARCHIVE_NEXT_SECRET_ACCESS_KEY: 's',
    };
    expect([nextArchiveProblem(unset), nextArchiveProblem(full)]).toEqual([null, null]);
    for (const bad of [
      { ...full, AUDIT_ARCHIVE_NEXT_SECRET_ACCESS_KEY: '' },
      { ...full, AUDIT_ARCHIVE_BUCKET: '' },
      { ...full, AUDIT_ARCHIVE_NEXT_FROM_WEEK: '2026-12-08' },
      { ...full, AUDIT_ARCHIVE_NEXT_FROM_WEEK: '2026-13-07' },
      { ...full, AUDIT_ARCHIVE_NEXT_UNTIL_WEEK: FROM },
      { ...unset, AUDIT_ARCHIVE_NEXT_UNTIL_WEEK: FROM },
    ]) expect(nextArchiveProblem(bad)).toBeString();
  });
});
