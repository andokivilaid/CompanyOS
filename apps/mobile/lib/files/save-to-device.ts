/**
 * Download = save the file on the device, never "open it in some app"
 * (Jay, 2026-09-28: a .md Download opened a Markdown viewer instead of
 * saving the file).
 *
 * - iOS: the system export panel (`UIDocumentPickerViewController` for
 *   exporting, the local module `KortixFileExport`): the person picks a
 *   folder in Files and the system saves a copy there under the file's own
 *   name. Never the folder picker: its only action reads Open, which reads as
 *   an import, and a folder it cannot open was a silent cancel. A binary built
 *   before the module keeps the folder picker.
 * - Android: the system folder picker (Storage Access Framework) the first
 *   time, preset to Downloads by the system. The grant is persistable
 *   (`FilePickerContract` takes it), so the folder is remembered and every
 *   later Download saves there with no prompt. A folder that went away or lost
 *   its grant is forgotten and picked again.
 *
 * The file is fetched to the cache first (`downloadSandboxFileToCache`,
 * `downloadToDevice`); this copies it into the chosen folder under a name
 * that does not overwrite an existing file.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { requireOptionalNativeModule } from 'expo';
import { Directory, File, Paths } from 'expo-file-system';
import * as LegacyFileSystem from 'expo-file-system/legacy';
import { Platform } from 'react-native';

import { downloadFailureMessage } from './download-status';
import { availableFileName } from './file-name';
import { mimeTypeForFile } from './mime-type';

const FOLDER_KEY = 'files.download-folder-uri';

export type SaveToDeviceResult =
  | { status: 'saved'; name: string; folder: string }
  | { status: 'cancelled' };

/** `modules/kortix-context-menu/ios/KortixFileExportModule.swift`. */
interface FileExporter {
  /** The saved copy's name and folder; `null` when the person cancels. */
  exportFile(uri: string): Promise<{ name: string; folder: string } | null>;
}

/** The top folders of Files carry internal names on disk: never show those. */
const FILES_ROOTS: Record<string, string> = {
  'File Provider Storage': 'Files',
  'com~apple~CloudDocs': 'iCloud Drive',
};

let exportSeq = 0;

/**
 * iOS: the export panel saves the file under its own name, so the cached
 * copy is staged as `name` first (a cache file can carry another name), in a
 * folder of its own that goes once the panel closes: a second Download that
 * starts while a panel is open never touches the first one's copy.
 */
async function exportOnIos(exporter: FileExporter, sourceUri: string, name: string): Promise<SaveToDeviceResult> {
  const staging = new Directory(Paths.cache, `export-${Date.now()}-${++exportSeq}`);
  staging.create();
  try {
    const staged = new File(staging, name);
    await new File(sourceUri).copy(staged);
    const saved = await exporter.exportFile(staged.uri);
    return saved
      ? { status: 'saved', name: saved.name, folder: FILES_ROOTS[saved.folder] ?? saved.folder }
      : { status: 'cancelled' };
  } finally {
    staging.delete();
  }
}

function isPickerCancel(error: unknown): boolean {
  const text = `${(error as { code?: string })?.code ?? ''} ${(error as Error)?.message ?? ''}`;
  return /cancel/i.test(text);
}

async function pickFolder(): Promise<Directory | null> {
  try {
    return await Directory.pickDirectoryAsync();
  } catch (error) {
    if (isPickerCancel(error)) return null;
    throw error;
  }
}

async function rememberedFolder(): Promise<Directory | null> {
  const uri = await AsyncStorage.getItem(FOLDER_KEY).catch(() => null);
  if (!uri) return null;
  try {
    const folder = new Directory(uri);
    if (folder.exists) return folder;
  } catch {
    // The grant is gone: pick again.
  }
  await AsyncStorage.removeItem(FOLDER_KEY).catch(() => {});
  return null;
}

async function writeInto(folder: Directory, sourceUri: string, name: string): Promise<string> {
  const existing = new Set(
    folder
      .list()
      .map((entry) => entry.name)
      .filter((entryName): entryName is string => typeof entryName === 'string'),
  );
  const finalName = availableFileName(name, (candidate) => existing.has(candidate));
  const target = folder.createFile(finalName, mimeTypeForFile(finalName) ?? 'application/octet-stream');
  // Streams chunk by chunk with the FS layer's native handles: never a whole-file buffer in JS.
  await new File(sourceUri).readableStream().pipeTo(target.writableStream());
  return target.name ?? finalName;
}

/** Save the cached file `sourceUri` as `name` in a folder on the device. */
export async function saveFileToDevice(sourceUri: string, name: string): Promise<SaveToDeviceResult> {
  if (Platform.OS === 'ios') {
    const exporter = requireOptionalNativeModule<FileExporter>('KortixFileExport');
    if (exporter) return exportOnIos(exporter, sourceUri, name);
  }
  if (Platform.OS === 'android') {
    const remembered = await rememberedFolder();
    if (remembered) {
      try {
        return { status: 'saved', name: await writeInto(remembered, sourceUri, name), folder: remembered.name };
      } catch {
        // Lost write access to the remembered folder: forget it and pick again.
        await AsyncStorage.removeItem(FOLDER_KEY).catch(() => {});
      }
    }
  }
  const folder = await pickFolder();
  if (!folder) return { status: 'cancelled' };
  const saved = await writeInto(folder, sourceUri, name);
  if (Platform.OS === 'android') await AsyncStorage.setItem(FOLDER_KEY, folder.uri).catch(() => {});
  return { status: 'saved', name: saved, folder: folder.name };
}

let downloadSeq = 0;

/**
 * Stream an authenticated download (`{ url, headers }` from the SDK) to the
 * cache, then save it on the device. Each download gets a cache folder of its
 * own, so two downloads of one name never write the same file, and that
 * folder goes once the save ends, whatever the outcome. `downloadAsync`
 * writes the body whatever the status, so a 401 or 404 body used to be saved
 * as the file (COR-155): a non-2xx status throws the message to show.
 */
export async function downloadToDevice(
  request: { url: string; headers: Record<string, string> },
  name: string,
): Promise<SaveToDeviceResult> {
  const folder = `${LegacyFileSystem.cacheDirectory}download-${Date.now()}-${++downloadSeq}/`;
  const target = `${folder}${name}`;
  try {
    await LegacyFileSystem.makeDirectoryAsync(folder, { intermediates: true });
    const { status } = await LegacyFileSystem.downloadAsync(request.url, target, {
      headers: request.headers,
    });
    const failure = downloadFailureMessage(status);
    if (failure) throw new Error(failure);
    return await saveFileToDevice(target, name);
  } finally {
    await LegacyFileSystem.deleteAsync(folder, { idempotent: true }).catch(() => {});
  }
}
