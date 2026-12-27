import { expect, test } from 'bun:test';
import postgres from 'postgres';
import { config } from '../config';
import { withStorageWrite } from './storage-drain';

test('pausing writes excludes new admissions and exposes unfinished work across replicas', async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || url !== config.DATABASE_URL) throw new Error('A matching isolated TEST_DATABASE_URL is required');
  const operator = postgres(url, { max: 1 });
  const settings = config as unknown as Record<string, unknown>;
  const previous = [settings.KORTIX_STORAGE_DRAIN, settings.KORTIX_STORAGE_BACKEND];
  const set = (phase: string) => operator`update kortix.platform_settings
    set value = to_jsonb(${phase}::text) where key = 'storage_write_phase'`;
  const count = async () => (await operator`select key from kortix.platform_settings
    where starts_with(key, 'storage_inflight:')`).length;
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let inserted = false;
  try {
    settings.KORTIX_STORAGE_DRAIN = 'enabled';
    settings.KORTIX_STORAGE_BACKEND = 'supabase';
    await operator`insert into kortix.platform_settings (key,value) values ('storage_write_phase','"supabase"')`;
    inserted = true;
    const upload = withStorageWrite(async () => {
      entered.resolve();
      await finish.promise;
    });
    await Promise.race([entered.promise, upload]);
    await set('paused');
    expect(await count()).toBe(1);
    const never = async () => { throw new Error('unexpected write'); };
    await expect(withStorageWrite(never)).rejects.toMatchObject({ status: 503 });
    finish.resolve();
    await upload;
    expect(await count()).toBe(0);
    await set('drain-signing');
    await expect(withStorageWrite(() => withStorageWrite(never, true))).rejects.toMatchObject({ status: 503 });
    expect(await count()).toBe(0);
    await set('s3');
    await expect(withStorageWrite(never)).rejects.toMatchObject({ status: 503 });
    settings.KORTIX_STORAGE_BACKEND = 's3';
    expect(await withStorageWrite(async () => 'ok')).toBe('ok');
    expect(await count()).toBe(0);
  } finally {
    finish.resolve();
    [settings.KORTIX_STORAGE_DRAIN, settings.KORTIX_STORAGE_BACKEND] = previous;
    if (inserted) await operator`delete from kortix.platform_settings where key = 'storage_write_phase'`;
    await operator.end();
  }
});
