/**
 * An image or a video on the phone: one tap puts it in Photos (the gallery on
 * Android), and Share hands it to another app. Everything else, and a picture
 * Photos does not take, is a file: `save-to-device`.
 *
 * Native halves: `modules/kortix-context-menu/ios/KortixFileExportModule.swift`
 * and `modules/kortix-file-export` (Android).
 */
import { requireOptionalNativeModule } from 'expo';
import * as FileSystem from 'expo-file-system/legacy';
import { Platform, Share } from 'react-native';

import { mediaKind } from './media-items';
import { mimeTypeForFile } from './mime-type';
import { saveFileToDevice, type SaveToDeviceResult } from './save-to-device';

interface PhotosModule {
  /** False: not allowed (iPhone), or a version of Android that needs a folder. */
  savePhoto?(uri: string, name: string, mime: string): Promise<boolean>;
  /** Android only: iPhone's share sheet is React Native's own. */
  share?(uri: string, name: string, mime: string): Promise<void>;
}

const native = () => requireOptionalNativeModule<PhotosModule>('KortixFileExport');

const mimeOf = (name: string) =>
  mimeTypeForFile(name) ?? (mediaKind(name) === 'video' ? 'video/*' : mediaKind(name) === 'image' ? 'image/*' : 'application/octet-stream');

/** Photos took it; false when it did not and the file needs another place. */
async function addToPhotos(uri: string, name: string): Promise<boolean> {
  const mime = mimeOf(name);
  const save = mediaKind(name) && !mime.endsWith('/*') ? native()?.savePhoto : undefined;
  if (!save) return false;
  // Rejected: a format Photos does not take. It can still be saved as a file.
  return save(uri, name, mime).catch(() => false);
}

/** Saves the cached file `uri` as `name`: an image or a video in Photos, any other file in a folder. */
export async function saveToPhone(uri: string, name: string): Promise<SaveToDeviceResult> {
  if (await addToPhotos(uri, name)) return { status: 'saved', name, folder: 'Photos' };
  return saveFileToDevice(uri, name);
}

/** On iPhone without the native half, each file would open its own panel. */
export const canSaveAll = (): boolean => Platform.OS === 'android' || !!native()?.savePhoto;

/**
 * Saves several, one after another; how many arrived. One that fails does not
 * stop the rest. iPhone never opens a panel per file: what Photos refuses is
 * counted as not saved.
 */
export async function saveAllToPhone<T extends { name: string }>(files: readonly T[], fetch: (file: T) => Promise<string>): Promise<number> {
  let saved = 0;
  for (const file of files) {
    let uri: string | undefined;
    try {
      uri = await fetch(file);
      if (Platform.OS === 'ios') saved += (await addToPhotos(uri, file.name)) ? 1 : 0;
      else {
        const result = await saveToPhone(uri, file.name);
        // The folder picker was closed: do not ask again for the next one.
        if (result.status === 'cancelled') return saved;
        saved += 1;
      }
    } catch {
      // Counted by the caller.
    } finally {
      if (uri) void FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
    }
  }
  return saved;
}

/** False on an Android build made before the native half. */
export const canShare = (): boolean => Platform.OS === 'ios' || !!native()?.share;

const SHARE_FOLDER = 'share-';
/** Another app may still read a shared file after the sheet closes. */
const SHARE_KEPT_MS = 60 * 60 * 1000;

async function dropOldShares(cache: string): Promise<void> {
  const names = await FileSystem.readDirectoryAsync(cache).catch(() => []);
  for (const name of names) {
    if (!name.startsWith(SHARE_FOLDER) || Date.now() - Number(name.slice(SHARE_FOLDER.length)) < SHARE_KEPT_MS) continue;
    await FileSystem.deleteAsync(`${cache}${name}`, { idempotent: true }).catch(() => {});
  }
}

/** Opens the system share sheet on the cached file `uri`, under its own name. Takes the file over. */
export async function shareFile(uri: string, name: string): Promise<void> {
  const cache = FileSystem.cacheDirectory ?? '';
  await dropOldShares(cache);
  const folder = `${cache}${SHARE_FOLDER}${Date.now()}/`;
  await FileSystem.makeDirectoryAsync(folder, { intermediates: true });
  const target = `${folder}${encodeURIComponent(name.replace(/[/\\]/g, '_'))}`;
  await FileSystem.moveAsync({ from: uri, to: target });
  if (Platform.OS === 'ios') {
    await Share.share({ url: target });
    return;
  }
  const share = native()?.share;
  if (!share) throw new Error('Sharing needs a newer version of the app');
  await share(await FileSystem.getContentUriAsync(target), name, mimeOf(name));
}
