// The push gate's manifest check, over real git: a bare upstream on disk, the
// API mirror of it, and thin packs built by `git pack-objects` the way
// `git push` builds them.
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import { createLocalGitUpstream } from '../../__tests__/helpers/local-git-upstream';
import { repoCachePath } from './mirror';
import { partialStoresEnabled } from './object-store';
import {
  MAX_CHANGED_PATHS_PER_REF,
  MAX_GIT_OUTPUT_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_QUARANTINE_PACK_BYTES,
  pushedChangedPathsByRef,
  pushedManifestRefusal,
  pushedManifestSyntaxError,
} from './push-manifest-check';

const GOOD = 'default_agent: kortix\nagents:\n  kortix:\n    prompt: You do the work.\napps:\n  site:\n    always_on: true\n';
const BIG = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n');

const upstream = createLocalGitUpstream('push-manifest-check', { 'kortix.yaml': GOOD, 'big.txt': BIG });
afterAll(() => upstream.remove());

const work = join(upstream.repoUrl, '..', 'work');
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], { cwd: work }).toString().trim();
// A token, so the mirror never looks the project's git access up in the
// database: this lane has none, and each failed lookup cost seconds on CI,
// enough to pass a deadline test's 10 s wait for git to start.
const project = {
  projectId: crypto.randomUUID(),
  repoUrl: upstream.repoUrl,
  defaultBranch: 'main',
  manifestPath: 'kortix.yaml',
  gitAuthToken: 'local-test',
};

/** Commit `files` on top of the upstream's main and return the push it makes: old, new, and the thin pack. */
function commit(files: Record<string, string>) {
  git('reset', '-q', '--hard', 'main');
  const oldSha = git('rev-parse', 'HEAD');
  for (const [path, content] of Object.entries(files)) writeFileSync(join(work, path), content);
  git('commit', '-q', '-am', 'change');
  const newSha = git('rev-parse', 'HEAD');
  const pack = execFileSync('git', ['pack-objects', '--thin', '--stdout', '--revs', '-q'], {
    cwd: work,
    input: `${newSha}\n^${oldSha}\n`,
  });
  git('reset', '-q', '--hard', oldSha);
  return { update: { oldSha, newSha }, pack: new Uint8Array(pack), oldSha };
}

/** `pack` held as chunks of `size` bytes, the way the push gate holds a pack: never joined into one buffer. */
function chunks(pack: Uint8Array, size: number) {
  const out: Uint8Array[] = [];
  for (let at = 0; at < pack.length; at += size) out.push(pack.subarray(at, at + size));
  return { chunks: out, length: pack.length };
}

/** Add `path`, a file main does not hold, on top of the upstream's main and return the push it makes. */
function add(path: string, content: string) {
  git('reset', '-q', '--hard', 'main');
  const oldSha = git('rev-parse', 'HEAD');
  writeFileSync(join(work, path), content);
  git('add', '-A');
  git('commit', '-q', '-m', `add ${path}`);
  const newSha = git('rev-parse', 'HEAD');
  const pack = execFileSync('git', ['pack-objects', '--thin', '--stdout', '--revs', '-q'], { cwd: work, input: `${newSha}\n^${oldSha}\n` });
  git('reset', '-q', '--hard', oldSha);
  return { update: { oldSha, newSha }, pack: new Uint8Array(pack) };
}

describe('pushedManifestSyntaxError', () => {
  test('a duplicate key in the pushed kortix.yaml is the error, with its line and column', async () => {
    const { update, pack } = commit({
      'kortix.yaml': `${GOOD}  site:\n    always_on: false\n`,
      'big.txt': `${BIG}\nline 2000`,
    });
    const error = await pushedManifestSyntaxError(project, update, pack);
    expect(error).toEqual({ path: 'kortix.yaml', message: 'Map keys must be unique at line 8, column 3', line: 8, column: 3 });
    expect(pushedManifestRefusal(error!)).toBe(
      'kortix.yaml:8:3 is not valid YAML (Map keys must be unique at line 8, column 3). Fix it, check with `kortix validate`, and push again',
    );
  });

  test('a valid kortix.yaml passes', async () => {
    const { update, pack } = commit({ 'kortix.yaml': `${GOOD}  docs:\n    always_on: false\n` });
    expect(await pushedManifestSyntaxError(project, update, pack)).toBeNull();
  });

  test('a push that does not change kortix.yaml passes', async () => {
    const { update, pack } = commit({ 'big.txt': `${BIG}\nline 2001` });
    expect(await pushedManifestSyntaxError(project, update, pack)).toBeNull();
  });

  test('a manifest path git quotes (a non-ASCII byte) is read: a duplicate key there is the error', async () => {
    const { update, pack } = add('kortix-ü.yaml', `${GOOD}  site:\n    always_on: false\n`);
    const error = await pushedManifestSyntaxError({ ...project, manifestPath: 'kortix-ü.yaml' }, update, pack);
    expect(error).toEqual({ path: 'kortix-ü.yaml', message: 'Map keys must be unique at line 8, column 3', line: 8, column: 3 });
  });

  test('a manifest path git would read as a pathspec (`:(top)kortix.yaml`) is read as named, never as the root kortix.yaml', async () => {
    // `manifest_path` is any string the project create route accepts; the root kortix.yaml stays valid.
    const { update, pack } = add(':(top)kortix.yaml', `${GOOD}  site:\n    always_on: false\n`);
    const error = await pushedManifestSyntaxError({ ...project, manifestPath: ':(top)kortix.yaml' }, update, pack);
    expect(error).toEqual({ path: ':(top)kortix.yaml', message: 'Map keys must be unique at line 8, column 3', line: 8, column: 3 });
  });

  test('a pack the check cannot read passes: the gate never blocks on its own failure', async () => {
    const { update } = commit({ 'kortix.yaml': 'a: 1\na: 2\n' });
    expect(await pushedManifestSyntaxError(project, update, new TextEncoder().encode('PACKgarbage'))).toBeNull();
  });
});

describe('a pack held as chunks (the push gate never joins one)', () => {
  test('pushedManifestSyntaxError indexes the chunks with git index-pack: the duplicate key is the error', async () => {
    const { update, pack } = commit({
      'kortix.yaml': `${GOOD}  site:\n    always_on: false\n`,
      'big.txt': `${BIG}\nline 2003`,
    });
    expect(await pushedManifestSyntaxError(project, update, chunks(pack, 13))).toEqual({
      path: 'kortix.yaml',
      message: 'Map keys must be unique at line 8, column 3',
      line: 8,
      column: 3,
    });
  });

  test('pushedChangedPathsByRef lists the paths of the default branch from the chunks', async () => {
    const { update, pack } = commit({ 'kortix.yaml': `${GOOD}  docs:\n    always_on: false\n`, 'big.txt': `${BIG}\nline 2004` });
    const byRef = await pushedChangedPathsByRef(project, [{ ref: 'refs/heads/main', ...update }], chunks(pack, 64));
    expect(byRef).toEqual(new Map([['refs/heads/main', ['big.txt', 'kortix.yaml']]]));
  });
});

/** Add `count` new files that share one blob on top of the upstream's main, and return the push it makes. */
function addMany(count: number) {
  git('reset', '-q', '--hard', 'main');
  const oldSha = git('rev-parse', 'HEAD');
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: work, input: 'one note\n' }).toString().trim();
  const entries = Array.from({ length: count }, (_, i) => `100644 ${blob}\tnotes/${i % 100}/${i}.md\n`).join('');
  execFileSync('git', ['update-index', '--add', '--index-info'], { cwd: work, input: entries });
  git('commit', '-q', '-m', `add ${count} notes`);
  const newSha = git('rev-parse', 'HEAD');
  const pack = execFileSync('git', ['pack-objects', '--thin', '--stdout', '--revs', '-q'], { cwd: work, input: `${newSha}\n^${oldSha}\n` });
  git('reset', '-q', '--hard', oldSha);
  return { update: { oldSha, newSha }, pack: new Uint8Array(pack) };
}

describe('the paths a push changes, at the bound (MAX_CHANGED_PATHS_PER_REF)', () => {
  test('a push to main that changes exactly the bound is decided with every path (git lists one record a path); one path more cannot be decided', async () => {
    const main = (update: { oldSha: string; newSha: string }) => [{ ref: 'refs/heads/main', ...update }];
    const atBound = addMany(MAX_CHANGED_PATHS_PER_REF);
    const listed = (await pushedChangedPathsByRef(project, main(atBound.update), atBound.pack))?.get('refs/heads/main');
    expect(listed).toHaveLength(MAX_CHANGED_PATHS_PER_REF);
    expect(new Set(listed).size).toBe(MAX_CHANGED_PATHS_PER_REF);
    const pastBound = addMany(MAX_CHANGED_PATHS_PER_REF + 1);
    expect(await pushedChangedPathsByRef(project, main(pastBound.update), pastBound.pack)).toBeNull();
  }, 30_000);
});

/** Write `files` (new or changed) on top of the upstream's main, commit them, and return the push it makes. */
function pushOf(files: Record<string, string | Uint8Array>) {
  git('reset', '-q', '--hard', 'main');
  const oldSha = git('rev-parse', 'HEAD');
  for (const [path, content] of Object.entries(files)) writeFileSync(join(work, path), content);
  git('add', '-A');
  git('commit', '-q', '-m', 'change');
  const newSha = git('rev-parse', 'HEAD');
  const pack = execFileSync('git', ['pack-objects', '--thin', '--stdout', '--revs', '-q'], {
    cwd: work,
    input: `${newSha}\n^${oldSha}\n`,
    maxBuffer: 64 * 1024 * 1024,
  });
  git('reset', '-q', '--hard', oldSha);
  return { update: { oldSha, newSha }, pack: new Uint8Array(pack) };
}

/** The paths a push of `update` to main changes: `pushedChangedPathsByRef` for that one ref, or null when it cannot decide. */
async function pushedChangedPaths(target: Parameters<typeof pushedChangedPathsByRef>[0], update: { oldSha: string; newSha: string }, pack: Uint8Array) {
  const byRef = await pushedChangedPathsByRef(target, [{ ref: 'refs/heads/main', ...update }], pack);
  return byRef === null ? null : (byRef.get('refs/heads/main') ?? null);
}

describe('the git work of a push check', () => {
  // A `git` first on PATH: it logs the arguments of each git process it starts.
  // KORTIX_TEST_GIT=sleep: `index-pack` writes its pid and sleeps.
  // KORTIX_TEST_GIT=flood: `cat-file blob` and `diff-tree` write their pid, then
  // a duplicate key and comments past MAX_GIT_OUTPUT_BYTES, then sleep 30 s,
  // then write `ended`: a child the check did not stop runs to its end.
  // KORTIX_TEST_GIT=paths: `diff-tree` writes its pid, then one path more than
  // MAX_CHANGED_PATHS_PER_REF (well under the output bound), then sleeps 30 s
  // and writes `ended`.
  // KORTIX_TEST_GIT=fetching: `index-pack` writes its pid, starts a child of its
  // own (as its fetch of missing bases is) that writes its pid, sleeps 30 s and
  // writes `ended`, then sleeps.
  // KORTIX_TEST_GIT=bigpack: `index-pack` writes its pid, makes a sparse
  // temporary pack past MAX_QUARANTINE_PACK_BYTES in the quarantine, sleeps
  // 30 s and writes `ended`.
  const stub = mkdtempSync(join(tmpdir(), 'push-check-git-'));
  const calls = join(stub, 'calls');
  const pidFile = join(stub, 'git.pid');
  const ended = join(stub, 'ended');
  const fetchPidFile = join(stub, 'fetch.pid');
  const realGit = execFileSync('sh', ['-c', 'command -v git']).toString().trim();
  writeFileSync(
    join(stub, 'git'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n` +
      `case "$KORTIX_TEST_GIT $1 $2" in\n` +
      `  'sleep index-pack '*) echo $$ > '${pidFile}'; exec sleep 30 ;;\n` +
      `  'flood cat-file blob' | 'flood diff-tree '*) echo $$ > '${pidFile}'; exec perl -e '$| = 1; print "a: 1\\na: 2\\n", "#" x ${MAX_GIT_OUTPUT_BYTES}; sleep 30; open(my $f, ">", q{${ended}})' ;;\n` +
      `  'paths diff-tree '*) echo $$ > '${pidFile}'; exec perl -e '$| = 1; print "notes/$_.md\\0" for 0 .. ${MAX_CHANGED_PATHS_PER_REF}; sleep 30; open(my $f, ">", q{${ended}})' ;;\n` +
      `  'fetching index-pack '*) echo $$ > '${pidFile}'; sh -c 'echo $$ > "$0"; sleep 30; touch "$1"' '${fetchPidFile}' '${ended}' & exec sleep 30 ;;\n` +
      `  'bigpack index-pack '*) echo $$ > '${pidFile}'; exec perl -e 'open(my $f, ">", "objects/pack/tmp_pack_test") or die; truncate($f, ${MAX_QUARANTINE_PACK_BYTES + 1024 * 1024}); close($f); sleep 30; open(my $e, ">", q{${ended}})' ;;\n` +
      `esac\n` +
      `exec '${realGit}' "$@"\n`,
  );
  chmodSync(join(stub, 'git'), 0o755);
  const realPath = process.env.PATH;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realRm = fsPromises.rm;
  let deadline: { mockRestore(): void } | undefined;
  let removal: { mockRestore(): void } | undefined;

  const gitCalls = () => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []);
  const ran = (command: string) => gitCalls().some((call) => call.startsWith(command));
  const childPid = () => (existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) || null : null);
  /** A zombie has exited (it writes nothing more); only its parent has not reaped it yet. */
  const zombie = (pid: number) => {
    try {
      if (process.platform === 'linux') {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z');
      }
      return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)]).toString().trim().startsWith('Z');
    } catch {
      return false;
    }
  };
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
    return !zombie(pid);
  };
  async function waitFor(ready: () => boolean, ms: number): Promise<boolean> {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => realSetTimeout(resolve, 10))) {
      if (ready()) return true;
    }
    return ready();
  }
  /**
   * Hold every 15 s timer (CHECK_TIMEOUT_MS) instead of arming it, until the
   * code clears it. `fire()` runs the one timer still held: the check's
   * deadline. The path check also gives its default-branch fetch a 15 s
   * deadline, cleared once that fetch answered; `fire()` fails unless exactly
   * one timer is held, so it never runs that one, whatever the order.
   */
  function holdDeadline(): { fire(): void } {
    const held = new Map<object, () => void>();
    const arm = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number, ...args: unknown[]) => {
      if (ms !== 15_000) return realSetTimeout(run, ms, ...args);
      const handle = {};
      held.set(handle, run);
      return handle as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(((handle?: Parameters<typeof clearTimeout>[0]) => {
      if (!held.delete(handle as unknown as object)) realClearTimeout(handle);
    }) as typeof clearTimeout);
    deadline = {
      mockRestore: () => {
        arm.mockRestore();
        clear.mockRestore();
      },
    };
    return {
      fire: () => {
        expect(held.size).toBe(1);
        const [handle, run] = [...held][0]!;
        held.delete(handle);
        run();
      },
    };
  }
  /** For each temporary repository the check removes: whether the stub git child was still alive then. */
  function watchQuarantineRemovals(): Array<{ childAlive: boolean }> {
    const removals: Array<{ childAlive: boolean }> = [];
    removal = spyOn(fsPromises, 'rm').mockImplementation(((path: Parameters<typeof realRm>[0], options?: Parameters<typeof realRm>[1]) => {
      if (String(path).includes('kortix-push-check-')) {
        const pid = childPid();
        removals.push({ childAlive: pid !== null && alive(pid) });
      }
      return realRm(path, options);
    }) as typeof realRm);
    return removals;
  }

  beforeEach(() => {
    process.env.PATH = `${stub}:${realPath}`;
  });

  afterEach(() => {
    process.env.PATH = realPath;
    delete process.env.KORTIX_TEST_GIT;
    deadline?.mockRestore();
    deadline = undefined;
    removal?.mockRestore();
    removal = undefined;
    // A stub child the code under test left running is this test's child: kill it by its pid.
    const pid = childPid();
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    const fetchPid = existsSync(fetchPidFile) ? Number(readFileSync(fetchPidFile, 'utf8').trim()) || null : null;
    if (fetchPid && alive(fetchPid)) process.kill(fetchPid, 'SIGKILL');
    rmSync(pidFile, { force: true });
    rmSync(fetchPidFile, { force: true });
    rmSync(calls, { force: true });
    rmSync(ended, { force: true });
  });

  afterAll(() => rmSync(stub, { recursive: true, force: true }));

  test('a push with large files beside the edited kortix.yaml is checked: git indexes it, and both checks decide', async () => {
    const { update, pack } = pushOf({
      'kortix.yaml': `${GOOD}  site:\n    always_on: false\n`,
      // Random bytes do not compress: 1 MiB and 8 MiB streams, past the bounds of the walk this check no longer runs.
      'stream.bin': randomBytes(1024 * 1024 + 64 * 1024),
      'large.bin': randomBytes(8 * 1024 * 1024 + 1),
    });
    expect(await pushedManifestSyntaxError(project, update, pack)).toEqual({
      path: 'kortix.yaml',
      message: 'Map keys must be unique at line 8, column 3',
      line: 8,
      column: 3,
    });
    expect((await pushedChangedPaths(project, update, pack))?.sort()).toEqual(['kortix.yaml', 'large.bin', 'stream.bin']);
    expect(ran('index-pack')).toBe(true);
  });

  // `a.bin` sorts before kortix.yaml, so git writes it before kortix.yaml's delta. Each case
  // runs on a project of its own with a partial store, as in production: its mirror holds no
  // file until a read names one. A partial store needs a `file://` URL and an upstream that
  // serves filters and fetches by id (`__tests__/partial-store-fixture.ts`).
  execFileSync('git', ['config', 'uploadpack.allowFilter', 'true'], { cwd: upstream.repoUrl });
  execFileSync('git', ['config', 'uploadpack.allowAnySHA1InWant', 'true'], { cwd: upstream.repoUrl });
  const editedYaml = `${GOOD}  site:\n    always_on: false\n`;
  const ownMirror = () => ({ ...project, projectId: crypto.randomUUID(), repoUrl: pathToFileURL(upstream.repoUrl).href, gitAuthToken: 'local-test' });

  test('a 900 KiB file (an ordinary image) that sorts before the edited kortix.yaml: both checks decide', async () => {
    const { update, pack } = pushOf({ 'a.bin': randomBytes(900 * 1024), 'kortix.yaml': editedYaml });
    const fresh = ownMirror();
    expect(await pushedManifestSyntaxError(fresh, update, pack)).toEqual({
      path: 'kortix.yaml',
      message: 'Map keys must be unique at line 8, column 3',
      line: 8,
      column: 3,
    });
    expect((await pushedChangedPaths(fresh, update, pack))?.sort()).toEqual(['a.bin', 'kortix.yaml']);
  });

  test("a base the partial mirror lacks behind a large file: git index-pack fetches it from the upstream into the quarantine, both checks decide, and the mirror stays without it", async () => {
    // Git 2.45 or later, as in the API image: older git keeps whole stores, which hold every base.
    expect(await partialStoresEnabled()).toBe(true);
    const { update, pack } = pushOf({ 'a.bin': randomBytes(1024 * 1024 + 64 * 1024), 'kortix.yaml': editedYaml });
    const base = git('rev-parse', 'main:kortix.yaml');
    const fresh = ownMirror();
    expect(await pushedManifestSyntaxError(fresh, update, pack)).toEqual({
      path: 'kortix.yaml',
      message: 'Map keys must be unique at line 8, column 3',
      line: 8,
      column: 3,
    });
    expect((await pushedChangedPaths(fresh, update, pack))?.sort()).toEqual(['a.bin', 'kortix.yaml']);
    expect(ran('index-pack')).toBe(true);
    // The base came into the quarantine only: the mirror's partial store still lacks it.
    const lacks = () => {
      try {
        execFileSync('git', ['cat-file', '-e', base], { cwd: repoCachePath(fresh), env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }, stdio: 'ignore' });
        return false;
      } catch {
        return true;
      }
    };
    expect(lacks()).toBe(true);
  });

  test('a manifest too large to parse is refused from its size, with the parser error, and is never read', async () => {
    const { update, pack } = pushOf({ 'kortix.yaml': `a: 1\n${'#'.repeat(MAX_MANIFEST_BYTES)}\n` });
    expect(await pushedManifestSyntaxError(project, update, pack)).toEqual({
      path: 'kortix.yaml',
      message: 'the file holds more than 1,048,576 characters, the most Kortix reads',
      line: 1,
      column: 1,
    });
    expect(ran('cat-file -s')).toBe(true);
    expect(ran('cat-file blob')).toBe(false);
  });

  test('a pack whose entry inflates past its declared size: git index-pack refuses it, and both checks answer that they cannot decide', async () => {
    const { update } = pushOf({ 'kortix.yaml': 'a: 1\na: 2\n' });
    // One blob entry that declares 100 bytes and inflates past them.
    const head = Buffer.from('PACK\0\0\0\x02\0\0\0\x01', 'latin1');
    const overCap = new Uint8Array(Buffer.concat([head, Buffer.from([0xb4, 0x06]), deflateSync(Buffer.alloc(1024 * 1024)), Buffer.alloc(20)]));
    rmSync(calls, { force: true });
    expect(await pushedManifestSyntaxError(project, update, overCap)).toBeNull();
    expect(await pushedChangedPaths(project, update, overCap)).toBeNull();
    expect(ran('index-pack')).toBe(true);
  });

  for (const [name, check] of [
    ['the manifest check', (update: { oldSha: string; newSha: string }, pack: Uint8Array) => pushedManifestSyntaxError(project, update, pack)],
    ['the path check', (update: { oldSha: string; newSha: string }, pack: Uint8Array) => pushedChangedPaths(project, update, pack)],
  ] as const) {
    test(`${name} past its deadline kills the git index-pack it started, by its pid, and removes its repository only after that child exits`, async () => {
      process.env.KORTIX_TEST_GIT = 'sleep';
      const { update, pack } = pushOf({ 'kortix.yaml': `${GOOD}  docs:\n    always_on: false\n` });
      const timer = holdDeadline();
      const removals = watchQuarantineRemovals();
      const pending = check(update, pack);
      expect(await waitFor(() => childPid() !== null, 10_000)).toBe(true);
      const pid = childPid()!;
      expect(alive(pid)).toBe(true);
      timer.fire();
      expect(await pending).toBeNull();
      // The answer comes at the deadline; the removal follows once the killed child has exited.
      expect(await waitFor(() => removals.length > 0, 10_000)).toBe(true);
      expect(removals).toEqual([{ childAlive: false }]);
      expect(await waitFor(() => !alive(pid), 5_000)).toBe(true);
    }, 30_000);

    test(`${name}: a git read that passes the output bound is stopped by its pid, the check cannot decide, and it removes its repository only after that child exits`, async () => {
      process.env.KORTIX_TEST_GIT = 'flood';
      const { update, pack } = pushOf({ 'kortix.yaml': 'a: 1\na: 2\n' });
      // No deadline ends the read here: only the bound does. A check without the bound answers
      // after the child's 30 s sleep, from its output; this one answers once it stopped the child.
      holdDeadline();
      const removals = watchQuarantineRemovals();
      expect(await check(update, pack)).toBeNull();
      expect(existsSync(ended)).toBe(false);
      expect(removals).toEqual([{ childAlive: false }]);
      const pid = childPid();
      expect(pid).not.toBeNull();
      expect(await waitFor(() => !alive(pid!), 5_000)).toBe(true);
    }, 60_000);
  }

  test("past its deadline the check kills git index-pack's whole process group, a child it started (its fetch of missing bases) included", async () => {
    process.env.KORTIX_TEST_GIT = 'fetching';
    const { update, pack } = pushOf({ 'kortix.yaml': `${GOOD}  docs:\n    always_on: false\n` });
    const timer = holdDeadline();
    const removals = watchQuarantineRemovals();
    const pending = pushedManifestSyntaxError(project, update, pack);
    const fetchPid = () => (existsSync(fetchPidFile) ? Number(readFileSync(fetchPidFile, 'utf8').trim()) || null : null);
    expect(await waitFor(() => childPid() !== null && fetchPid() !== null, 10_000)).toBe(true);
    const [pid, fetch] = [childPid()!, fetchPid()!];
    expect(alive(pid) && alive(fetch)).toBe(true);
    timer.fire();
    expect(await pending).toBeNull();
    expect(await waitFor(() => removals.length > 0, 10_000)).toBe(true);
    expect(removals).toEqual([{ childAlive: false }]);
    // Killing the parent alone would leave its child running to its `touch`.
    expect(await waitFor(() => !alive(pid) && !alive(fetch), 5_000)).toBe(true);
    expect(existsSync(ended)).toBe(false);
  }, 30_000);

  test('a quarantine past MAX_QUARANTINE_PACK_BYTES stops git index-pack, and both checks cannot decide', async () => {
    process.env.KORTIX_TEST_GIT = 'bigpack';
    const { update, pack } = pushOf({ 'kortix.yaml': 'a: 1\na: 2\n' });
    // No deadline ends the index here: only the pack bound does.
    holdDeadline();
    const removals = watchQuarantineRemovals();
    expect(await pushedManifestSyntaxError(project, update, pack)).toBeNull();
    expect(existsSync(ended)).toBe(false);
    expect(removals).toEqual([{ childAlive: false }]);
    const pid = childPid();
    expect(pid).not.toBeNull();
    expect(await waitFor(() => !alive(pid!), 5_000)).toBe(true);
  }, 60_000);

  test('the path check: a diff-tree that lists more paths than the check takes is stopped there by its pid, the default branch cannot be decided, and it removes its repository only after that child exits', async () => {
    process.env.KORTIX_TEST_GIT = 'paths';
    const { update, pack } = pushOf({ 'kortix.yaml': `${GOOD}  docs:\n    always_on: false\n` });
    // No deadline ends the read here: only the bound does. A check without the bound reads every
    // path and answers after the child's 30 s sleep; this one answers once it stopped the child.
    holdDeadline();
    const removals = watchQuarantineRemovals();
    expect(await pushedChangedPaths(project, update, pack)).toBeNull();
    expect(existsSync(ended)).toBe(false);
    expect(removals).toEqual([{ childAlive: false }]);
    const pid = childPid();
    expect(pid).not.toBeNull();
    expect(await waitFor(() => !alive(pid!), 5_000)).toBe(true);
  }, 60_000);
});
