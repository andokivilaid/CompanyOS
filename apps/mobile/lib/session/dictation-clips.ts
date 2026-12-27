/**
 * Dictation clips kept on the phone until their words reach the composer.
 *
 * The recorder writes each clip straight into the app's document directory
 * (`expo-audio` `directory: 'document'`), which survives routine cache eviction, under a name
 * that carries the signed-in user and the workspace. A clip leaves the phone's
 * storage only when its words were put in the composer, when the user cancels
 * or discards it, or at sign-out. A failed upload, a closed screen, a killed
 * app or a locked phone leaves it on disk, and the composer offers it again.
 * Neither the audio nor the text is stored on the server.
 */
import { isDictationConsumed } from '@/stores/composer-draft-store';
import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';

import { log } from '@/lib/logger';

const PREFIX = 'dictation-';

/** Where `expo-audio` writes a `document` recording: `ExpoAudio/` on iOS, `Audio/` on Android. */
function clipDirectory(): string {
  return `${FileSystem.documentDirectory}${Platform.OS === 'ios' ? 'ExpoAudio' : 'Audio'}/`;
}

/**
 * The recorder's file name (no extension) for a new clip of this user in this
 * workspace: its start time, then a random tag, so a new take never reuses a kept clip's file.
 */
export function clipFileName(userId: string, projectId: string, now = Date.now()): string {
  return `${PREFIX}${userId}-${projectId}-${now}-${Math.random().toString(36).slice(2, 8)}`;
}

/** The kept clips of this user in this workspace, oldest first, from a directory listing. */
export function clipsOf(fileNames: readonly string[], userId: string, projectId: string): string[] {
  const own = `${PREFIX}${userId}-${projectId}-`;
  const stamp = (name: string) => Number(name.slice(own.length).split(/[-.]/)[0]) || 0;
  return fileNames
    .filter((name) => name.startsWith(own))
    .sort((a, b) => stamp(a) - stamp(b))
    .map((name) => clipDirectory() + name);
}

async function listClipDirectory(): Promise<string[]> {
  const dir = clipDirectory();
  const info = await FileSystem.getInfoAsync(dir);
  return info.exists ? FileSystem.readDirectoryAsync(dir) : [];
}

/** The clips waiting for their words, oldest first. An unreadable directory reads as none. */
export async function keptClips(userId: string, projectId: string): Promise<string[]> {
  try {
    const clips = clipsOf(await listClipDirectory(), userId, projectId);
    const states = await Promise.all(clips.map((uri) => isDictationConsumed(uri)));
    return clips.filter((_uri, index) => !states[index]);
  } catch (error) {
    log.warn('[dictation] could not list kept clips', error);
    return [];
  }
}

export function removeClip(uri: string | null | undefined): Promise<void> {
  if (!uri) return Promise.resolve();
  return FileSystem.deleteAsync(uri, { idempotent: true }).catch((error) =>
    log.warn('[dictation] could not delete the clip', error)
  );
}

/** Sign-out and account deletion: every kept clip goes, so the next person on the phone never gets one. */
export async function removeAllClips(): Promise<void> {
  try {
    const names = await listClipDirectory();
    await Promise.all(names.filter((name) => name.startsWith(PREFIX)).map((name) => removeClip(clipDirectory() + name)));
  } catch (error) {
    log.warn('[dictation] could not clear kept clips', error);
  }
}

