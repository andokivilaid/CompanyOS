import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { SessionTreeAnswer, SessionTreeFile, SessionTreeRequest } from './workspace-tree';
import { dropForeignSessionTree, inFolderOf, readSessionTreeEdits, readSessionTreeState, syncSessionTree, withSessionTreeLock, writeSessionTreeState, writeTreeFile, type SessionTreeSource } from './workspace-tree-fs';

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'tree-test-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Files = Record<string, string>;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const VIEW = 'a'.repeat(64);
const put = (path: string, text: string) => (mkdirSync(dirname(join(dir, path)), { recursive: true }), writeFileSync(join(dir, path), text));
const get = (path: string) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), 'utf8') : null);

/** A `tar.gz` as the API builds it. */
function archive(files: Files): Buffer {
  const parts: Buffer[] = [];
  const add = (name: string, body: Buffer, type: string) => {
    const h = Buffer.alloc(512);
    h.write(name.slice(0, 100), 0);
    h.write(body.length.toString(8).padStart(11, '0'), 124);
    h.write(type, 156);
    parts.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  };
  for (const [path, text] of Object.entries(files)) {
    if (Buffer.byteLength(path) > 100) {
      const body = `path=${path}\n`;
      let n = body.length + 2;
      while (String(n).length + 1 + body.length !== n) n = String(n).length + 1 + body.length;
      add('PaxHeader', Buffer.from(`${n} ${body}`), 'x');
    }
    add(path, Buffer.from(text), '0');
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

/** An API that holds `versions`, newest last. `readable` is the view. */
class Api implements SessionTreeSource {
  asked: SessionTreeRequest[] = [];
  downloads = 0;
  view = VIEW;
  readable: (path: string) => boolean = () => true;
  breakArchive: ((bytes: Buffer) => Buffer) | null = null;
  /** The mode of a path at a version; default: 100755 for `.sh`. */
  modes: Record<string, '100644' | '100755'>[] = [];
  constructor(readonly versions: Files[]) {}
  private seen(n: number): Files {
    return Object.fromEntries(Object.entries(this.versions[n]!).filter(([path]) => this.readable(path)));
  }
  private mode(n: number, path: string): '100644' | '100755' {
    return this.modes[n]?.[path] ?? (path.endsWith('.sh') ? '100755' : '100644');
  }
  private listed(files: Files): SessionTreeFile[] {
    return Object.entries(files).map(([path, text]) => [path, this.mode(this.versions.length - 1, path), sha(text), Buffer.byteLength(text)]);
  }
  async ask(request: SessionTreeRequest): Promise<SessionTreeAnswer> {
    this.asked.push(request);
    const head = this.versions.length - 1;
    const at = { version: V(head), view: this.view, complete: true as const };
    const since = this.versions.findIndex((_, n) => V(n) === request.since);
    if (request.view !== this.view || since < 0) return { status: 'full', ...at, files: this.listed(this.seen(head)), archive: '/v1/full' };
    if (since === head) return { status: 'current', version: V(head), view: this.view };
    const [a, b] = [this.seen(since), this.seen(head)];
    const changed = Object.fromEntries(Object.entries(b).filter(([path, text]) => a[path] !== text || this.mode(since, path) !== this.mode(head, path)));
    return { status: 'changes', since: request.since!, ...at, files: this.listed(changed), removed: Object.keys(a).filter((path) => !(path in b)), archive: '/v1/changes' };
  }
  async archive(): Promise<AsyncIterable<Uint8Array>> {
    this.downloads += 1;
    const bytes = archive(this.seen(this.versions.length - 1));
    const sent = this.breakArchive ? this.breakArchive(bytes) : bytes;
    return (async function* () {
      for (let at = 0; at < sent.length; at += 700) yield sent.subarray(at, at + 700);
    })();
  }
}
const target = (sessionId = 's1', workspaceId = 'w1') => ({ dir, workspaceId, sessionId });
const sync = (api: Api, sessionId?: string) => syncSessionTree(target(sessionId), api);
const edits = async () => readSessionTreeEdits(dir, (await readSessionTreeState(dir))!);

const LONG = `apps/site/${'deep/'.repeat(25)}é.txt`;
const ONE: Files = { 'kortix.yaml': 'a: 1\n', 'apps/site/index.ts': 'one', 'scripts/run.sh': 'echo', [LONG]: 'long', '.gitignore': 'dist/\n*.log\n', 'dist/kept.js': 'tracked although ignored' };

describe('layout', () => {
  test('every file with its bytes and mode, and a second sync downloads nothing', async () => {
    const api = new Api([ONE]);
    const first = await sync(api);
    expect([first!.written.length, first!.behind]).toEqual([6, []]);
    expect(get(LONG)).toBe('long');
    expect(statSync(join(dir, 'scripts/run.sh')).mode & 0o777).toBe(0o755);
    expect(statSync(join(dir, 'kortix.yaml')).mode & 0o777).toBe(0o644);
    expect((await sync(api))!.written).toEqual([]);
    expect(api.downloads).toBe(1);
    expect(api.asked).toEqual([{}, { since: V(0), view: VIEW }]);
    expect(await edits()).toEqual({ added: [], changed: [], removed: [] });
    expect(readdirSync(join(dir, '.kortix/tree'))).toEqual(['state.json']);
  });

  test('files that were there are never written over, and a git clone gets no tree', async () => {
    put('kortix.yaml', 'mine');
    symlinkSync(tmpdir(), join(dir, 'scripts'));
    const done = await sync(new Api([ONE]));
    expect(get('kortix.yaml')).toBe('mine');
    expect(done!.behind).toEqual(['kortix.yaml', 'scripts/run.sh']);
    expect(existsSync(join(tmpdir(), 'run.sh'))).toBe(false);

    rmSync(dir, { recursive: true });
    put('.git/HEAD', 'ref');
    expect(await sync(new Api([ONE]))).toBeNull();
    expect(get('kortix.yaml')).toBeNull();
  });

  test('a server path that leaves the tree is refused, and the tree goes on', async () => {
    const done = await sync(new Api([{ ...ONE, '../out': 'x', '.git/hooks/post-checkout': 'x', 'memory/a.md': 'x', '.kortix/tree/state.json': '{}' }]));
    expect(done!.refused.sort()).toEqual(['../out', '.git/hooks/post-checkout', '.kortix/tree/state.json', 'memory/a.md']);
    expect([existsSync(join(dir, '../out')), get('memory/a.md'), get('apps/site/index.ts')]).toEqual([false, null, 'one']);
  });
});

describe('the workspace moves', () => {
  test('unedited files follow, edits and deletions stay, a file changed on both sides is behind', async () => {
    const api = new Api([{ a: '1', b: '1', c: '1', d: '1', 'x/e': '1' }]);
    await sync(api);
    put('b', 'mine');
    put('new', 'mine');
    rmSync(join(dir, 'd'));
    api.versions.push({ a: '2', b: '2', c: '1', d: '1', f: '1' });
    const done = await sync(api);
    expect([get('a'), get('b'), get('c'), get('d'), get('x/e'), get('f'), get('new')]).toEqual(['2', 'mine', '1', null, null, '1', 'mine']);
    expect(existsSync(join(dir, 'x'))).toBe(false);
    expect([done!.written.sort(), done!.removed, done!.behind]).toEqual([['a', 'f'], ['x/e'], ['b']]);
    expect(await edits()).toEqual({ added: ['new'], changed: ['b'], removed: ['d'] });
  });

  test('an edit taken back after the file moved: the next sync brings the new file', async () => {
    const api = new Api([{ a: '1' }]);
    await sync(api);
    put('a', 'mine');
    api.versions.push({ a: '2' });
    expect((await sync(api))!.behind).toEqual(['a']);
    put('a', '1');
    expect((await sync(api))!.behind).toEqual([]);
    expect(get('a')).toBe('2');
  });

  test('a view that lost files: the unedited ones leave the box, an edited one stays', async () => {
    const api = new Api([{ a: '1', 'secret/one': '1', 'secret/two': '1' }]);
    await sync(api);
    put('secret/two', 'mine');
    api.view = 'b'.repeat(64);
    api.readable = (path) => !path.startsWith('secret/');
    const done = await sync(api);
    expect([get('a'), get('secret/one'), get('secret/two'), done!.behind]).toEqual(['1', null, 'mine', ['secret/two']]);
    expect(api.downloads).toBe(1);
  });
});

describe('a sync that fails', () => {
  test('half an archive, then a good one: every file is right and none counts as an edit', async () => {
    const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}`, `${i}-${'x'.repeat(3_000 + i)}-${Math.random()}`]));
    const api = new Api([files]);
    await sync(new Api([Object.fromEntries(Object.keys(files).map((path) => [path, 'old']))]));
    api.versions.unshift({});
    api.breakArchive = (bytes) => bytes.subarray(0, Math.floor(bytes.length / 2));
    await expect(sync(api)).rejects.toThrow();
    expect(get('f0')).toBe(files.f0!);
    api.breakArchive = null;
    api.versions.push({ ...files, f1: 'newer' });
    const done = await sync(api);
    // It asks for everything again, and names the version it holds: an answer never takes the box back.
    expect(api.asked.at(-1)).toEqual({ since: V(0) });
    expect(done!.behind).toEqual([]);
    expect([get('f0'), get('f1'), get('f39')]).toEqual([files.f0!, 'newer', files.f39!]);
    expect(await edits()).toEqual({ added: [], changed: [], removed: [] });
  });
});

describe('a copy of another session', () => {
  test("its unedited files go before the agent starts, its work stays, and this session's tree comes in around it", async () => {
    const wide = new Api([{ a: '1', secret: '1', mine: '1', gone: '1' }]);
    await sync(wide, 'other');
    put('mine', 'edited');
    put('scratch', 'x');
    rmSync(join(dir, 'gone'));
    expect(await dropForeignSessionTree(target('s1'))).toBe(true);
    expect([get('a'), get('secret'), get('mine'), get('scratch')]).toEqual([null, null, 'edited', 'x']);
    const narrow = new Api(wide.versions);
    narrow.readable = (path) => path !== 'secret';
    const done = await sync(narrow, 's1');
    expect([get('a'), get('secret'), get('mine'), done!.behind]).toEqual(['1', null, 'edited', []]);
    expect(await edits()).toEqual({ added: ['scratch'], changed: ['mine'], removed: ['gone'] });
    expect(await dropForeignSessionTree(target('s1'))).toBe(false);
  });
});

describe('edits', () => {
  test('.gitignore, node_modules, memory, the CLI state, .mine copies and nested clones are left out', async () => {
    await sync(new Api([ONE]));
    for (const path of ['dist/new.js', 'a.log', 'apps/site/node_modules/p/i.js', 'memory/note.md', '.kortix/config-state.json', 'x.mine', 'clone/a']) put(path, 'x');
    Bun.spawnSync(['git', 'init', '-q', join(dir, 'clone')]);
    put('apps/.gitignore', 'local\n');
    put('apps/local', 'x');
    put('apps/site/new.ts', 'x');
    put('.kortix/opencode/opencode.json', '{}');
    put('dist/kept.js', 'edited');
    symlinkSync('/etc/hosts', join(dir, 'link'));
    expect(await edits()).toEqual({ added: ['.kortix/opencode/opencode.json', 'apps/.gitignore', 'apps/site/new.ts'], changed: ['dist/kept.js'], removed: [] });
  });
});

describe('the lock', () => {
  test('one holder at a time; a lock of a dead process is taken over', async () => {
    const order: string[] = [];
    const slow = withSessionTreeLock(dir, 0, async () => {
      order.push('in');
      await new Promise((resolve) => setTimeout(resolve, 30));
      order.push('out');
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await withSessionTreeLock(dir, 0, async () => order.push('second'))).toBeNull();
    await slow;
    expect(order).toEqual(['in', 'out']);
    put('.kortix/tree/lock', '999999999 another-boot');
    expect(await withSessionTreeLock(dir, 0, async () => 1)).toEqual({ value: 1 });
    // A file a dead sync was writing goes with the next one.
    put('.kortix/tree/in-1-1', 'half');
    await sync(new Api([{ a: '1' }]));
    expect(readdirSync(join(dir, '.kortix/tree'))).toEqual(['state.json']);
  });
});

describe('the mode of a file', () => {
  const x = (path: string) => (statSync(join(dir, path)).mode & 0o111) !== 0;
  const none = { added: [], changed: [], removed: [] };

  test('a change of the mode alone in the workspace reaches the box, both ways, also where the box edited the bytes', async () => {
    const files = { run: 'same', edited: 'same', plain: '1' };
    const api = new Api([files]);
    await sync(api);
    // Another size: an edit of the same size in the same clock tick as the sync reads as unchanged.
    put('edited', 'my edit');
    api.versions.push(files);
    api.modes[1] = { run: '100755', edited: '100755' };
    await sync(api);
    expect([x('run'), x('edited'), get('edited'), await edits()]).toEqual([true, true, 'my edit', { ...none, changed: ['edited'] }]);
    api.versions.push(files);
    await sync(api);
    expect([x('run'), x('edited'), get('edited')]).toEqual([false, false, 'my edit']);
    expect(api.downloads).toBe(1);
  });

  test('chmod in the box is an edit; it stays through a change of the bytes in the workspace', async () => {
    const api = new Api([{ run: '1', other: '1' }]);
    await sync(api);
    chmodSync(join(dir, 'run'), 0o755);
    expect(await edits()).toEqual({ ...none, changed: ['run'] });
    api.versions.push({ run: '2', other: '2' });
    const done = await sync(api);
    expect([get('run'), x('run'), get('other'), done!.behind, await edits()]).toEqual(['2', true, '2', [], { ...none, changed: ['run'] }]);
    // The workspace takes the same mode: no edit is left.
    api.versions.push({ run: '2', other: '2' });
    api.modes[2] = { run: '100755' };
    await sync(api);
    expect([x('run'), await edits()]).toEqual([true, none]);
  });

  test('a file of the box with the bytes of the workspace keeps its mode, as an edit', async () => {
    put('mine', '1');
    chmodSync(join(dir, 'mine'), 0o755);
    await sync(new Api([{ mine: '1' }]));
    expect([x('mine'), await edits()]).toEqual([true, { ...none, changed: ['mine'] }]);
  });

  test('a state of an older build names no mode: it reads, no file of it is an edit, and it follows the workspace', async () => {
    const files = { run: '1', other: '1' };
    const api = new Api([files]);
    await sync(api);
    const state = (await readSessionTreeState(dir))!;
    await writeSessionTreeState(dir, { ...state, files: Object.fromEntries(Object.entries(state.files).map(([path, [sha, size, at]]) => [path, [sha, size, at] as [string, number, number]])) });
    chmodSync(join(dir, 'other'), 0o755);
    expect(await edits()).toEqual(none);
    api.versions.push(files);
    api.modes[1] = { run: '100755' };
    await sync(api);
    expect([x('run'), x('other'), await edits()]).toEqual([true, true, none]);
  });
});

describe('a state file is data the agent can write', () => {
  test('its paths outside the tree, and those no tree holds, are dropped: nothing there is removed or read as a removal', async () => {
    const outside = join(dir, 'outside.txt');
    const inner = join(dir, 'ws');
    mkdirSync(join(inner, '.git'), { recursive: true });
    mkdirSync(join(inner, 'memory'));
    writeFileSync(outside, 'x');
    writeFileSync(join(inner, '.git/config'), 'x');
    writeFileSync(join(inner, 'memory/a.md'), 'x');
    const entry: [string, number, number] = [sha('x'), 1, -1];
    const paths = ['../outside.txt', outside, '.git/config', 'memory/a.md'];
    const state = { format: 1 as const, workspace_id: 'w1', session_id: 'other', version: V(0), view: VIEW, behind: { '../outside.txt': null }, files: Object.fromEntries(paths.map((path) => [path, entry])), pending: { '../outside.txt': sha('x') } };
    await writeSessionTreeState(inner, state);
    expect(await readSessionTreeState(inner)).toMatchObject({ files: {}, behind: {}, pending: {} });
    await dropForeignSessionTree({ dir: inner, workspaceId: 'w1', sessionId: 's1' });
    expect([outside, join(inner, '.git/config'), join(inner, 'memory/a.md')].map((path) => existsSync(path))).toEqual([true, true, true]);
    // The same state as this session's own, and a whole tree that names none of them.
    rmSync(join(inner, '.git'), { recursive: true });
    await writeSessionTreeState(inner, { ...state, session_id: 's1' });
    await syncSessionTree({ dir: inner, workspaceId: 'w1', sessionId: 's1' }, new Api([{ a: '1' }]));
    expect([existsSync(outside), existsSync(join(inner, 'memory/a.md'))]).toEqual([true, true]);
  });

  test('a hash that is no hash is dropped, and a folder that became a link is never followed: no removal leaves the tree', async () => {
    const outside = join(dir, 'outside');
    const inner = join(dir, 'ws');
    for (const at of [join(outside, 'sub/empty'), inner]) mkdirSync(at, { recursive: true });
    writeFileSync(join(outside, 'keep.txt'), 'x');
    symlinkSync(outside, join(inner, 'docs'));
    // `other` is what the sync itself calls a path behind a link.
    const files = { 'docs/keep.txt': ['other', 1, -1], 'docs/sub/empty/a.md': [sha('x'), 1, -1] } as never;
    const state = { format: 1 as const, workspace_id: 'w1', session_id: 'other', version: V(0), view: VIEW, behind: {}, files, pending: { 'docs/keep.txt': 'other' } };
    await writeSessionTreeState(inner, state);
    expect(await readSessionTreeState(inner)).toMatchObject({ pending: {} });
    expect(Object.keys((await readSessionTreeState(inner))!.files)).toEqual(['docs/sub/empty/a.md']);
    await dropForeignSessionTree({ dir: inner, workspaceId: 'w1', sessionId: 's1' });
    expect([existsSync(join(outside, 'keep.txt')), existsSync(join(outside, 'sub/empty'))]).toEqual([true, true]);
    await writeSessionTreeState(inner, { ...state, session_id: 's1' });
    await syncSessionTree({ dir: inner, workspaceId: 'w1', sessionId: 's1' }, new Api([{ a: '1' }]));
    expect([existsSync(join(outside, 'keep.txt')), existsSync(join(outside, 'sub/empty'))]).toEqual([true, true]);
  });

  test('a folder swapped for a link while a change runs sends it nowhere else', async () => {
    const outside = join(dir, 'outside');
    const inner = join(dir, 'ws');
    for (const at of [outside, join(inner, 'a/docs')]) mkdirSync(at, { recursive: true });
    for (const at of [outside, join(inner, 'a/docs')]) writeFileSync(join(at, 'x.md'), 'x');
    const swap = () => {
      renameSync(join(inner, 'a/docs'), join(inner, 'a/moved'));
      symlinkSync(outside, join(inner, 'a/docs'));
    };
    if (process.platform === 'linux') {
      await inFolderOf(inner, 'a/docs/x.md', false, async (at) => {
        swap();
        unlinkSync(at);
      });
      expect([existsSync(join(outside, 'x.md')), existsSync(join(inner, 'a/moved/x.md'))]).toEqual([true, false]);
    } else swap();
    // Behind the link from now on: nothing is opened, made, written or removed there.
    expect(await inFolderOf(inner, 'a/docs/x.md', false, async () => 'opened')).toBeNull();
    expect(await inFolderOf(inner, 'a/docs/new/y.md', true, async () => 'opened')).toBeNull();
    expect(await writeTreeFile(inner, ['a/docs/x.md', '100755', sha('y'), 1], Buffer.from('y'))).toBeNull();
    expect([readFileSync(join(outside, 'x.md'), 'utf8'), readdirSync(outside)]).toEqual(['x', ['x.md']]);
  });

  test('an entry of another shape is dropped', async () => {
    await writeSessionTreeState(dir, { format: 1, workspace_id: 'w1', session_id: 's1', version: V(0), view: VIEW, files: { a: 'x', b: [sha('1'), 1, 1], c: [1, 2, 3], d: null } as never, behind: { e: 1, f: null } as never });
    const state = (await readSessionTreeState(dir))!;
    expect([state.files, state.behind]).toEqual([{ b: [sha('1'), 1, 1] }, { f: null }]);
  });
});

describe('a sync that died after it removed a file', () => {
  test('the file comes back with the same bytes: it is written, not read as a deletion of the box', async () => {
    const api = new Api([{ a: '1', b: '1' }]);
    await sync(api);
    api.versions.push({ b: '2' });
    api.breakArchive = (bytes) => bytes.subarray(0, 20);
    await expect(sync(api)).rejects.toThrow();
    expect(get('a')).toBeNull();
    expect(await edits()).toEqual({ added: [], changed: [], removed: [] });
    api.breakArchive = null;
    api.versions.push({ a: '1', b: '2' });
    await sync(api);
    expect([get('a'), get('b'), await edits()]).toEqual(['1', '2', { added: [], changed: [], removed: [] }]);
  });
});

test('after a sync that died: what it wrote is no edit, and an ignored file of the box where it was to write is none either', async () => {
  put('.gitignore', 'dist/\n');
  put('dist/a', 'mine');
  put('b', 'new');
  await writeSessionTreeState(dir, { format: 1, workspace_id: 'w1', session_id: 's1', version: V(0), view: '', files: {}, behind: {}, pending: { 'dist/a': sha('theirs'), b: sha('new') } });
  expect(await edits()).toEqual({ added: ['.gitignore'], changed: [], removed: [] });
});

test('a state that does not read is no state', async () => {
  put('.kortix/tree/state.json', '{');
  expect(await readSessionTreeState(dir)).toBeNull();
  await writeSessionTreeState(dir, { format: 1, workspace_id: 'w1', session_id: 's1', version: V(0), view: '', files: {}, behind: {} });
  expect((await readSessionTreeState(dir))!.version).toBe(V(0));
  chmodSync(join(dir, '.kortix/tree/state.json'), 0o600);
});
