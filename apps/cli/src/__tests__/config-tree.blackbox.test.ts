import { cliCommand } from './support/cli-command.ts';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

// Black box: the real `kortix` process in a session's workspace files (One Tree
// Plan P2), against a fake API that keeps versions in memory: the tree routes,
// `POST /config/changes` with the server's conflict rule, and the raw file
// route. Synthetic ids only.

const PROJECT_ID = '5a1e0c0a-0000-4000-8000-00000000c1f1';
const SESSION_ID = '5a1e0c0b-0000-4000-8000-00000000c1f3';
const TOKEN = 'kortix_pat_synthetic_tree_cli';
const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const VIEW = 'a'.repeat(64);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0xc3, 0x28]);
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

type Files = Record<string, Buffer>;
interface Sent {
  files: Array<{ path: string; content?: string; content_base64?: string; mode?: string }>;
  removes: string[];
  base: string;
  message: string;
}
let tmp: string;
let server: ReturnType<typeof Bun.serve>;
let versions: Files[];
let posted: Sent[];
let requests: string[];
let answerChange: ((sent: Sent) => Response | null) | null;
/** How many times the tree route answers 503 `config_tree_building` first. */
let building: number;
let treeRoute: boolean;
/** The tree route answers 500 once anything was saved. */
let treeBreaksAfterSave: boolean;

const text = (value: string) => Buffer.from(value);
const head = () => versions.at(-1)!;
const ws = `/v1/workspaces/${PROJECT_ID}`;
const land = (changes: Record<string, string | null>) => {
  const next = { ...head() };
  for (const [path, value] of Object.entries(changes)) {
    if (value === null) delete next[path];
    else next[path] = text(value);
  }
  versions.push(next);
};

/** A `tar.gz` as the API builds it. */
function archive(files: Files): Buffer {
  const parts: Buffer[] = [];
  for (const [path, body] of Object.entries(files)) {
    const h = Buffer.alloc(512);
    h.write(path, 0);
    h.write(body.length.toString(8).padStart(11, '0'), 124);
    h.write('0', 156);
    parts.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

const refusal = (status: number, code: string, extra: object = {}) => Response.json({ status: 'refused', http_status: status, code, error: `synthetic ${code}`, ...extra }, { status });

function startApi() {
  return Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push(`${req.method} ${url.pathname}`);
      if (req.headers.get('authorization') !== `Bearer ${TOKEN}`) return Response.json({ error: 'unauthenticated' }, { status: 401 });
      if (treeRoute && url.pathname === `${ws}/sessions/${SESSION_ID}/config-tree`) {
        if (treeBreaksAfterSave && posted.length) return Response.json({ error: 'synthetic outage' }, { status: 500 });
        if (building-- > 0) return Response.json({ error: 'building', code: 'config_tree_building' }, { status: 503, headers: { 'Retry-After': '0' } });
        const asked = (await req.json()) as { since?: string; view?: string };
        const now = head();
        const list = (files: Files) => Object.entries(files).map(([path, bytes]) => [path, path.endsWith('.sh') ? '100755' : '100644', sha(bytes), bytes.length]);
        const at = { version: V(versions.length), view: VIEW, complete: true };
        const since = versions.findIndex((_, i) => V(i + 1) === asked.since);
        if (asked.view !== VIEW || since < 0) return Response.json({ status: 'full', ...at, files: list(now), archive: `${ws}/archive` });
        if (since === versions.length - 1) return Response.json({ status: 'current', version: at.version, view: VIEW });
        const old = versions[since]!;
        const changed = Object.fromEntries(Object.entries(now).filter(([path, bytes]) => !old[path]?.equals(bytes)));
        return Response.json({ status: 'changes', since: asked.since, ...at, files: list(changed), removed: Object.keys(old).filter((path) => !now[path]), archive: `${ws}/archive` });
      }
      if (url.pathname === `${ws}/archive`) return new Response(new Uint8Array(archive(head())));
      if (url.pathname === `${ws}/files/raw`) {
        const bytes = versions[Number(url.searchParams.get('ref')!.slice(3)) - 1]?.[url.searchParams.get('path')!];
        return bytes ? new Response(new Uint8Array(bytes)) : Response.json({ error: 'File not found' }, { status: 404 });
      }
      if (req.method === 'POST' && url.pathname === `${ws}/config/changes`) {
        const body = (await req.json()) as Sent;
        posted.push(body);
        const special = answerChange?.(body);
        if (special) return special;
        const base = versions[Number(body.base.slice(3)) - 1]!;
        const moved = [...body.files.map((f) => f.path), ...body.removes].filter((path) => (base[path] ?? null) !== (head()[path] ?? null) && !(base[path] && head()[path]?.equals(base[path]!)));
        if (moved.length) return refusal(409, 'config_conflict', { files: moved });
        const next = { ...head() };
        for (const f of body.files) next[f.path] = f.content_base64 === undefined ? text(f.content!) : Buffer.from(f.content_base64, 'base64');
        for (const path of body.removes) delete next[path];
        versions.push(next);
        return Response.json({ status: 'applied', version: { id: V(versions.length) }, noop: false });
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });
}

async function kortix(args: string[], cwd = join(tmp, 'ws'), extra: Record<string, string> = {}) {
  const proc = Bun.spawn({
    cmd: [...cliCommand, ...args],
    cwd,
    env: {
      PATH: process.env.PATH!,
      HOME: tmp,
      NO_COLOR: '1',
      KORTIX_NO_UPDATE_CHECK: '1',
      KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
      KORTIX_CONFIG_FILE: join(tmp, 'cli-config.json'),
      KORTIX_API_URL: `http://127.0.0.1:${server.port}`,
      KORTIX_TOKEN: TOKEN,
      KORTIX_PROJECT_ID: PROJECT_ID,
      KORTIX_SESSION_ID: SESSION_ID,
      KORTIX_FEATURE_FLAGS: 'config_volume,path_access,config_one_tree',
      KORTIX_WORKSPACE: join(tmp, 'ws'),
      KORTIX_CONFIG_READS_PER_SECOND: '1000',
      ...extra,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

const at = (path: string) => join(tmp, 'ws', path);
const put = (path: string, value: string | Buffer) => (mkdirSync(dirname(at(path)), { recursive: true }), writeFileSync(at(path), value));
const get = (path: string) => (existsSync(at(path)) ? readFileSync(at(path), 'utf8') : null);

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'kortix-tree-cli-'));
  mkdirSync(join(tmp, 'ws'));
  writeFileSync(join(tmp, 'cli-config.json'), JSON.stringify({ active: 'cloud', hosts: {} }));
  versions = [{ 'kortix.yaml': text('a: 1\n'), 'agents/w.md': text('W1\n'), 'apps/site/index.ts': text('one\ntwo\n'), 'apps/site/logo.png': PNG, 'old.md': text('old\n'), '.gitignore': text('dist/\n') }];
  posted = [];
  requests = [];
  answerChange = null;
  building = 0;
  treeRoute = true;
  treeBreaksAfterSave = false;
  server = startApi();
});
afterEach(() => {
  server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

describe('kortix config with no folder, in a session with the workspace files', () => {
  test('pull lays the tree out, waits while the API builds it, and keeps scratch files that were there', async () => {
    building = 2;
    put('notes.txt', 'scratch\n');
    const ran = await kortix(['config', 'pull']);
    expect([ran.code, ran.stderr]).toEqual([0, '']);
    expect(ran.stdout).toContain(`At version ${V(1)}: 6 written, 0 removed, 1 of your edits kept.`);
    expect([get('apps/site/index.ts'), get('notes.txt')]).toEqual(['one\ntwo\n', 'scratch\n']);
    expect(readFileSync(at('apps/site/logo.png')).equals(PNG)).toBe(true);
    expect(existsSync(at('.kortix/config-state.json'))).toBe(false);
  });

  test('push saves edits, new files (an image, a script) and deletions as one version, and leaves out what is ignored; a second push sends nothing', async () => {
    await kortix(['config', 'pull']);
    put('apps/site/index.ts', 'one\n2\n');
    put('apps/site/new.png', Buffer.concat([PNG, PNG]));
    put('apps/site/run.sh', '#!/bin/sh\n');
    chmodSync(at('apps/site/run.sh'), 0o755);
    unlinkSync(at('old.md'));
    for (const path of ['dist/out.js', 'node_modules/x/index.js', 'memory/note.md', 'agents/w.md.mine', '.kortix/link.json']) put(path, 'never\n');

    const status = await kortix(['config', 'status'], at('apps/site'));
    expect([status.code, status.stdout]).toEqual([0, `At version ${V(1)}.\n  added    apps/site/new.png\n  added    apps/site/run.sh\n  changed  apps/site/index.ts\n  removed  old.md\n`]);

    const pushed = await kortix(['config', 'push', '-m', 'synthetic: site'], at('apps/site'));
    expect([pushed.code, pushed.stderr]).toEqual([0, '']);
    expect(pushed.stdout).toContain(`Saved version ${V(2)}: 3 written, 1 removed.`);
    expect(posted).toEqual([
      {
        files: [
          { path: 'apps/site/index.ts', content: 'one\n2\n', mode: '100644' },
          { path: 'apps/site/new.png', content_base64: Buffer.concat([PNG, PNG]).toString('base64'), mode: '100644' },
          { path: 'apps/site/run.sh', content: '#!/bin/sh\n', mode: '100755' },
        ],
        removes: ['old.md'],
        base: V(1),
        message: 'synthetic: site',
      },
    ]);
    const again = await kortix(['config', 'push']);
    expect([again.code, again.stdout]).toEqual([0, `Nothing to push: the files equal version ${V(2)}.\n`]);
    expect(posted).toHaveLength(1);
  });

  test('chmod alone is a change: status and diff show it, push saves it, and a second push sends nothing', async () => {
    await kortix(['config', 'pull']);
    chmodSync(at('apps/site/index.ts'), 0o755);
    expect((await kortix(['config', 'status'])).stdout).toBe(`At version ${V(1)}.\n  changed  apps/site/index.ts\n`);
    expect((await kortix(['config', 'diff'])).stdout).toContain('old mode 100644\nnew mode 100755\n');
    const pushed = await kortix(['config', 'push', '-m', 'x']);
    expect([pushed.code, posted.map((sent) => sent.files)]).toEqual([0, [[{ path: 'apps/site/index.ts', content: 'one\ntwo\n', mode: '100755' }]]]);
    expect((await kortix(['config', 'push'])).stdout).toContain('Nothing to push');
    expect(posted).toHaveLength(1);
  });

  test("push brings in others' saves first, and saves on top of them", async () => {
    await kortix(['config', 'pull']);
    put('apps/site/index.ts', 'mine\n');
    land({ 'agents/w.md': 'W2\n', 'old.md': null });
    const ran = await kortix(['config', 'push', '-m', 'x']);
    expect([ran.code, posted.map((p) => [p.base, p.files.length, p.removes])]).toEqual([0, [[V(2), 1, []]]]);
    expect([get('agents/w.md'), get('old.md')]).toEqual(['W2\n', null]);
    expect(head()['agents/w.md']!.toString()).toBe('W2\n');
  });

  test('a file changed on both sides: yours stays as .mine, the workspace’s is in place, nothing is sent, exit 1; after the merge a push saves', async () => {
    await kortix(['config', 'pull']);
    put('agents/w.md', 'mine\n');
    put('apps/site/index.ts', 'also mine\n');
    land({ 'agents/w.md': 'theirs\n' });
    const ran = await kortix(['config', 'push']);
    expect([ran.code, posted.length]).toEqual([1, 0]);
    expect(ran.stderr).toContain('agents/w.md');
    expect([get('agents/w.md'), get('agents/w.md.mine'), get('apps/site/index.ts')]).toEqual(['theirs\n', 'mine\n', 'also mine\n']);
    put('agents/w.md', 'both\n');
    const merged = await kortix(['config', 'push']);
    expect([merged.code, posted.at(-1)!.files.map((f) => f.path)]).toEqual([0, ['agents/w.md', 'apps/site/index.ts']]);
  });

  test('a save that lands between the sync and the push (409): the same, with .mine', async () => {
    await kortix(['config', 'pull']);
    put('agents/w.md', 'mine\n');
    answerChange = () => {
      answerChange = null;
      land({ 'agents/w.md': 'theirs\n' });
      return refusal(409, 'config_conflict', { files: ['agents/w.md'] });
    };
    const ran = await kortix(['config', 'push']);
    expect([ran.code, get('agents/w.md'), get('agents/w.md.mine'), versions.length]).toEqual([1, 'theirs\n', 'mine\n', 2]);
  });

  test('the tree route fails right after a save: saved is saved, and a later save of others to that file arrives as to any other', async () => {
    await kortix(['config', 'pull']);
    put('agents/w.md', 'W2\n');
    treeBreaksAfterSave = true;
    expect((await kortix(['config', 'push'])).code).toBe(0);
    expect((await kortix(['config', 'status'])).stdout).toContain('No local changes.');
    treeBreaksAfterSave = false;
    land({ 'agents/w.md': 'W3\n' });
    const ran = await kortix(['config', 'pull']);
    expect([ran.code, ran.stdout.includes('push will ask'), get('agents/w.md')]).toEqual([0, false, 'W3\n']);
  });

  test('a file you deleted that changed in the workspace comes back, and the push stops', async () => {
    await kortix(['config', 'pull']);
    unlinkSync(at('old.md'));
    land({ 'old.md': 'newer\n' });
    const ran = await kortix(['config', 'push']);
    expect([ran.code, get('old.md'), existsSync(at('old.md.mine')), posted.length]).toEqual([1, 'newer\n', false, 0]);
  });

  test('held for a person: exit 3 with the change request; the edits stay unsaved here', async () => {
    await kortix(['config', 'pull']);
    put('agents/w.md', 'W2\n');
    answerChange = () =>
      Response.json({ status: 'held', held: true, change_request: { cr_id: 'cr-1', number: 9, url: 'https://kortix.example.test/review?id=cr-1' }, message: 'Nothing was saved yet: a person must merge change request #9.' }, { status: 202 });
    const ran = await kortix(['config', 'push']);
    expect([ran.code, ran.stdout + ran.stderr]).toEqual([3, expect.stringContaining('#9')]);
    expect((await kortix(['config', 'status'])).stdout).toContain('changed  agents/w.md');
  });

  test('a refusal for a missing right names the files and --only; --only saves the rest, from any folder', async () => {
    await kortix(['config', 'pull']);
    put('agents/w.md', 'W2\n');
    put('apps/site/index.ts', 'x\n');
    answerChange = (sent) => (sent.files.some((f) => f.path === 'agents/w.md') ? refusal(403, 'config_level_insufficient', { paths: ['agents/w.md'] }) : null);
    const ran = await kortix(['config', 'push']);
    expect([ran.code, ran.stderr]).toEqual([1, expect.stringMatching(/Files: agents\/w\.md[\s\S]*--only/)]);
    const part = await kortix(['config', 'push', '--only', 'site', '-m', 'part'], at('apps'));
    expect([part.code, posted.at(-1)!.files.map((f) => f.path)]).toEqual([0, ['apps/site/index.ts']]);
    expect((await kortix(['config', 'status'])).stdout).toBe(`At version ${V(2)}.\n  changed  agents/w.md\n`);
  });

  test('more than one save holds: nothing is sent, and the folders are named with their counts', async () => {
    await kortix(['config', 'pull']);
    for (let i = 0; i < 501; i++) put(`apps/site/gen/f${i}.txt`, 'x');
    put('docs/a.md', 'a\n');
    const ran = await kortix(['config', 'push']);
    expect([ran.code, posted.length]).toEqual([1, 0]);
    expect(ran.stderr).toContain('at most 500 files and 25 MB; this one has 502 files');
    expect(ran.stderr).toMatch(/501 files .* apps\/site\n/);
    expect((await kortix(['config', 'push', '--only', 'docs'])).code).toBe(0);
  });

  test('diff prints the patch of the edits, new and deleted files included; a path narrows it', async () => {
    await kortix(['config', 'pull']);
    put('apps/site/index.ts', 'one\n2\n');
    put('docs/new.md', 'new\n');
    unlinkSync(at('old.md'));
    const all = await kortix(['config', 'diff']);
    expect(all.code).toBe(0);
    for (const part of ['--- a/apps/site/index.ts\n+++ b/apps/site/index.ts\n', '-two\n+2\n', '+++ b/docs/new.md\n', '--- a/old.md\n+++ /dev/null\n']) expect(all.stdout).toContain(part);
    const one = await kortix(['config', 'diff', 'site'], at('apps'));
    expect([one.stdout.includes('+2'), one.stdout.includes('new.md')]).toEqual([true, false]);
  });
});

describe('where there is no tree the commands work as before', () => {
  test('a session with no tree route: pull says so and writes nothing', async () => {
    treeRoute = false;
    const ran = await kortix(['config', 'pull']);
    expect([ran.code, ran.stderr]).toEqual([1, expect.stringContaining('kortix config pull <dir>')]);
  });

  test('the flag off: push with no folder never asks the tree route', async () => {
    const ran = await kortix(['config', 'push'], undefined, { KORTIX_FEATURE_FLAGS: 'config_volume' });
    expect(ran.code).toBe(1);
    expect(requests.some((r) => r.endsWith('/config-tree'))).toBe(false);
  });

  test("a folder pull wrote inside the tree is that folder's own; --only is refused there", async () => {
    await kortix(['config', 'pull']);
    put('sub/.kortix/config-state.json', JSON.stringify({ workspace_id: PROJECT_ID, version: V(1), files: {} }));
    const ran = await kortix(['config', 'status'], at('sub'));
    expect(ran.stdout).toStartWith(`Pulled at version ${V(1)}.`);
    expect((await kortix(['config', 'push', '--only', 'x'], at('sub'))).code).not.toBe(0);
  });
});
