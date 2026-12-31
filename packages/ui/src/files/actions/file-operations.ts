'use client';

import {
  copyDesktopFile,
  desktopHasFiles,
  dragDesktopFile,
  expectDesktopDownload,
  openDesktopFile,
  quickLookDesktopFile,
  setDesktopReading,
  shareDesktopFile,
  stageDesktopFile,
} from '../../internal/lib/desktop';
import { uniqueZipNames } from '../../internal/files/runtime-files';
import { downloadBlob } from '../../internal/lib/utils/download';
import { copyImageBytes } from '../../session/media/image-actions';
import type { FileSource } from '../viewer/file-source';
import { printKind } from './file-paths';
import { downloadByKey } from './kept-downloads';

export { downloadByKey, rememberDownload, showInFolder } from './kept-downloads';

/** One file, and where its bytes come from. */
export interface FileTarget {
  path: string;
  /** The real file name, with its extension. */
  name: string;
  source: Pick<FileSource, 'id' | 'download' | 'read'>;
  /** A link to the file, as an app path. Null: nothing to link. */
  link?: string | null;
  /** The file in the Drive page (`useDriveLink`). Null: it is not in Drive. */
  driveLink?: string | null;
}

export const fileKey = (target: Pick<FileTarget, 'path' | 'source'>) => `${target.source.id}\n${target.path}`;

export const downloadOf = (target: Pick<FileTarget, 'path' | 'source'>) => downloadByKey(fileKey(target));

/** While the bytes come from Kortix, the app icon shows it. */
async function reading<T>(work: () => Promise<T>): Promise<T> {
  if (!desktopHasFiles()) return work();
  void setDesktopReading(true);
  try {
    return await work();
  } finally {
    void setDesktopReading(false);
  }
}

/** Download to this computer. `saveAs`: the system asks where (desktop app). */
export async function downloadTarget(target: FileTarget, options: { saveAs?: boolean } = {}): Promise<void> {
  const { source, path, name } = target;
  if (!desktopHasFiles() || !source.read) {
    await reading(() => Promise.resolve(source.download(path, name)));
    return;
  }
  const blob = await reading(() => source.read!(path));
  // Right before the click, so the note is read by this download and no other.
  await expectDesktopDownload({ key: fileKey(target), saveAs: options.saveAs });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Several files as one zip, so the browser asks nothing and saves one file. */
export async function downloadTargetsAsZip(targets: readonly FileTarget[], name: string): Promise<void> {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const names = uniqueZipNames(targets.map((target) => target.name));
  await reading(() =>
    Promise.all(
      targets.map(async ({ source, path }, at) => {
        if (!source.read) throw new Error('This file cannot be read here.');
        zip.file(names[at]!, await source.read(path));
      }),
    ),
  );
  downloadBlob(await zip.generateAsync({ type: 'blob' }), `${name}.zip`);
}

/** The image types a browser can draw, by ending. A read may not say what it holds. */
const IMAGE_TYPE: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', svg: 'image/svg+xml' };

export const imageType = (name: string): string | undefined => IMAGE_TYPE[name.split('.').pop()!.toLowerCase()];

/** Puts the picture of an image file on the clipboard, as the menu of an image in a chat does. */
export function copyTargetImage(target: FileTarget): Promise<void> {
  const { source, path, name } = target;
  return copyImageBytes(reading(async () => new Blob([await source.read!(path)], { type: imageType(name) })));
}

/** A copy made for the system stays good this long, then the file is read again. */
const STAGED_FRESH_MS = 30_000;
const staged = new Map<string, { at: number; copy: Promise<{ id: string }> }>();

/** The file's private copy on this computer, for the system's own apps. */
function stage(target: FileTarget): Promise<{ id: string }> {
  const key = fileKey(target);
  const known = staged.get(key);
  if (known && Date.now() - known.at < STAGED_FRESH_MS) return known.copy;
  const copy = reading(async () => {
    if (!target.source.read) throw new Error('This file cannot be opened outside Kortix.');
    const blob = await target.source.read(target.path);
    const copied = await stageDesktopFile({ name: target.name, bytes: new Uint8Array(await blob.arrayBuffer()) });
    if (!copied) throw new Error('This file cannot be opened outside Kortix.');
    return copied;
  });
  staged.set(key, { at: Date.now(), copy });
  copy.catch(() => staged.delete(key));
  return copy;
}

export const openInDefaultApp = async (target: FileTarget) => openDesktopFile((await stage(target)).id);
export const copyFile = async (target: FileTarget) => copyDesktopFile((await stage(target)).id);
export const quickLook = async (target: FileTarget) => quickLookDesktopFile((await stage(target)).id);
export const shareFile = async (target: FileTarget) => shareDesktopFile((await stage(target)).id);

/** Hand a started drag to the system. Dropped before the copy was ready: nothing happens. */
export async function dragOut(target: FileTarget, released: () => boolean): Promise<void> {
  const { id } = await stage(target);
  if (!released()) await dragDesktopFile(id);
}

/**
 * Print a file. `'opened'`: an office file, opened in its own app to print
 * there. False: another print is open, or this kind does not print.
 */
export async function printFile(target: FileTarget): Promise<boolean | 'opened'> {
  const kind = printKind(target.name);
  if (!kind || !target.source.read) return false;
  if (kind === 'app') {
    await openInDefaultApp(target);
    return 'opened';
  }
  const blob = await reading(() => target.source.read!(target.path));
  const { printBlob } = await import('../viewer/print-file');
  return printBlob(kind, blob, target.name);
}
