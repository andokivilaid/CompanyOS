/**
 * Content shared into Kortix from another app (`expo-share-intent`): the text
 * and files it carries, as a composer draft for the project home.
 *
 * Pure: no React Native imports, so bun tests run it directly.
 */
import type { AttachedFile } from '@/lib/session/attachments';

/** The fields of an `expo-share-intent` `ShareIntent` this module reads. */
export interface ShareIntentLike {
  text?: string | null;
  webUrl?: string | null;
  files?: readonly ShareIntentFileLike[] | null;
}

export interface ShareIntentFileLike {
  path?: string | null;
  /** Android: the URI the sharing app granted access to. */
  contentUri?: string | null;
  fileName?: string | null;
  mimeType?: string | null;
  size?: number | null;
}

export interface SharedDraft {
  text: string;
  files: AttachedFile[];
}

/**
 * The URL the iOS share extension opens the app with
 * (`kortix://dataUrl=kortixShareKey#…`). It is not a route: the share hook
 * reads it, and the router stays where it is.
 */
export function isShareExtensionUrl(url: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\/dataUrl=/i.test(url.trim());
}

/** The draft a share hands to the composer, or null when it carries nothing. */
export function sharedDraftFromIntent(intent: ShareIntentLike | null | undefined): SharedDraft | null {
  if (!intent) return null;
  const text = intent.text?.trim() || intent.webUrl?.trim() || '';
  const files: AttachedFile[] = [];
  for (const file of intent.files ?? []) {
    // Android: read the granted content URI. The resolved file path may sit
    // in shared storage that scoped storage does not let Kortix read.
    const uri = file.contentUri || file.path;
    if (!uri) continue;
    const mimeType = file.mimeType || 'application/octet-stream';
    files.push({
      uri,
      name: file.fileName || decodeName(file.path || uri) || 'file',
      mimeType,
      size: file.size ?? undefined,
      isImage: mimeType.startsWith('image/'),
    });
  }
  if (!text && files.length === 0) return null;
  return { text, files };
}

/** The draft text with the shared text appended on its own line. */
export function appendSharedText(draft: string, shared: string): string {
  if (!shared) return draft;
  return draft.trim() ? `${draft.replace(/\s+$/, '')}\n${shared}` : shared;
}

function decodeName(path: string): string {
  const last = path.split(/[?#]/)[0].split('/').pop() ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}
