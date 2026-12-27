/**
 * A file operation stays on the session open when it started. The page can
 * switch to another session while the operation awaits its volume lookup: a
 * Copy resolved its source again after that await and wrote session B's bytes
 * into session A's volume.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';

type Box = 'stopped' | 'running' | 'no volume';
const boxes: Record<string, Box> = {};
const lookups: string[] = [];
const volumeReads: string[] = [];
const driveReads: string[] = [];
const boxCalls: string[] = [];
const writes: Array<{ session: string; path: string; body: string }> = [];
const zipped: Array<{ name: string; blob: Blob }> = [];
let held: { session: string; reached: () => void; release: Promise<void> } | null = null;
/** A box read waits here for a read slot, as the SDK's `readBlob` does before it resolves a runtime itself. */
let slot: { reached: () => void; free: Promise<void> } | null = null;
/** Runs once at the next volume write (or read), which then fails as the API refuses it: the computer started (a read: a transient 503). */
let duringWrite: (() => void) | null = null;
let duringRead: (() => void) | null = null;

const realSdk = await import('@kortix/sdk');
const { ApiError, configureKortix, WORKSPACE_VOLUME_MOUNTED_CODE } = realSdk;
const { useRuntimeStore } = await import('@kortix/sdk/react');
/** Self-hosted with no runtime bound: the active runtime is the default sandbox's, named here per session. */
const selectRuntimeOf = (session: string) =>
  configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'tok', billingEnabled: false, sandboxId: `box-${session}` });
selectRuntimeOf('A');
mock.module('@kortix/sdk', () => ({
  ...realSdk,
  getWorkspaceVolume: async (_p: string, session: string) => {
    lookups.push(session);
    if (held?.session === session) {
      held.reached();
      await held.release;
    }
    const box = boxes[session];
    if (box === 'no volume') throw new ApiError('none', { status: 404, code: 'no_workspace_volume' });
    return { name: `kws-${session}`, region: null, mount: '/workspace', box, writable: box === 'stopped' };
  },
  listWorkspaceVolumeFiles: async (_p: string, session: string, path: string) => {
    volumeReads.push(`${session} list ${path}`);
    const file = { name: 'a.md', path: `${path}/a.md`, type: 'file', size: 1, mtime: 1 };
    // One subfolder below /workspace/out, so a folder download recurses once.
    return path === '/workspace/out' ? [file, { name: 'sub', path: `${path}/sub`, type: 'directory', size: 0, mtime: 1 }] : [file];
  },
  readWorkspaceVolumeFile: async (_p: string, session: string, path: string) => {
    if (duringRead) {
      duringRead();
      duringRead = null;
      throw new ApiError('unavailable', { status: 503 });
    }
    volumeReads.push(`${session} ${path}`);
    return { blob: new Blob([`bytes of ${session}`]), version: '"v1"' };
  },
  writeWorkspaceVolumeFile: async (_p: string, session: string, path: string, body: Blob) => {
    if (duringWrite) {
      duringWrite();
      duringWrite = null;
      throw new ApiError('started', { status: 409, code: WORKSPACE_VOLUME_MOUNTED_CODE });
    }
    writes.push({ session, path, body: await body.text() });
    return { path, size: body.size, version: 'v2' };
  },
  readDriveFile: async (driveId: string, path: string) => {
    driveReads.push(`${driveId} ${path}`);
    return { blob: new Blob([`bytes of ${driveId}`]) };
  },
  readFile: async (path: string) => {
    boxCalls.push(`read ${path}`);
    return { type: 'text', content: 'box' };
  },
  readBlob: async (path: string, base?: string) => {
    if (slot) {
      slot.reached();
      await slot.free;
    }
    const runtime = base ?? useRuntimeStore.getState().getActiveServerUrl();
    boxCalls.push(`read ${path} @ ${runtime}`);
    return new Blob([`bytes of ${runtime}`]);
  },
  copyFile: async (from: string, to: string) => {
    boxCalls.push(`copy ${from} ${to}`);
    return [{ path: to, size: 1 }];
  },
}));
mock.module('jszip', () => ({
  default: class {
    file(name: string, blob: Blob) {
      zipped.push({ name, blob });
    }
    generateAsync() {
      return Promise.resolve(new Blob([]));
    }
  },
}));
URL.createObjectURL = () => 'blob:zip';
// The download's link click: the only DOM it touches.
Object.defineProperty(globalThis, 'document', {
  configurable: true,
  value: { createElement: () => ({ click() {} }), body: { appendChild() {}, removeChild() {} } },
});

const { FilesScopeChangedError, setSessionDriveFilesScope } = await import('./session-drive-files');
const files = await import('./runtime-files');

const queryClient = new QueryClient();
const undos: Array<() => void> = [];
afterEach(() => {
  while (undos.length) undos.pop()?.();
  queryClient.clear();
  held = null;
  slot = null;
  duringWrite = null;
  duringRead = null;
  selectRuntimeOf('A');
  for (const list of [lookups, volumeReads, driveReads, boxCalls, writes, zipped]) list.length = 0;
});

/** The session page of `session`, with its own drive mounted at /drives/me. */
function open(session: string, box: Box) {
  boxes[session] = box;
  const mounts = [{ driveId: `drive-${session}`, mountPath: '/drives/me', subdir: '' }];
  undos.push(setSessionDriveFilesScope({ projectId: 'p1', sessionId: session, queryClient, knownMounts: async () => mounts }));
}

/** Holds `session`'s next volume lookup; resolves once an operation awaits it, with its release. */
function holdLookup(session: string): Promise<() => void> {
  let release!: () => void;
  const releasing = new Promise<void>((resolve) => (release = resolve));
  return new Promise((reached) => {
    held = { session, reached: () => reached(release), release: releasing };
  });
}

/** Starts `operation` in session A, switches the page to B while A's volume lookup is pending, then lets it finish. */
async function switchDuring<T>(operation: () => Promise<T>, boxOfA: Box, boxOfB: Box = 'stopped'): Promise<PromiseSettledResult<T>> {
  queryClient.clear();
  open('A', boxOfA);
  boxes.B = boxOfB;
  const pending = holdLookup('A');
  const result = Promise.allSettled([operation()]);
  const release = await pending;
  open('B', boxOfB);
  release();
  return (await result)[0];
}

describe('a file operation stays on the session open when it started', () => {
  test('Copy, the page switched to B during the destination lookup: A’s bytes land in A, nothing of B is read', async () => {
    const result = await switchDuring(() => files.copyFile('/workspace/notes.md', '/workspace/notes copy.md'), 'stopped');
    expect(result.status).toBe('fulfilled');
    expect(writes).toEqual([{ session: 'A', path: '/workspace/notes copy.md', body: 'bytes of A' }]);
    expect(volumeReads).toEqual(['A /workspace/notes.md']);
    expect(lookups).not.toContain('B');
    expect(boxCalls).toEqual([]);
  });

  test('Copy from a drive file of A, the page switched to B: the bytes come from A’s drive', async () => {
    const result = await switchDuring(() => files.copyFile('/drives/me/cat.gif', '/workspace/cat.gif'), 'stopped');
    expect(result.status).toBe('fulfilled');
    expect(driveReads).toEqual(['drive-A /cat.gif']);
    expect(writes).toEqual([{ session: 'A', path: '/workspace/cat.gif', body: 'bytes of drive-A' }]);
  });

  test('a box step after the switch (A runs, or has no volume) would reach B’s runtime: it stops, nothing is read or written', async () => {
    for (const box of ['running', 'no volume'] as const) {
      const copy = await switchDuring(() => files.copyFile('/workspace/a.md', '/workspace/b.md'), box);
      expect(copy.status === 'rejected' && copy.reason).toBeInstanceOf(FilesScopeChangedError);
    }
    const read = await switchDuring(() => files.readFile('/workspace/a.md'), 'no volume');
    expect(read.status === 'rejected' && read.reason).toBeInstanceOf(FilesScopeChangedError);
    expect(boxCalls).toEqual([]);
    expect(writes).toEqual([]);
  });

  test('a read while A runs comes from A’s volume, the page switched or not', async () => {
    const read = await switchDuring(() => files.readFile('/workspace/a.md'), 'running');
    expect(read).toEqual({ status: 'fulfilled', value: { type: 'text', content: 'bytes of A', revision: '"v1"' } });
    expect(volumeReads).toEqual(['A /workspace/a.md']);
  });

  test('Copy from outside /workspace, the page and runtime switched to B while the box read waits for a slot: it reads A’s box', async () => {
    open('A', 'stopped');
    let free!: () => void;
    const reached = new Promise<void>((resolve) => {
      slot = { reached: resolve, free: new Promise<void>((done) => (free = done)) };
    });
    const copy = files.copyFile('/tmp/x.txt', '/workspace/x.txt');
    await reached;
    open('B', 'stopped');
    selectRuntimeOf('B');
    free();
    await copy;
    expect(boxCalls).toEqual(['read /tmp/x.txt @ http://api.test/v1/p/box-A/8000']);
    expect(writes).toEqual([{ session: 'A', path: '/workspace/x.txt', body: 'bytes of http://api.test/v1/p/box-A/8000' }]);
  });

  test('a folder download, the page switched to B during the listing: the zip holds A’s files only, its subfolder’s too', async () => {
    const result = await switchDuring(() => files.downloadDirectory('/workspace/out'), 'stopped');
    expect(result).toEqual({ status: 'fulfilled', value: undefined });
    expect(volumeReads.filter((read) => read.includes(' list '))).toEqual(['A list /workspace/out', 'A list /workspace/out/sub']);
    expect((await Promise.all(zipped.map(async ({ name, blob }) => `${name}: ${await blob.text()}`))).sort()).toEqual([
      'a.md: bytes of A',
      'sub/a.md: bytes of A',
    ]);
  });

  test('a write the API refuses because A started, the page switched to B meanwhile: its retry asks A, and A’s box step stops', async () => {
    queryClient.clear();
    open('A', 'stopped');
    duringWrite = () => {
      boxes.A = 'running';
      open('B', 'stopped');
    };
    const write = files.writeFile('/workspace/a.md', new Blob(['new']));
    expect(await write.then(() => null, (error: unknown) => error)).toBeInstanceOf(FilesScopeChangedError);
    expect(lookups).toEqual(['A', 'A']);
    expect(writes).toEqual([]);
    expect(boxCalls).toEqual([]);
  });

  test('a download whose read is retried after the page switched to B retries A’s file', async () => {
    for (const download of [() => files.downloadFile('/workspace/a.md'), () => files.downloadFilesAsZip([{ path: '/workspace/a.md', name: 'a.md' }], 'out')]) {
      queryClient.clear();
      open('A', 'stopped');
      duringRead = () => open('B', 'stopped');
      await download();
    }
    expect(volumeReads).toEqual(['A /workspace/a.md', 'A /workspace/a.md']);
    expect(lookups).not.toContain('B');
  });

  test('Copy to a bare name, as Paste at the Files root passes it: the copy lands beside the source at /workspace, not in a folder', async () => {
    open('A', 'stopped');
    for (const dest of ['copy.txt', 'notes (copy).md', 'README', 'sub/copy.txt']) await files.copyFile('/workspace/a.md', dest);
    expect(writes.map((w) => w.path)).toEqual(['/workspace/copy.txt', '/workspace/notes (copy).md', '/workspace/README', '/workspace/sub/copy.txt']);
  });

  test('without a switch the same operations still go through: the guard stops only a switched one', async () => {
    open('A', 'no volume');
    expect(await files.copyFile('/workspace/a.md', '/workspace/b.md')).toEqual([{ path: '/workspace/b.md', size: 1 }]);
    expect(await files.readFile('/workspace/a.md')).toEqual({ type: 'text', content: 'box' });
    expect(boxCalls).toEqual(['copy /workspace/a.md /workspace/b.md', 'read /workspace/a.md']);
  });
});
