/**
 * The open session's /workspace files go through its Workspace Volume while
 * its computer does not run. Through the box, a read of a stopped computer
 * answered 503 and a write woke it: no file of a stopped session could be
 * listed, previewed or uploaded without starting it.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';

type Volume = { box: string; writable: boolean };
let volume: Volume | Error = { box: 'stopped', writable: true };
const volumeCalls: string[] = [];
const boxCalls: string[] = [];
/** Paths the volume refuses a create-only write at (409, taken). */
const taken = new Set<string>();
let refuseWritesAsStarted = false;
let reads = 0;

const realSdk = await import('@kortix/sdk');
const { ApiError, WORKSPACE_VOLUME_MOUNTED_CODE } = realSdk;
const volumeWrite = async (op: string) => {
  if (refuseWritesAsStarted) {
    // The computer started between the state read and the write.
    volume = { box: 'running', writable: false };
    throw new ApiError('started', { status: 409, code: WORKSPACE_VOLUME_MOUNTED_CODE });
  }
  volumeCalls.push(op);
};
mock.module('@kortix/sdk', () => ({
  ...realSdk,
  getWorkspaceVolume: async () => {
    if (volume instanceof Error) throw volume;
    return { name: 'kws-s1', region: null, mount: '/workspace', ...volume };
  },
  listWorkspaceVolumeFiles: async (_p: string, _s: string, path: string) => {
    volumeCalls.push(`list ${path}`);
    return [{ name: 'a.txt', path: `${path}/a.txt`, type: 'file', size: 2, mtime: 1 }];
  },
  readWorkspaceVolumeFile: async (_p: string, _s: string, path: string) => {
    volumeCalls.push(`read ${path}`);
    // Each read finds a newer version: another writer saved in between.
    return { blob: new Blob(['hi'], { type: 'application/octet-stream' }), version: `"v${++reads}"` };
  },
  writeWorkspaceVolumeFile: async (_p: string, _s: string, path: string, body: Blob, options: { overwrite?: boolean; ifMatch?: string }) => {
    if (options.overwrite === false && taken.has(path)) throw new ApiError('taken', { status: 409 });
    await volumeWrite(`write ${path} overwrite=${options.overwrite}${options.ifMatch ? ` if-match=${options.ifMatch}` : ''}`);
    return { path, size: body.size, version: 'v2' };
  },
  makeWorkspaceVolumeFolder: async (_p: string, _s: string, path: string) => volumeWrite(`mkdir ${path}`),
  moveWorkspaceVolumeFile: async (_p: string, _s: string, from: string, to: string) => volumeWrite(`move ${from} ${to}`),
  deleteWorkspaceVolumeFile: async (_p: string, _s: string, path: string) => volumeWrite(`delete ${path}`),
  listFiles: async (path: string) => (boxCalls.push(`list ${path}`), []),
  readFile: async (path: string) => (boxCalls.push(`read ${path}`), { type: 'text', content: 'box' }),
  readBlob: async (path: string) => (boxCalls.push(`read ${path}`), new Blob(['box'])),
  uploadFile: async (_f: Blob, dir?: string, name?: string) => (boxCalls.push(`upload ${dir} ${name}`), [{ path: `${dir}/${name}`, size: 1 }]),
  writeFile: async (path: string) => (boxCalls.push(`write ${path}`), { path, bytes: 1 }),
  createFile: async (path: string) => (boxCalls.push(`create ${path}`), [{ path, size: 0 }]),
  copyFile: async (from: string, to: string) => (boxCalls.push(`copy ${from} ${to}`), [{ path: to, size: 1 }]),
  deleteFile: async (path: string) => (boxCalls.push(`delete ${path}`), true),
  mkdir: async (path: string) => (boxCalls.push(`mkdir ${path}`), true),
  renameFile: async (from: string, to: string) => (boxCalls.push(`rename ${from} ${to}`), true),
}));

const { setSessionDriveFilesScope } = await import('./session-drive-files');
const { ownerVolumeForRead, volumeBlobVersion, WorkspaceVolumeBusyError, WorkspaceVolumeTooLargeError } = await import('./session-workspace-volume');
const files = await import('./runtime-files');

let undo: (() => void) | null = null;
afterEach(() => {
  undo?.();
  undo = null;
  volumeCalls.length = 0;
  boxCalls.length = 0;
  taken.clear();
  refuseWritesAsStarted = false;
  reads = 0;
});

function openSession(state: Volume | Error) {
  volume = state;
  const queryClient = new QueryClient();
  undo = setSessionDriveFilesScope({ projectId: 'p1', sessionId: 's1', queryClient });
  return queryClient;
}

async function everyOperation() {
  const listed = await files.listFiles('/workspace');
  const content = await files.readFile('/workspace/a.txt');
  await files.readFileAsBlob('/workspace/a.txt');
  const uploaded = await files.uploadFile(new File(['x'], 'up.txt'), '/workspace/in');
  await files.writeFile('/workspace/a.txt', new Blob(['new']));
  await files.createFile('/workspace/new.md');
  await files.mkdirFile('/workspace/dir');
  await files.renameFile('/workspace/a.txt', '/workspace/b.txt');
  await files.deleteFile('/workspace/b.txt');
  return { listed, content, uploaded };
}

describe('session workspace volume routing', () => {
  test('a relative path names the same /workspace path, resolved as the box resolves it: the API gets no dot segment', async () => {
    openSession({ box: 'stopped', writable: true });
    for (const path of ['.', './report', 'report', '/workspace/']) await files.listFiles(path);
    await files.readFile('./notes.md');
    await files.readFileAsBlob('/workspace/./report/../img.png');
    await files.renameFile('./a.txt', 'report/../b.txt');
    await files.mkdirFile('./dir');
    await files.deleteFile('/workspace/dir/.');
    expect(volumeCalls).toEqual([
      'list /workspace', 'list /workspace/report', 'list /workspace/report', 'list /workspace',
      'read /workspace/notes.md', 'read /workspace/img.png',
      'move /workspace/a.txt /workspace/b.txt', 'mkdir /workspace/dir', 'delete /workspace/dir',
    ]);
    expect(boxCalls).toEqual([]);
  });

  test('a name that starts or ends with a space is its own file: the volume gets the exact path, never its trimmed sibling', async () => {
    openSession({ box: 'stopped', writable: true });
    await files.listFiles('/workspace/dir ');
    await files.readFile('/workspace/report.txt ');
    await files.renameFile('/workspace/ report.txt', '/workspace/dir /report.txt  ');
    await files.mkdirFile(' new');
    await files.deleteFile('/workspace/report.txt ');
    expect(volumeCalls).toEqual([
      'list /workspace/dir ', 'read /workspace/report.txt ',
      'move /workspace/ report.txt /workspace/dir /report.txt  ', 'mkdir /workspace/ new', 'delete /workspace/report.txt ',
    ]);
    expect(boxCalls).toEqual([]);
  });

  test('a stopped computer: every operation goes to the volume and none reaches the box', async () => {
    openSession({ box: 'stopped', writable: true });
    const { listed, content, uploaded } = await everyOperation();
    expect(listed).toEqual([{ name: 'a.txt', path: '/workspace/a.txt', absolute: '/workspace/a.txt', type: 'file', ignored: false }]);
    expect(content).toEqual({ type: 'text', content: 'hi', revision: '"v1"' });
    expect(uploaded).toEqual([{ path: '/workspace/in/up.txt', size: 1 }]);
    expect(volumeCalls).toEqual([
      'list /workspace',
      'read /workspace/a.txt',
      'read /workspace/a.txt',
      'write /workspace/in/up.txt overwrite=false',
      'write /workspace/a.txt overwrite=true',
      'write /workspace/new.md overwrite=false',
      'mkdir /workspace/dir',
      'move /workspace/a.txt /workspace/b.txt',
      'delete /workspace/b.txt',
    ]);
    expect(boxCalls).toEqual([]);
  });

  test('a running computer: reads come from the volume (the API commits the box first), writes go through the box', async () => {
    openSession({ box: 'running', writable: false });
    await everyOperation();
    expect(volumeCalls).toEqual(['list /workspace', 'read /workspace/a.txt', 'read /workspace/a.txt']);
    expect(boxCalls).toEqual([
      'upload /workspace/in undefined',
      'write /workspace/a.txt',
      'create /workspace/new.md',
      'mkdir /workspace/dir',
      'rename /workspace/a.txt /workspace/b.txt',
      'delete /workspace/b.txt',
    ]);
  });

  test('a stopped computer whose volume takes no writes yet: reads from the volume, a write is refused and never reaches (wakes) the box', async () => {
    openSession({ box: 'stopped', writable: false });
    await files.listFiles('/workspace');
    await expect(files.mkdirFile('/workspace/dir')).rejects.toMatchObject({ code: 'workspace_volume_busy', status: 409 });
    await expect(files.uploadFile(new File(['x'], 'up.txt'), '/workspace')).rejects.toBeInstanceOf(WorkspaceVolumeBusyError);
    expect(volumeCalls).toEqual(['list /workspace']);
    expect(boxCalls).toEqual([]);
  });

  test('a save lands on the exact path, only on the version it was read at; a host progress callback that throws never fails a landed upload', async () => {
    openSession({ box: 'stopped', writable: true });
    const read = await files.readFile('/workspace/notes.md');
    await files.saveFile('/workspace/notes.md', new Blob(['edited']), read.revision);
    const landed = await files.uploadFile(new File(['x'], 'up.txt'), '/workspace', undefined, {
      onProgress: () => {
        throw new Error('host render failed');
      },
    });
    expect(landed).toEqual([{ path: '/workspace/up.txt', size: 1 }]);
    expect(volumeCalls).toEqual(['read /workspace/notes.md', 'write /workspace/notes.md overwrite=true if-match="v1"', 'write /workspace/up.txt overwrite=false']);
    expect(boxCalls).toEqual([]);
  });

  test('a computer that started between the check and the write: the write goes through the box', async () => {
    openSession({ box: 'stopped', writable: true });
    refuseWritesAsStarted = true;
    expect(await files.deleteFile('/workspace/a.txt')).toBe(true);
    expect(boxCalls).toEqual(['delete /workspace/a.txt']);
  });

  test('an upload never replaces a file: a taken name lands under a suffixed name; a create over a file throws FileExistsError', async () => {
    openSession({ box: 'none', writable: true });
    taken.add('/workspace/up.txt');
    const [landed] = await files.uploadFile(new File(['x'], 'up.txt'));
    expect(landed?.path).toMatch(/^\/workspace\/up-[0-9a-f]{8}\.txt$/);
    taken.add('/workspace/new.md');
    await expect(files.createFile('/workspace/new.md')).rejects.toBeInstanceOf(realSdk.FileExistsError);
    expect(boxCalls).toEqual([]);
  });

  test('the box path stays for: no open session, a session without a volume, a path outside /workspace, a file over 64 MiB', async () => {
    volume = { box: 'stopped', writable: true };
    await files.listFiles('/workspace');
    openSession(new ApiError('no volume', { status: 404, code: 'no_workspace_volume' }));
    await files.readFile('/workspace/a.txt');
    undo?.();
    openSession({ box: 'stopped', writable: true });
    await files.listFiles('/tmp');
    openSession({ box: 'running', writable: false });
    await files.uploadFile(new File([new Uint8Array(65 * 1024 * 1024)], 'big.bin'), '/workspace');
    expect(volumeCalls).toEqual([]);
    expect(boxCalls).toEqual(['list /workspace', 'read /workspace/a.txt', 'list /tmp', 'upload /workspace undefined']);
  });

  test('a delete, mkdir or move names an absolute path as the box does: /drives/x stays /drives/x (refused), never /workspace/drives/x', async () => {
    openSession({ box: 'stopped', writable: true });
    await files.deleteFile('/drives/me/x.txt');
    await files.mkdirFile('//drives/me/dir');
    await files.renameFile('/drives/./me/a.txt', '/workspace/a.txt');
    await files.renameFile('/workspace/a.txt', '/drives/me/a.txt');
    await files.deleteFile('/README.md');
    // A bare `drives/…` is relative, and a write anchors any path under /workspace: the box does the same.
    await files.deleteFile('drives/x.txt');
    await files.writeFile('/drives/me/x.txt', new Blob(['x']));
    expect(volumeCalls).toEqual([
      'delete /drives/me/x.txt', 'mkdir /drives/me/dir', 'move /drives/me/a.txt /workspace/a.txt', 'move /workspace/a.txt /drives/me/a.txt', 'delete /README.md',
      'delete /workspace/drives/x.txt', 'write /workspace/drives/me/x.txt overwrite=true',
    ]);
    expect(boxCalls).toEqual([]);
  });

  test('an Agent chat (a scope with no open session) is no session: the box path, and no volume of session null', async () => {
    volume = { box: 'stopped', writable: true };
    undo = setSessionDriveFilesScope({ projectId: 'p1', sessionId: null, queryClient: new QueryClient() });
    await files.listFiles('/workspace');
    await files.mkdirFile('/workspace/d');
    expect(volumeCalls).toEqual([]);
    expect(boxCalls).toEqual(['list /workspace', 'mkdir /workspace/d']);
  });

  test('a file over 64 MiB while the computer is stopped is refused and never reaches (wakes) the box', async () => {
    openSession({ box: 'stopped', writable: true });
    await expect(files.uploadFile(new File([new Uint8Array(65 * 1024 * 1024)], 'big.bin'), '/workspace')).rejects.toMatchObject({ code: 'workspace_volume_too_large', status: 413 });
    await expect(files.writeFile('/workspace/big.bin', new Blob([new Uint8Array(65 * 1024 * 1024)]))).rejects.toBeInstanceOf(WorkspaceVolumeTooLargeError);
    expect(boxCalls).toEqual([]);
  });

  test.each([503, 404, 403])('a volume lookup HTTP %i does not send reads or writes to the box', async (status) => {
    const error = new ApiError('Workspace volume lookup failed', { status });
    openSession(error);
    await expect(files.mkdirFile('/workspace/d')).rejects.toBe(error);
    await expect(files.listFiles('/workspace')).rejects.toBe(error);
    await expect(files.readFileAsBlob('/workspace/report.pdf')).rejects.toBe(error);
    await expect(files.readFile('/workspace/a.txt')).rejects.toBe(error);
    expect(volumeCalls).toEqual([]);
    expect(boxCalls).toEqual([]);
  });

  test('a failed refresh cannot reuse a cached legacy result to send reads to the box', async () => {
    const client = openSession(new ApiError('no volume', { status: 404, code: 'no_workspace_volume' }));
    const queryKey = ['workspace-volume', 'p1', 's1'];
    await files.readFile('/workspace/report.pdf');
    const error = new ApiError('lookup failed', { status: 503 });
    volume = error;
    await expect(client.fetchQuery({ queryKey, staleTime: 0, queryFn: () => Promise.reject(error) })).rejects.toBe(error);
    await expect(files.readFileAsBlob('/workspace/report.pdf')).rejects.toBe(error);
    expect(boxCalls).toEqual(['read /workspace/report.pdf']);
  });

  test('an embedded preview of another session reads its volume whatever its computer does', async () => {
    const owner = { projectId: 'p2', sessionId: 's2' };
    volume = { box: 'stopped', writable: false };
    expect(await ownerVolumeForRead(owner, '/workspace/report.pdf')).toEqual(owner);
    expect(await ownerVolumeForRead(owner, 'report.pdf')).toEqual(owner);
    expect(await ownerVolumeForRead(owner, '/tmp/report.pdf')).toBeNull();
    // Its computer runs: still the volume (the API commits the box first).
    volume = { box: 'running', writable: false };
    expect(await ownerVolumeForRead(owner, '/workspace/report.pdf')).toEqual(owner);
    volume = new ApiError('no volume', { status: 404, code: 'no_workspace_volume' });
    expect(await ownerVolumeForRead(owner, '/workspace/report.pdf')).toBeNull();
    // An unknown box state is not permission to write through either adapter.
    openSession({ box: 'migrating', writable: true });
    await expect(files.mkdirFile('/workspace/d')).rejects.toBeInstanceOf(WorkspaceVolumeBusyError);
    expect(boxCalls).toEqual([]);
  });

  test('a save on a version read from the volume never becomes an unconditional box write: the computer started, so it asks for a reload', async () => {
    openSession({ box: 'stopped', writable: true });
    const read = await files.readFile('/workspace/notes.md');
    // Started before Save: the state says running.
    volume = { box: 'running', writable: false };
    await expect(files.saveFile('/workspace/notes.md', new Blob(['edited']), read.revision)).rejects.toMatchObject({ code: 'file_changed', status: 409 });
    // Started between the state read and the volume write (409 mounted, then the state says running).
    volume = { box: 'stopped', writable: true };
    refuseWritesAsStarted = true;
    await expect(files.saveFile('/workspace/notes.md', new Blob(['edited']), read.revision)).rejects.toMatchObject({ code: 'file_changed', status: 409 });
    expect(boxCalls).toEqual([]);
    // Bytes never read from the volume, no version named (a plain write): the box still carries it.
    await files.saveFile('/workspace/other.md', new Blob(['edited']));
    expect(boxCalls).toEqual(['write /workspace/other.md']);
  });

  test('a draft opened while the computer ran (overwriteOnBox): through the box while it runs, through the volume on its version once stopped', async () => {
    openSession({ box: 'running', writable: false });
    await files.saveFile('/workspace/book.xlsx', new Blob(['a']), '"v1"', { overwriteOnBox: true });
    expect(boxCalls).toEqual(['write /workspace/book.xlsx']);
    volume = { box: 'stopped', writable: true };
    await files.saveFile('/workspace/book.xlsx', new Blob(['b']), '"v1"', { overwriteOnBox: true });
    expect(volumeCalls).toEqual(['write /workspace/book.xlsx overwrite=true if-match="v1"']);
  });

  test('a binary editor saves on the version of the bytes its draft was made from, not a newer read of the same path', async () => {
    openSession({ box: 'stopped', writable: true });
    const draft = await files.readFileAsBlob('/workspace/data.sqlite');
    // A background read replaces the preview with a newer version; the draft keeps its own bytes.
    const newer = await files.readFileAsBlob('/workspace/data.sqlite');
    expect([volumeBlobVersion(draft), volumeBlobVersion(newer)]).toEqual(['"v1"', '"v2"']);
    const saved = await files.saveFile('/workspace/data.sqlite', new Blob([new Uint8Array([1, 2])]), volumeBlobVersion(draft));
    expect(volumeCalls.at(-1)).toBe('write /workspace/data.sqlite overwrite=true if-match="v1"');
    // The version it wrote, in the read's ETag form: the next save's condition.
    expect(saved.revision).toBe('"v2"');
    // Those bytes never become an unconditional box write once the computer started.
    volume = { box: 'running', writable: false };
    await expect(files.saveFile('/workspace/data.sqlite', new Blob([new Uint8Array([4])]), volumeBlobVersion(draft))).rejects.toMatchObject({ code: 'file_changed' });
    expect(boxCalls).toEqual([]);
  });
});
