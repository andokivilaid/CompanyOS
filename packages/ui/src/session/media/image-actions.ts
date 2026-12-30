import { isPreviewUrl } from '@kortix/sdk';

import { downloadBlob } from '../../internal/lib/utils/download';

const EXTENSION: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
};

/** Two spellings of one type keep the name the file came with. */
const SAME_TYPE: Record<string, string> = { jpeg: 'jpg', jfif: 'jpg' };

const NAMED_IMAGE = /\.(png|jpe?g|jfif|gif|webp|avif|bmp|svg|ico|hei[cf])$/i;

/**
 * True when the page may read the image's bytes: it holds them, or they come
 * from this app or a session's computer. Another site's image can be shown but
 * not read, so the browser's own menu must stay on it.
 */
export function canReadImage(src: string): boolean {
  if (/^(blob:|data:image\/)/i.test(src)) return true;
  try {
    return new URL(src, window.location.href).origin === window.location.origin || isPreviewUrl(src);
  } catch {
    return false;
  }
}

/** The file name a saved image gets: its own name when it has one, with the ending its bytes need. */
export function imageFileName(label: string, src: string, type: string): string {
  const name = namedImage(label, src);
  const extension = EXTENSION[type.split(';')[0]!.trim().toLowerCase()];
  if (!name) return `${withoutUnsafe(label) || 'image'}.${extension ?? 'png'}`;
  const dot = name.lastIndexOf('.');
  const own = name.slice(dot + 1).toLowerCase();
  // A photo shown as another type (HEIC as JPEG) is saved as what it is now.
  if (!extension || (SAME_TYPE[own] ?? own) === extension) return name;
  return `${name.slice(0, dot)}.${extension}`;
}

function pathName(src: string): string {
  if (/^(blob:|data:)/i.test(src)) return '';
  try {
    return decodeURIComponent(new URL(src, 'http://localhost').pathname);
  } catch {
    return '';
  }
}

const lastSegment = (path: string) => path.split(/[\\/]/).pop()!.trim();

/** A description as a file name: no characters a file system refuses, and short. */
const withoutUnsafe = (label: string) =>
  label
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+/, '')
    .slice(0, 60)
    .trim();

export async function readImage(src: string): Promise<Blob> {
  const response = await fetch(src, isPreviewUrl(src) ? { credentials: 'include' } : undefined);
  if (!response.ok) throw new Error(`Image read failed: ${response.status}`);
  return response.blob();
}

/** The clipboard takes PNG only, so any other type is drawn once and written as PNG. */
async function asPng(read: Promise<Blob>): Promise<Blob> {
  const blob = await read;
  if (blob.type === 'image/png') return blob;
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    // An SVG without a size of its own reports 0 in some browsers.
    canvas.width = image.naturalWidth || 1024;
    canvas.height = image.naturalHeight || 1024;
    canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((png) => (png ? resolve(png) : reject(new Error('Image has no PNG'))), 'image/png'),
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Puts the picture itself on the clipboard. The write starts inside the click, which Safari requires. */
export const copyImage = (src: string): Promise<void> => copyImageBytes(readImage(src));

/** The same for an image whose bytes are read another way. */
export async function copyImageBytes(read: Promise<Blob>): Promise<void> {
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': asPng(read) })]);
}

/** The image's file name, when its label or its address names one. */
export const namedImage = (label: string, src: string): string | null =>
  [label, pathName(src)].map(lastSegment).find((part) => NAMED_IMAGE.test(part)) ?? null;

/** Saves the image with its original bytes. `beforeSave` runs once they are here, right before the download starts. */
export async function saveImage(src: string, label: string, beforeSave?: () => Promise<unknown>): Promise<void> {
  const blob = await readImage(src);
  await beforeSave?.();
  downloadBlob(blob, imageFileName(label, src, blob.type));
}
