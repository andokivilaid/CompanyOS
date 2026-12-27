#!/usr/bin/env bun
/** Opt-in SharedFS contract check. See the Workspace Volume cutover runbook. */
import assert from 'node:assert/strict';

const env = (key: string) => process.env[`WORKSPACE_VOLUME_TEST_${key}`]?.trim() ?? '';
const DEV = 'https://api-dev.platinum.dev';
const TTL_SECONDS = 900;

function settings() {
  assert(env('CONFIRM') === 'synthetic', 'set WORKSPACE_VOLUME_TEST_CONFIRM=synthetic');
  const args = process.argv.slice(2);
  assert(args.length === 0 || (args.length === 1 && args[0] === '--preflight'), 'only --preflight is supported');
  const origin = env('ORIGIN');
  const loopback = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin) && Number(origin.split(':').at(-1)) <= 65535;
  assert(origin === DEV || loopback, 'origin must be Platinum Dev or loopback (http://127.0.0.1:<port>)');
  const token = env('TOKEN');
  const orgId = env('ORG_ID');
  const template = env('TEMPLATE');
  const region = env('REGION');
  const contact = env('CONTACT');
  assert(token && !token.startsWith('encrypted:') && orgId && template && region, 'set dedicated TOKEN, ORG_ID, TEMPLATE and REGION');
  if (origin === DEV) assert(/^[^\s@()]+@[^\s@()]+\.[^\s@()]+$/.test(contact), 'set CONTACT to an operator contact email');
  return { origin, token, orgId, template, region, contact, preflightOnly: args[0] === '--preflight' };
}

type Settings = ReturnType<typeof settings>;
type Volume = { id: string; name: string; region: string; type: string };
type Sandbox = {
  id: string;
  name: string;
  state: string;
  region: string;
  expires_at: string;
  volume_mounts?: { volume_id: string; mount_path: string; state: string }[];
};

function client(config: Settings) {
  return async (label: string, path: string, expected: number[], init?: RequestInit, timeout = 15_000) => {
    const headers = new Headers(init?.headers);
    headers.set('Authorization', `Bearer ${config.token}`);
    headers.set('User-Agent', `CompanyOS-workspace-volume-test/1.0${config.contact ? ` (contact: ${config.contact})` : ''}`);
    let res: Response;
    try {
      res = await fetch(config.origin + path, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
    } catch {
      throw new Error(`${label}: transport failure or timeout`);
    }
    if (!expected.includes(res.status)) {
      await res.body?.cancel();
      throw new Error(`${label}: HTTP ${res.status}, expected ${expected.join(' or ')}`);
    }
    return res;
  };
}

const jsonPost = (body: object): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const q = (path: string) => new URLSearchParams({ path });

// A server or a proxy can return arbitrary bodies. Do not copy any of those bytes into logs.
async function json<T>(res: Response): Promise<T> {
  try { return await res.json(); } catch { throw new Error('provider response was not valid JSON'); }
}

async function textIs(res: Response, expected: string): Promise<boolean> {
  try { return (await res.text()) === expected; } catch { throw new Error('could not read provider response bytes'); }
}

async function until(label: string, probe: () => Promise<boolean>) {
  const end = Date.now() + 30_000;
  do {
    if (await probe()) return;
    await Bun.sleep(500);
  } while (Date.now() < end);
  throw new Error(`${label}: timed out waiting for the expected state`);
}

async function check(config: Settings, request: ReturnType<typeof client>) {
  const name = `kws-check-${crypto.randomUUID()}`;
  let volumePath: string | undefined;
  let sandboxPath: string | undefined;
  let volumeOutcomeUnknown = false;
  let sandboxOutcomeUnknown = false;
  let failures = 0;
  const step = async (label: string, fn: () => Promise<void>, required = false) => {
    try { await fn(); } catch (error) {
      const detail = `${label}: ${error instanceof Error ? error.message : 'check failed'}`;
      if (required) throw new Error(detail);
      failures++;
      console.error(`FAIL ${detail}`);
      return;
    }
    console.log(`PASS ${label}`);
  };
  const read = (path: string, expected = [200], range?: string) =>
    request('read file', `${volumePath}/files/content?${q(path)}`, expected, { headers: range ? { Range: range } : {} });
  const write = (path: string, body: string, ifMatch?: string, expected = [200, 201]) =>
    request('write file', `${volumePath}/files/content?${q(path)}&overwrite=${Boolean(ifMatch)}`, expected, {
      method: 'PUT', body, headers: { 'Content-Type': 'application/octet-stream', ...(ifMatch ? { 'If-Match': ifMatch } : {}) },
    });
  const exec = async (command: string, timeout = 10_000) => {
    const res = await request('guest exec', `${sandboxPath}/exec`, [200], jsonPost({ cmd: ['sh', '-ec', command], timeout_ms: timeout }), timeout + 5_000);
    const { result } = await json<{ result?: { exit_code?: number; stdout?: string } }>(res);
    assert(result?.exit_code === 0, 'guest command failed');
    return result?.stdout ?? '';
  };
  const status = async () => json<Sandbox>(await request('sandbox state', `${sandboxPath}`, [200]));
  const isMounted = (box: Sandbox, volumeId: string) => box.state === 'running' && box.volume_mounts?.some(
    (mount) => mount.volume_id === volumeId && mount.mount_path === '/workspace' && mount.state === 'mounted',
  ) === true;

  console.log(`FIXTURE ${name} (one SharedFS volume, one sandbox with a ${TTL_SECONDS}s TTL)`);
  try {
    volumeOutcomeUnknown = true;
    const created = await request('create shared fixture volume', '/v1/volumes', [201, 409], jsonPost({ name, type: 'sharedfs', region: config.region }));
    if (created.status === 409) {
      volumeOutcomeUnknown = false;
      await created.body?.cancel();
      throw new Error('fixture name collision; no existing volume was changed');
    }
    const volume = await json<Volume>(created);
    assert(volume.name === name && /^vol_[\w-]+$/.test(volume.id), 'unexpected volume identity');
    volumePath = `/v1/volumes/${volume.id}`;
    volumeOutcomeUnknown = false;
    assert(volume.type === 'sharedfs' && volume.region === config.region, 'fixture is not SharedFS in the designated region');

    await step('never-booted upload and read', async () => {
      await (await write('/pre.txt', 'prior-boot')).body?.cancel();
      assert(await textIs(await read('/pre.txt'), 'prior-boot'), 'uploaded bytes differ');
    }, true);
    await step('never-booted byte range', async () => {
      const range = await read('/pre.txt', [206], 'bytes=0-4');
      const bodyMatches = await textIs(range, 'prior');
      assert(range.headers.get('content-range') === 'bytes 0-4/10' && bodyMatches, 'range or bytes differ');
    });

    sandboxOutcomeUnknown = true;
    const started = await request('boot fixture sandbox', '/v1/sandboxes?wait_for_state=running&wait_timeout_ms=60000', [200, 201, 202, 409], {
      ...jsonPost({ name, template: config.template, region: config.region, ttl_seconds: TTL_SECONDS,
        auto_stop_minutes: 5, auto_resume: false, backup_interval_min: 0,
        volumes: { '/workspace': { volume: volume.id, share: 'private', required: true } } }),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': name },
    }, 70_000);
    if (started.status === 409) {
      await started.body?.cancel();
      throw new Error('fixture sandbox create reported a conflict; no create will be replayed');
    }
    const box = await json<Sandbox>(started);
    assert(box.name === name && /^sbx_[\w-]+$/.test(box.id), 'unexpected sandbox identity');
    sandboxPath = `/v1/sandboxes/${box.id}`;
    sandboxOutcomeUnknown = false;
    const expiresIn = Date.parse(box.expires_at) - Date.now();
    assert(box.region === config.region && expiresIn > 0 && expiresIn <= (TTL_SECONDS + 30) * 1000, 'fixture region or TTL was not confirmed');
    await until('sandbox running with the exact fixture volume', async () => isMounted(await status(), volume.id));

    await step('mount identity and pre-boot file', async () => {
      assert(await exec('grep -q " /workspace " /proc/self/mountinfo; cat /workspace/pre.txt') === 'prior-boot', 'pre-boot upload missing from the mount');
    }, true);
    await step('live API-to-guest and guest-to-API writes', async () => {
      await (await request('mkdir', `${volumePath}/files/folder`, [200, 201, 204], jsonPost({ path: '/scratch' }))).body?.cancel();
      await (await write('/scratch/from-api.txt', 'from-api')).body?.cancel();
      const out = await exec('cat /workspace/scratch/from-api.txt; printf from-guest > /workspace/scratch/from-guest.txt');
      assert(out === 'from-api', 'live API write not visible in the mount');
      assert(await textIs(await read('/scratch/from-guest.txt'), 'from-guest'), 'guest write not visible to the API');
    }, true);
    await step('folder metadata paginates without duplicate entries', async () => {
      type Page = { entries?: { path: string }[]; next_cursor?: string };
      const listing = `${volumePath}/files?${q('/scratch')}&recursive=false&limit=1`;
      const first = await json<Page>(await request('list files', listing, [200]));
      assert(first.entries?.length === 1 && first.next_cursor, 'first page did not return one entry and a cursor');
      const next = await json<Page>(await request('list next page', `${listing}&cursor=${encodeURIComponent(first.next_cursor)}`, [200]));
      const paths = [...first.entries, ...(next.entries ?? [])].map((e) => e.path).sort();
      assert(paths.join('|') === '/scratch/from-api.txt|/scratch/from-guest.txt' && !next.next_cursor, 'listing did not terminate with both fixture files, once each');
    });
    await step('only one of two API saves from the same ETag wins', async () => {
      const file = '/scratch/from-api.txt';
      const initial = await read(file);
      const version = initial.headers.get('etag');
      await initial.body?.cancel();
      assert(version, 'file reads must return an ETag');
      const candidates = ['first', 'second'];
      const results = await Promise.allSettled(candidates.map(async (text) => {
        const res = await write(file, text, version, [200, 201, 409, 412]);
        await res.body?.cancel();
        return res.ok;
      }));
      const refused = results.find((result) => result.status === 'rejected');
      if (refused) throw refused.reason;
      const wins = results.flatMap((result, index) => result.status === 'fulfilled' && result.value ? [candidates[index]] : []);
      assert(wins.length === 1, 'exactly one same-version writer must win');
      const latest = await read(file);
      const savedVersion = latest.headers.get('etag');
      assert(savedVersion && savedVersion !== version, 'write must advance the ETag');
      assert(await textIs(latest, wins[0] ?? ''), 'winning bytes do not match');
      const guestReopen = await exec('cat /workspace/scratch/from-api.txt');
      assert(guestReopen === wins[0], 'guest reopened stale bytes after API overwrite');
    });
    await step('a guest edit invalidates an earlier API ETag', async () => {
      const file = '/scratch/from-api.txt';
      const beforeGuest = await read(file);
      const version = beforeGuest.headers.get('etag');
      await beforeGuest.body?.cancel();
      assert(version, 'file reads must return an ETag');
      await exec('printf guest-edit > /workspace/scratch/from-api.txt');
      await (await write(file, 'stale-api', version, [409, 412])).body?.cancel();
      assert(await textIs(await read(file), 'guest-edit'), 'stale save overwrote guest bytes');
    });
    await step('rename and delete do not resurrect a path held open by the guest', async () => {
      // The provider may tear down the command's process group when exec returns.
      // Keep that exec in flight while the API moves and unlinks its open files.
      const guest = exec(`exec 3<>/workspace/scratch/from-api.txt 4<>/workspace/scratch/from-guest.txt
        printf ready > /workspace/race-ready
        i=0; while [ ! -f /workspace/race-release ] && [ "$i" -lt 600 ]; do i=$((i + 1)); sleep 0.1; done
        [ -f /workspace/race-release ]; printf guest-late >&3; printf unlinked >&4`, 65_000);
      const api = async () => {
        await until('guest holds source and delete descriptors', async () => textIs(await read('/race-ready', [200, 404]), 'ready'));
        await (await request('rename', `${volumePath}/files/move`, [200, 201, 204], jsonPost({ src: '/scratch/from-api.txt', dst: '/scratch/renamed.txt', overwrite: false }))).body?.cancel();
        await (await request('delete', `${volumePath}/files?${q('/scratch/from-guest.txt')}&recursive=false`, [200, 204], { method: 'DELETE' })).body?.cancel();
        await (await write('/race-release', 'go')).body?.cancel();
      };
      const [guestResult, apiResult] = await Promise.allSettled([guest, api()]);
      if (apiResult.status === 'rejected') throw apiResult.reason;
      if (guestResult.status === 'rejected') throw guestResult.reason;
      assert(await textIs(await read('/scratch/renamed.txt'), 'guest-late'), 'renamed file lost the guest write');
      await (await read('/scratch/from-api.txt', [404])).body?.cancel();
      await (await read('/scratch/from-guest.txt', [404])).body?.cancel();
    });
    await step('workspace links and executable mode', async () => {
      const text = await exec('cd /workspace; printf chmod > executable; chmod 755 executable; ln executable hardlink; ln -s executable symlink; test executable -ef hardlink; test -x hardlink; test -L symlink; cat symlink');
      assert(text === 'chmod', 'guest lost link or mode semantics');
      assert(await textIs(await read('/hardlink'), 'chmod'), 'hardlink not readable through the API');
    });
    await step('stopped CRUD without waking compute; same mount sees changes on explicit resume', async () => {
      await (await request('stop fixture', `${sandboxPath}/stop`, [200, 202], { method: 'POST' })).body?.cancel();
      await until('sandbox stopped', async () => (await status()).state === 'stopped');
      await (await write('/post.txt', 'after-stop')).body?.cancel();
      assert(await textIs(await read('/post.txt'), 'after-stop'), 'write while stopped did not read back');
      await (await request('delete while stopped', `${volumePath}/files?${q('/pre.txt')}&recursive=false`, [200, 204], { method: 'DELETE' })).body?.cancel();
      await (await read('/pre.txt', [404])).body?.cancel();
      assert((await status()).state === 'stopped', 'volume file operations did not leave the sandbox stopped');
      await (await request('explicit fixture resume', `${sandboxPath}/start`, [200, 202], { method: 'POST' }, 60_000)).body?.cancel();
      await until('sandbox resumed with the exact fixture volume', async () => isMounted(await status(), volume.id));
      const out = await exec('grep -q " /workspace " /proc/self/mountinfo; test ! -e /workspace/pre.txt; cat /workspace/post.txt');
      assert(out === 'after-stop', 'resumed mount did not reflect the stopped changes');
    });
    if (failures) throw new Error(`${failures} Workspace Volume contract check(s) failed`);
  } finally {
    const errors: string[] = [];
    const remove = async (label: string, path: string) => {
      try {
        await (await request(`delete ${label}`, path, [200, 202, 204, 404], { method: 'DELETE' })).body?.cancel();
        await until(`${label} absent`, async () => {
          const res = await request(`confirm ${label} absent`, path, [200, 404, 410]);
          await res.body?.cancel();
          return res.status === 404 || res.status === 410;
        });
      } catch (error) { errors.push(error instanceof Error ? error.message : label); }
    };
    if (sandboxPath) await remove('sandbox', sandboxPath);
    if (volumePath) await remove('volume', volumePath);
    if (sandboxOutcomeUnknown || volumeOutcomeUnknown || errors.length) {
      console.error(`CLEANUP UNCONFIRMED for ${name}. Inspect only this fixture in the test organization. The sandbox create requested a ${TTL_SECONDS}s TTL.`);
      if (errors.length) console.error(errors.join('; '));
      process.exitCode = 1;
    } else if (volumePath) {
      console.log(`CLEANUP ${sandboxPath ? 'sandbox and volume' : 'volume'} absent`);
    }
  }
}

let config: Settings;
let request: ReturnType<typeof client>;
try {
  config = settings();
  request = client(config);
  const { orgId } = await json<{ orgId?: string }>(await request('preflight identity', '/v1/me', [200]));
  assert(orgId === config.orgId, 'credential did not match the designated test organization');
} catch (error) {
  console.error(`BLOCKED: ${error instanceof Error ? error.message : 'preflight failed'}`);
  process.exit(2);
}
if (config.preflightOnly) {
  console.log('PASS provider preflight (designated organization; no fixture created)');
  process.exit(0);
}
try {
  await check(config, request);
  if (!process.exitCode) console.log('PASS Workspace Volume provider contract (fresh SharedFS fixture)');
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : 'provider check failed'}`);
  process.exitCode = 1;
}
