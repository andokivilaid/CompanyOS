import { newPastedContentId } from '@kortix/shared';

import type { AttachedFile } from '../types';
import type { StoredPaste } from './composer-draft';
import type { FinishedDraftUpload } from './draft-uploads';

/** The paste each `.txt` File was made from. On the File, so it follows it through a stash, a retry and a prefill. */
// replica-local: one browser tab's memory, never shared.
const pasteIds = new WeakMap<File, string>();

/** The `.txt` File a paste too large to send inline goes out as. */
export function pastedFile(text: string, filename: string, id: string = newPastedContentId()): File {
  const file = new File([text], filename, { type: 'text/plain' });
  pasteIds.set(file, id);
  return file;
}

/** The id of the paste `attached` holds, or undefined for any other file. */
export function pastedFileId(attached: AttachedFile): string | undefined {
  return attached.kind === 'local' ? pasteIds.get(attached.file) : undefined;
}

/** What a draft keeps of the tray's pasted files, uploaded or not. */
export function storedPastedFiles(
  files: readonly AttachedFile[],
  finished: readonly FinishedDraftUpload[],
): StoredPaste[] {
  return files.flatMap((attached) => {
    const id = pastedFileId(attached);
    if (!id || attached.kind !== 'local') return [];
    const upload = finished.find(({ uploadId }) => uploadId === attached.uploadId)?.upload;
    return [{ id, filename: attached.file.name, size: attached.file.size, ...(upload ? { upload } : {}) }];
  });
}
