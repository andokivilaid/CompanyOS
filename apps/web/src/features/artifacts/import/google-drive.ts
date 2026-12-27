/**
 * A private Google file read through the project's Google Drive connection
 * (`google_drive.download_file`): the API exports it as .docx, .xlsx or .pptx with the
 * person's own Google account. Null when the project has no Drive connection, the account
 * cannot open the file, or the call needs an approval first.
 */
import { callConnector } from '@kortix/sdk';

import type { GoogleConnectorRead } from './import-artifact';

interface DriveFile {
  name?: string;
  content_base64?: string;
}

export function googleDriveReader(projectId: string): GoogleConnectorRead {
  return async (link, format) => {
    const result = await callConnector<{ file?: DriveFile }>(
      projectId,
      'google_drive.download_file',
      { fileId: link.id, ...(format ? { mime_type: format } : {}) },
      { timeoutMs: 120_000 },
    );
    if (!result.ok) return null;
    const out = (result.output ?? result.data) as { file?: DriveFile } | undefined;
    const file = out?.file;
    if (!file?.content_base64) return null;
    return { bytes: fromBase64(file.content_base64), name: file.name ?? null };
  };
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
