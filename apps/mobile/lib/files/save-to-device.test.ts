import { beforeEach, expect, mock, test } from 'bun:test';
import AsyncStorage from '@react-native-async-storage/async-storage';

import type { SaveToDeviceResult } from './save-to-device';

/**
 * The save-to-device copy contract (`lib/files/save-to-device`): the cached
 * source streams into the picked target with the FS layer's native transfer,
 * never through a whole-file buffer in JS (the same rule the download path
 * `downloadSandboxFileToCache` holds). These doubles record the copy
 * strategy; the streaming tests are RED on a `bytesSync()` whole-file read
 * and GREEN on the streaming copy. On iOS the save is the system export panel
 * (`KortixFileExport`), never the folder picker whose only action reads Open.
 */

const FOLDER_KEY = 'files.download-folder-uri';
const PICKER_URI = 'content://downloads/tree/master';

let folders = new Map<string, FolderDouble>();
let sources = new Map<string, Uint8Array[]>();
let wholeFileReads: string[] = [];
let pickerCalls = 0;
let pickerError: unknown = null;
let createdFiles: Array<{ folder: string; name: string; mime: string | null }> = [];
let folderOps: string[] = [];
let copies: Array<{ from: string; to: string }> = [];
const platform = { OS: 'android' };

/** The `KortixFileExport` native module: what the export panel answers, and every file it was handed. */
let exporter: { exported: string[]; answer: () => Promise<{ name: string; folder: string } | null> } | null = null;
const exportPanel = (answer: () => Promise<{ name: string; folder: string } | null>) => {
  exporter = { exported: [], answer };
  return exporter;
};

const chunkOf = (bytes: number, seed: number): Uint8Array => {
  const chunk = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i += 1) chunk[i] = (i + seed) % 251;
  return chunk;
};

const concatChunks = (chunks: Uint8Array[]): Uint8Array => {
  const total = chunks.reduce((n, chunk) => n + chunk.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return joined;
};

class RecordingTarget {
  readonly receivedChunks: Uint8Array[] = [];
  jsWrites = 0;
  failWrites = false;

  constructor(
    readonly createdName: string,
    readonly mime: string | null,
  ) {}

  get name(): string {
    return this.createdName;
  }

  write(bytes: Uint8Array): void {
    this.jsWrites += 1;
    if (this.failWrites) throw new Error('write refused');
    this.receivedChunks.push(bytes);
  }

  writableStream(): WritableStream<Uint8Array> {
    const target = this;
    return new WritableStream({
      write(chunk: Uint8Array): void {
        if (target.failWrites) throw new Error('write refused');
        target.receivedChunks.push(chunk);
      },
    });
  }
}

class FolderDouble {
  readonly children: RecordingTarget[] = [];
  readonly uri: string;
  private createFileFailWrites: boolean;

  /** `new Directory(uri)` or `new Directory(parent, name)`, as the real class takes it. */
  constructor(
    location: string | FolderDouble,
    readonly registeredName: string = '',
    existing: string[] = [],
    failNewTargets = false,
  ) {
    this.uri = typeof location === 'string' ? location : `${location.uri}/${registeredName}`;
    this.createFileFailWrites = failNewTargets; // every new target refuses its first write
    for (const existingName of existing) this.children.push(new RecordingTarget(existingName, null));
  }

  /** The real `Directory.name` is the last path segment; fresh instances read it from the registry. */
  get name(): string {
    return folders.get(this.uri)?.registeredName ?? this.uri.split('/').at(-1) ?? '';
  }

  get exists(): boolean {
    return true;
  }

  /** The module constructs fresh instances; state resolves through the registry. */
  private resolve(): FolderDouble {
    return folders.get(this.uri) ?? this;
  }

  list(): Array<{ name: string }> {
    return this.resolve().children;
  }

  create(): void {
    folderOps.push(`create ${this.uri}`);
  }

  delete(): void {
    folderOps.push(`delete ${this.uri}`);
  }

  createFile(name: string, mime: string | null): RecordingTarget {
    createdFiles.push({ folder: this.uri, name, mime });
    const target = new RecordingTarget(name, mime);
    const folder = this.resolve();
    target.failWrites = folder.createFileFailWrites;
    folder.children.push(target);
    return target;
  }

  static async pickDirectoryAsync(): Promise<FolderDouble> {
    pickerCalls += 1;
    if (pickerError) throw pickerError;
    return folders.get(PICKER_URI) ?? new FolderDouble(PICKER_URI, 'Downloads');
  }
}

class RecordingFile {
  readonly uri: string;

  /** `new File(uri)` or `new File(directory, name)`. */
  constructor(location: string | FolderDouble, name?: string) {
    this.uri = typeof location === 'string' ? location : `${location.uri}/${name}`;
  }

  /** A native copy: the bytes never pass through JS. */
  async copy(destination: RecordingFile): Promise<void> {
    copies.push({ from: this.uri, to: destination.uri });
    sources.set(destination.uri, sources.get(this.uri) ?? []);
  }

  bytesSync(): Uint8Array {
    wholeFileReads.push(this.uri);
    return concatChunks(sources.get(this.uri) ?? []);
  }

  readableStream(): ReadableStream<Uint8Array> {
    const chunks = sources.get(this.uri) ?? [];
    let index = 0;
    return new ReadableStream({
      pull(controller): void {
        if (index < chunks.length) controller.enqueue(chunks[index++]);
        else controller.close();
      },
    });
  }
}

/**
 * `downloadAsync` of `expo-file-system/legacy`: the status it answers with,
 * every download it started, the body seed per URL (default 41) and, per
 * call in order, an optional gate the transfer waits on before it writes.
 */
let downloadStatus = 200;
let downloads: Array<{ url: string; target: string; headers: Record<string, string> }> = [];
let downloadBodies = new Map<string, number>();
let downloadGates: Array<Promise<void>> = [];
let deletedCacheFiles: string[] = [];

mock.module('react-native', () => ({ Platform: platform }));
mock.module('expo', () => ({
  requireOptionalNativeModule: (name: string) =>
    name === 'KortixFileExport' && exporter
      ? {
          exportFile: (uri: string) => {
            exporter?.exported.push(uri);
            return exporter?.answer();
          },
        }
      : null,
}));
mock.module('expo-file-system', () => ({
  Directory: FolderDouble,
  File: RecordingFile,
  Paths: { cache: new FolderDouble('file:///cache', 'cache') },
}));
mock.module('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/',
  makeDirectoryAsync: async (uri: string) => {
    folderOps.push(`create ${uri}`);
  },
  downloadAsync: async (url: string, target: string, options: { headers: Record<string, string> }) => {
    downloads.push({ url, target, headers: options.headers });
    await downloadGates.shift();
    sources.set(target, [chunkOf(2_048, downloadBodies.get(url) ?? 41)]);
    return { status: downloadStatus, uri: target };
  },
  deleteAsync: async (target: string) => {
    deletedCacheFiles.push(target);
  },
}));

const { downloadToDevice, saveFileToDevice } = await import('./save-to-device');

const addSource = (uri: string, chunks: Uint8Array[]): void => {
  sources.set(uri, chunks);
};
const addFolder = (uri: string, name: string, existing: string[] = [], failNewTargets = false): FolderDouble => {
  const folder = new FolderDouble(uri, name, existing, failNewTargets);
  folders.set(uri, folder);
  return folder;
};
const lastTargetIn = (uri: string): RecordingTarget => {
  const target = folders.get(uri)?.children.at(-1);
  if (!target) throw new Error(`no target was created in ${uri}`);
  return target;
};

beforeEach(async () => {
  folders = new Map();
  sources = new Map();
  wholeFileReads = [];
  pickerCalls = 0;
  pickerError = null;
  createdFiles = [];
  folderOps = [];
  copies = [];
  exporter = null;
  platform.OS = 'android';
  downloadStatus = 200;
  downloads = [];
  downloadBodies = new Map();
  downloadGates = [];
  deletedCacheFiles = [];
  await AsyncStorage.removeItem(FOLDER_KEY);
  addFolder(PICKER_URI, 'Downloads');
});

test('a large source streams chunk by chunk into the target, never read whole', async () => {
  const chunks = [chunkOf(1_048_576, 3), chunkOf(1_048_576, 91), chunkOf(1_048_576, 147), chunkOf(1_048_576, 201)];
  addSource('file:///cache/archive.zip', chunks);

  const result = await saveFileToDevice('file:///cache/archive.zip', 'archive.zip');

  expect(result).toEqual({ status: 'saved', name: 'archive.zip', folder: 'Downloads' });
  expect(wholeFileReads).toEqual([]); // no bytesSync whole-file read
  const target = lastTargetIn(PICKER_URI);
  expect(target.jsWrites).toEqual(0); // no whole-file JS buffer write
  expect(target.receivedChunks.length).toBeGreaterThan(1); // chunked native transfer
  expect(concatChunks(target.receivedChunks)).toEqual(concatChunks(chunks));
  expect(createdFiles).toEqual([{ folder: PICKER_URI, name: 'archive.zip', mime: 'application/zip' }]);
});

test('a name that already exists gets the (1) suffix, never overwrites', async () => {
  addSource('file:///cache/report.md', [chunkOf(4_096, 7)]);
  const folder = addFolder(PICKER_URI, 'Downloads', ['report.md']);

  const result = await saveFileToDevice('file:///cache/report.md', 'report.md');

  expect(result).toEqual({ status: 'saved', name: 'report (1).md', folder: 'Downloads' });
  expect(createdFiles).toEqual([{ folder: PICKER_URI, name: 'report (1).md', mime: 'text/markdown' }]);
  expect(folder.children[0]?.receivedChunks).toEqual([]); // the existing file is untouched
});

test('a picker cancel returns cancelled and creates nothing', async () => {
  addSource('file:///cache/notes.md', [chunkOf(4_096, 13)]);
  pickerError = { code: 'DOCUMENT_PICKER_CANCELED', message: 'User canceled document picker' };

  const result = await saveFileToDevice('file:///cache/notes.md', 'notes.md');

  expect(result).toEqual({ status: 'cancelled' });
  expect(createdFiles).toEqual([]);
  expect(wholeFileReads).toEqual([]);
});

test('a remembered Android folder saves without opening the picker', async () => {
  addSource('file:///cache/data.json', [chunkOf(8_192, 17)]);
  const remembered = addFolder('content://other/tree/device', 'DeviceFolder');
  await AsyncStorage.setItem(FOLDER_KEY, remembered.uri);

  const result = await saveFileToDevice('file:///cache/data.json', 'data.json');

  expect(result).toEqual({ status: 'saved', name: 'data.json', folder: 'DeviceFolder' });
  expect(pickerCalls).toEqual(0);
  expect(await AsyncStorage.getItem(FOLDER_KEY)).toEqual(remembered.uri);
  expect(concatChunks(lastTargetIn(remembered.uri).receivedChunks)).toEqual(concatChunks(sources.get('file:///cache/data.json') ?? []));
});

test('a remembered folder that lost write access is forgotten and picked again', async () => {
  addSource('file:///cache/data.json', [chunkOf(8_192, 23)]);
  const lost = addFolder('content://other/tree/device', 'DeviceFolder', [], true);
  await AsyncStorage.setItem(FOLDER_KEY, lost.uri);

  const result = await saveFileToDevice('file:///cache/data.json', 'data.json');

  expect(result).toEqual({ status: 'saved', name: 'data.json', folder: 'Downloads' });
  expect(await AsyncStorage.getItem(FOLDER_KEY)).toEqual(PICKER_URI);
  const failed = lastTargetIn(lost.uri); // the failed remembered copy
  expect(failed.jsWrites).toEqual(0); // the failure path never fell back to a JS buffer write
  expect(failed.receivedChunks).toEqual([]);
  expect(wholeFileReads).toEqual([]); // the failure path never fell back to bytesSync
  expect(concatChunks(lastTargetIn(PICKER_URI).receivedChunks)).toEqual(concatChunks(sources.get('file:///cache/data.json') ?? []));
});

test('iOS saves through the system export panel, never the folder picker', async () => {
  platform.OS = 'ios';
  const chunks = [chunkOf(65_536, 5), chunkOf(65_536, 77)];
  addSource('file:///cache/clip.mp4', chunks);
  const panel = exportPanel(async () => ({ name: 'clip.mp4', folder: 'Downloads' }));

  const result = await saveFileToDevice('file:///cache/clip.mp4', 'clip.mp4');

  expect(result).toEqual({ status: 'saved', name: 'clip.mp4', folder: 'Downloads' });
  expect(pickerCalls).toEqual(0); // the Open-only folder picker never shows
  const [staged] = panel.exported;
  expect(staged).toMatch(/^file:\/\/\/cache\/export-\d+-\d+\/clip\.mp4$/);
  expect(copies).toEqual([{ from: 'file:///cache/clip.mp4', to: staged }]);
  expect(concatChunks(sources.get(staged ?? '') ?? [])).toEqual(concatChunks(chunks));
  expect(wholeFileReads).toEqual([]);
  expect(createdFiles).toEqual([]);
  expect(await AsyncStorage.getItem(FOLDER_KEY)).toBeNull(); // iOS remembers no folder
});

test('iOS exports the file under its own name, whatever the cache file is called', async () => {
  platform.OS = 'ios';
  addSource('file:///cache/review-outputs/head/out/Q3_report.pdf', [chunkOf(4_096, 9)]);
  const panel = exportPanel(async () => ({ name: 'Q3 report.pdf', folder: 'Documents' }));

  const result = await saveFileToDevice('file:///cache/review-outputs/head/out/Q3_report.pdf', 'Q3 report.pdf');

  expect(result).toEqual({ status: 'saved', name: 'Q3 report.pdf', folder: 'Documents' });
  expect(panel.exported).toHaveLength(1);
  expect(panel.exported[0]).toEndWith('/Q3 report.pdf');
});

test('a file saved at the top of Files never names the folder on disk', async () => {
  platform.OS = 'ios';
  addSource('file:///cache/a.png', [chunkOf(512, 1)]);
  exportPanel(async () => ({ name: 'a.png', folder: 'File Provider Storage' }));
  expect(await saveFileToDevice('file:///cache/a.png', 'a.png')).toEqual({ status: 'saved', name: 'a.png', folder: 'Files' });
});

test('each iOS export stages in a folder of its own, removed once the panel closes', async () => {
  platform.OS = 'ios';
  addSource('file:///cache/a.txt', [chunkOf(512, 1)]);
  // The first panel stays open; the module refuses a second one, as the native module does.
  let closeFirst: (answer: { name: string; folder: string } | null) => void = () => {};
  const answers: Array<() => Promise<{ name: string; folder: string } | null>> = [
    () =>
      new Promise((resolve) => {
        closeFirst = resolve;
      }),
    async () => {
      throw new Error('An export is already open.');
    },
  ];
  const panel = exportPanel(() => (answers.shift() ?? (async () => null))());

  const first = saveFileToDevice('file:///cache/a.txt', 'a.txt');
  await expect(saveFileToDevice('file:///cache/a.txt', 'a.txt')).rejects.toThrow('An export is already open.');
  const [firstStaged, secondStaged] = panel.exported;
  const folderOf = (uri: string | undefined) => uri?.slice(0, uri.lastIndexOf('/'));
  expect(folderOf(firstStaged)).not.toEqual(folderOf(secondStaged));
  // The refused export removed only its own folder: the open panel's copy is still there.
  expect(folderOps).toEqual([`create ${folderOf(firstStaged)}`, `create ${folderOf(secondStaged)}`, `delete ${folderOf(secondStaged)}`]);
  closeFirst({ name: 'a.txt', folder: 'Downloads' });
  expect(await first).toEqual({ status: 'saved', name: 'a.txt', folder: 'Downloads' });
  expect(folderOps.at(-1)).toEqual(`delete ${folderOf(firstStaged)}`);
});

test('iOS export cancel returns cancelled, and a second Download opens the panel again', async () => {
  platform.OS = 'ios';
  addSource('file:///cache/notes.txt', [chunkOf(1_024, 3)]);
  const answers = [null, { name: 'notes.txt', folder: 'Downloads' }];
  const panel = exportPanel(async () => answers.shift() ?? null);

  expect(await saveFileToDevice('file:///cache/notes.txt', 'notes.txt')).toEqual({ status: 'cancelled' });
  expect(await saveFileToDevice('file:///cache/notes.txt', 'notes.txt')).toEqual({
    status: 'saved',
    name: 'notes.txt',
    folder: 'Downloads',
  });
  expect(panel.exported).toHaveLength(2);
  expect(pickerCalls).toEqual(0);
});

test('an iOS export failure rejects, so the caller shows the error and allows a retry', async () => {
  platform.OS = 'ios';
  addSource('file:///cache/archive.zip', [chunkOf(1_024, 11)]);
  exportPanel(async () => {
    throw new Error('ERR_EXPORT_FAILED');
  });

  await expect(saveFileToDevice('file:///cache/archive.zip', 'archive.zip')).rejects.toThrow('ERR_EXPORT_FAILED');
  expect(pickerCalls).toEqual(0);
  // The staged copy goes on failure too.
  expect(folderOps.map((op) => op.split(' ')[0])).toEqual(['create', 'delete']);
});

test('an iOS binary without the export module keeps the folder picker', async () => {
  platform.OS = 'ios';
  addSource('file:///cache/image.png', [chunkOf(2_048, 19)]);

  const result = await saveFileToDevice('file:///cache/image.png', 'image.png');

  expect(result).toEqual({ status: 'saved', name: 'image.png', folder: 'Downloads' });
  expect(pickerCalls).toEqual(1);
  expect(await AsyncStorage.getItem(FOLDER_KEY)).toBeNull();
});

const folderOf = (uri: string): string => uri.slice(0, uri.lastIndexOf('/') + 1);

test('downloadToDevice streams the authenticated request to the cache, saves those bytes, then removes its cache folder', async () => {
  const request = { url: 'https://api.test/v1/workspaces/w1/files/raw?path=a.png', headers: { authorization: 'Bearer t' } };

  const result = await downloadToDevice(request, 'a.png');

  expect(result).toEqual({ status: 'saved', name: 'a.png', folder: 'Downloads' });
  const [download] = downloads;
  expect(download).toEqual({
    url: request.url,
    target: expect.stringMatching(/^file:\/\/\/cache\/download-\d+-\d+\/a\.png$/),
    headers: request.headers,
  });
  const saved = concatChunks(lastTargetIn(PICKER_URI).receivedChunks);
  expect(saved).toEqual(concatChunks(sources.get(download?.target ?? '') ?? []));
  expect(deletedCacheFiles).toEqual([folderOf(download?.target ?? '')]); // saved: its cache copy goes
});

test('downloadToDevice never saves an error body: it deletes it and throws the message', async () => {
  downloadStatus = 404;

  await expect(downloadToDevice({ url: 'https://api.test/x', headers: {} }, 'gone.zip')).rejects.toThrow(
    'Not found in this version. Refresh and try again.',
  );
  expect(deletedCacheFiles).toEqual([folderOf(downloads[0]?.target ?? '')]);
  expect(pickerCalls).toEqual(0);
  expect(createdFiles).toEqual([]);
});

test('two downloads of one name at once each save their own bytes', async () => {
  const first = { url: 'https://api.test/x/report.pdf', headers: {} };
  const second = { url: 'https://api.test/y/report.pdf', headers: {} };
  downloadBodies.set(first.url, 1).set(second.url, 2);
  const release: Array<() => void> = [];
  downloadGates = [0, 1].map(() => new Promise<void>((resolve) => release.push(resolve)));

  const saves = [downloadToDevice(first, 'report.pdf'), downloadToDevice(second, 'report.pdf')];
  for (let tick = 0; downloads.length < 2 && tick < 50; tick += 1) await Promise.resolve();
  // Both transfers finish before either save copies its file.
  for (const done of release) done();
  const results = await Promise.all(saves);

  const [firstTarget = '', secondTarget = ''] = downloads.map((download) => download.target);
  expect(firstTarget).not.toEqual(secondTarget);
  const savedTargets = folders.get(PICKER_URI)?.children ?? [];
  const bytesOf = (result: SaveToDeviceResult | undefined) =>
    concatChunks(
      savedTargets.find((target) => result?.status === 'saved' && target.name === result.name)
        ?.receivedChunks ?? [],
    );
  expect(bytesOf(results[0])).toEqual(chunkOf(2_048, 1));
  expect(bytesOf(results[1])).toEqual(chunkOf(2_048, 2));
  expect(deletedCacheFiles.sort()).toEqual([folderOf(firstTarget), folderOf(secondTarget)].sort());
});
