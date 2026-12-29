'use client';

import { revealDesktopFile, type DesktopDownload } from '../../internal/lib/desktop';

/** The files this window downloaded, by `fileKey`: their menus can show them on this computer. */
const downloaded = new Map<string, DesktopDownload>();

/** Downloads started by "Show in Finder": the folder opens when they land. */
const revealing = new Set<string>();

/** Keeps a finished download. True: "Show in Finder" started it, so its folder opens in place of a toast. */
export function rememberDownload(download: DesktopDownload): boolean {
  const { key } = download;
  if (!key) return false;
  const reveal = revealing.delete(key);
  if (download.state === 'completed') downloaded.set(key, download);
  return reveal && download.state === 'completed';
}

/** Show the file in the system's file manager. One that is not on this computer yet is saved first. */
export async function showInFolder(key: string, save: () => Promise<void>): Promise<void> {
  // A second click while the file is on its way changes nothing.
  if (revealing.has(key)) return;
  const known = downloaded.get(key);
  if (known) {
    try {
      await revealDesktopFile(known.id);
      return;
    } catch {
      // Moved or deleted since: save it again.
      downloaded.delete(key);
    }
  }
  revealing.add(key);
  try {
    await save();
  } catch (error) {
    revealing.delete(key);
    throw error;
  }
}

export const downloadByKey = (key: string) => downloaded.get(key);
