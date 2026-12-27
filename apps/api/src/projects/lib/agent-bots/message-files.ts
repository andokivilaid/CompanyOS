/**
 * The files a person sends in an agent chat, from their own Drive folder.
 *
 * An agent chat's session never mounts a person's folder: a box mounts once,
 * at boot, and the chat may later be shared (`isPersonalSession`,
 * drives/service.ts). A file posted as `/drives/me/<path>` is therefore read
 * here from the sender's own folder and handed to the thread's session as a
 * prompt attachment: that session gets those files and nothing else of the
 * folder. Any other path (`/drives/agent`, `/workspace`) is one the session
 * reads itself.
 *
 * Only a person posts to their chat (a session token is refused), so the paths
 * are ones the person chose.
 */
import { MAX_PROMPT_ATTACHMENTS_BYTES, MAX_PROMPT_ATTACHMENT_BYTES, MAX_PROMPT_ATTACHMENT_FILES } from '@kortix/shared';
import { HTTPException } from 'hono/http-exception';
import { posix } from 'node:path';
import { siteContentType } from '../../../apps/static-site';
import { findProjectDrive, listFolderGrants, memberPersonalFolder, readDriveVolume } from '../../../drives/service';
import { DriveStorageError, readVolumeFile, statVolumeFile } from '../../../drives/volumes';
import { storePromptAttachment } from '../../prompt-attachments';
import type { PromptPartWire } from '../../session-lifecycle/prompt-payload';
import type { ProjectRow } from '../serializers';

/** Where a client names the sender's own folder. */
const OWN_FOLDER_MOUNT = '/drives/me/';

/** Whether a posted path lies in the sender's own folder. Pure. */
export function isOwnFolderFile(path: string): boolean {
  return path.startsWith(OWN_FOLDER_MOUNT);
}

/** How a prompt names a posted file: a path the session reads, else the name of the attachment. Pure. */
export function promptFileName(path: string): string {
  return isOwnFolderFile(path) ? posix.basename(path) : path;
}

/** The own-folder files of `rows`, newest message first, each once. Pure. */
export function ownFolderFiles(rows: ReadonlyArray<{ files: unknown }>): string[] {
  const paths = rows.flatMap((row) => (Array.isArray(row.files) ? (row.files as Array<{ path?: unknown }>).map((file) => String(file.path ?? '')) : []));
  return [...new Set(paths.filter(isOwnFolderFile))];
}

/** Reads a file and stores it as an attachment of the person; injected by tests. */
export interface OwnFileDeps {
  /** The file's bytes; null when it is gone; `'too_large'` over `limit`. Throws when storage is down. */
  read(drivePath: string, limit: number): Promise<Uint8Array | null | 'too_large'>;
  store(file: { filename: string; mime: string; bytes: Uint8Array }): Promise<string>;
}

/** A failure a retry may clear: storage down, a limit of the moment, a lost connection. A refusal of the file itself is not. */
function retryable(error: unknown): boolean {
  if (error instanceof DriveStorageError || error instanceof HTTPException) return error.status >= 500 || error.status === 429 || error.status === 409;
  return true;
}

/**
 * The attachment parts for `paths`, and the files the session does not get,
 * with the reason. Throws on a failure worth a retry, so the message's job
 * runs again.
 */
export async function attachOwnFiles(
  folder: string | null,
  paths: readonly string[],
  deps: OwnFileDeps,
): Promise<{ parts: PromptPartWire[]; missing: string[] }> {
  const parts: PromptPartWire[] = [];
  const missing: string[] = [];
  let left = MAX_PROMPT_ATTACHMENTS_BYTES;
  // One at a time: a message may hold 100 MiB, and each file is in memory while it is stored.
  for (const path of paths) {
    const filename = posix.basename(path);
    if (parts.length >= MAX_PROMPT_ATTACHMENT_FILES) {
      missing.push(`${filename} (too many files)`);
      continue;
    }
    if (!folder) {
      missing.push(`${filename} (not found)`);
      continue;
    }
    // Normalized again: `..` never leaves the person's folder.
    const drivePath = posix.normalize(`${folder}/${path.slice(OWN_FOLDER_MOUNT.length)}`);
    if (!drivePath.startsWith(`${folder}/`)) {
      missing.push(`${filename} (not found)`);
      continue;
    }
    try {
      const bytes = await deps.read(drivePath, Math.min(MAX_PROMPT_ATTACHMENT_BYTES, left));
      if (bytes === null || bytes === 'too_large' || bytes.byteLength === 0) {
        missing.push(`${filename} (${bytes === null ? 'not found' : bytes === 'too_large' ? 'too large' : 'empty'})`);
        continue;
      }
      const mime = siteContentType(filename);
      parts.push({ type: 'file', attachment_id: await deps.store({ filename, mime, bytes }), filename, mime });
      left -= bytes.byteLength;
    } catch (error) {
      if (retryable(error)) throw error;
      missing.push(`${filename} (refused)`);
    }
  }
  return { parts, missing };
}

/** {@link attachOwnFiles} for the person of a chat, on the workspace's Drive. No read when `paths` is empty. */
export async function attachPersonFiles(project: ProjectRow, userId: string, paths: readonly string[]): Promise<{ parts: PromptPartWire[]; missing: string[] }> {
  if (paths.length === 0) return { parts: [], missing: [] };
  const drive = await findProjectDrive(project.projectId);
  const folder = drive ? await memberPersonalFolder(drive, await listFolderGrants(drive), userId) : null;
  return attachOwnFiles(folder, paths, {
    read: (drivePath, limit) =>
      readDriveVolume(
        drive!,
        async (volume) => {
          try {
            const stat = await statVolumeFile(volume, drivePath);
            if (stat.type !== 'file') return null;
            if (stat.size > limit) return 'too_large';
            return new Uint8Array(await (await readVolumeFile(volume, drivePath)).arrayBuffer());
          } catch (error) {
            if (error instanceof DriveStorageError && error.status === 404) return null;
            throw error;
          }
        },
        () => null,
      ),
    store: (file) => storePromptAttachment({ accountId: project.accountId, projectId: project.projectId, userId }, file),
  });
}

/** A prompt with its attachments: no parts when there are none, so a plain message stays one text. Pure. */
export function promptWithFiles(text: string, attached: { parts: PromptPartWire[]; missing: string[] }): { text: string; parts?: PromptPartWire[] } {
  const said = attached.missing.length > 0 ? `${text}\n\nThese attached files did not reach this session, so ask for them again if you need them: ${attached.missing.join(', ')}` : text;
  return attached.parts.length > 0 ? { text: said, parts: [{ type: 'text', text: said }, ...attached.parts] } : { text: said };
}
