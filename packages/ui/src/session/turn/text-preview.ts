import { getFileCategory } from '../../files/viewer/preview-policy';
import { attachmentMime } from '../../internal/lib/attachment-mime';

/** The files `AttachmentPreview` shows: text of any kind, and PDF. */
export function isTextPreview(name: string, mime?: string): boolean {
  const type = attachmentMime(mime === 'application/octet-stream' ? undefined : mime, name);
  return ['text', 'code', 'html', 'csv', 'pdf'].includes(getFileCategory(name, type));
}
