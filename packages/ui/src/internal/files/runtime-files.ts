/**
 * Runtime file API — re-export of the SDK's workspace file client.
 *
 * The daemon `/file` + `/find` data operations now live in `@kortix/sdk`
 * (one owner, shared by every host). This module only adds the browser-only
 * download helpers (DOM + JSZip), which consume the SDK's data ops.
 */
import {
  assertFilesScope,
  currentFilesScope,
  type DriveFilesScope,
  readSessionDriveBlob,
  readSessionDriveContent,
  sessionDriveFileFor,
} from './session-drive-files';
import {
  computerStarted,
  pathTaken,
  type SessionWorkspaceVolume,
  deleteVolumeFile,
  listVolumeFolder,
  makeVolumeFolder,
  moveVolumeFile,
  readVolumeBlob,
  readVolumeContent,
  saveVolumeFile,
  uploadVolumeFile,
  volumeForRead,
  volumeForWrite,
  WorkspaceVolumeBusyError,
  WorkspaceVolumeTooLargeError,
  writeVolumeFile,
} from './session-workspace-volume';
import {
  ApiError,
  authorizePreviewUrl,
  copyFile as copySandboxFile,
  createFile as createSandboxFile,
  deleteFile as deleteSandboxFile,
  FileExistsError,
  type FileNode,
  findFiles as findSandboxFiles,
  isInternalLocalhostUrl,
  listFiles as listSandboxFiles,
  mkdir as mkdirSandbox,
  readBlob as readSandboxBlob,
  readFile as readSandboxFile,
  renameFile as renameSandboxFile,
  toSandboxAbsolutePath,
  type UploadFileOptions,
  type UploadResult,
  uploadFile as uploadSandboxFile,
  type WriteFileResult,
  writeFile as writeSandboxFile,
} from '@kortix/sdk';
import { getActiveStaticFilePreviewUrl, useRuntimeStore } from '@kortix/sdk/react';
import { readRuntimeFileWithRetry } from './runtime-file-read';
import type { FileContent } from './types';

// Data operations — single source of truth in the SDK. Aliased to the names the
// file panel components already import.
export {
  findFiles,
  findText,
  getCurrentProject,
  getFileStatus,
  getServerHealth,
  isServerReachable,
  isUnderSandboxRoot,
  SANDBOX_FS_ROOTS,
  toDaemonPath,
  toSandboxAbsolutePath,
  toWorkspaceRelative,
} from '@kortix/sdk';
export type { UploadResult } from '@kortix/sdk';

// A file under one of the open session's drive mounts (`/drives/me/…`) is read
// through the drive API: the box daemon serves only the workspace. See
// `packages/ui/src/internal/files/session-drive-files`. An explicit `baseUrl` names one
// session's runtime, so it reads from that box as asked.
//
// A /workspace file of the open session goes through its Workspace Volume
// for all reads and for writes while its computer does not run. While it
// runs, writes go through the box (`session-workspace-volume`).
//
// Each operation takes the open session once, at its start (`owner`), and
// keeps it across its awaits: the page can switch to another session
// meanwhile. A caller that awaits before it calls a write (a mutation's
// lifecycle) passes the owner it took when the person acted. Its volume and
// drive steps stay on `owner`. A box step uses the active runtime, which
// follows the page, so it runs only while the page still shows `owner`
// (`FilesScopeChangedError` otherwise), and takes that runtime
// at the same moment: a box read can wait for a read slot before it would
// resolve one itself. The SDK's box writes resolve theirs as they start.

/** The largest file one volume write carries (the API's request cap); a larger one goes through the box. */
const VOLUME_WRITE_MAX_BYTES = 64 * 1024 * 1024;

/**
 * `write` through the volume while the computer does not run, `box` while it
 * runs. A stopped computer whose volume takes no writes yet refuses
 * ({@link WorkspaceVolumeBusyError}): a write through the box would wake it.
 * A volume write the API refuses because the computer started meanwhile goes
 * through the box; one it refuses for any other state refuses the same way.
 * `write` null: the volume cannot carry this write (over 64 MiB): the box
 * while it runs, else refused ({@link WorkspaceVolumeTooLargeError}).
 */
async function viaVolumeOrBox<T>(
  path: string,
  write: ((volume: SessionWorkspaceVolume) => Promise<T>) | null,
  box: (() => Promise<T>) | null,
  owner = currentFilesScope(),
): Promise<T> {
  const target = await volumeForWrite(path, owner);
  if (target === 'box') return boxOrReload(box, owner);
  if (target === 'busy') throw new WorkspaceVolumeBusyError();
  if (!write) throw new WorkspaceVolumeTooLargeError();
  try {
    return await write(target);
  } catch (error) {
    if (!computerStarted(error)) throw error;
    if ((await volumeForWrite(path, owner)) === 'box') return boxOrReload(box, owner);
    throw new WorkspaceVolumeBusyError();
  }
}

/** The box write, or, for a write the box cannot carry (`null`: a conditional save on a version read from the volume), a refusal to reload. */
function boxOrReload<T>(box: (() => Promise<T>) | null, owner: DriveFilesScope | null): Promise<T> {
  if (box) {
    assertFilesScope(owner);
    return box();
  }
  throw new ApiError('The computer started since you opened this file, and it may have changed. Reload the file, then save again.', {
    status: 409,
    code: 'file_changed',
  });
}

/**
 * Read through the session's Workspace Volume, whatever its computer does: the
 * API commits a running computer's writes before the read. Through the box only
 * for a path outside /workspace or a session confirmed to have no volume.
 * An explicit `baseUrl` reads that box.
 */
async function readVia<T>(path: string, baseUrl: string | undefined, owner: DriveFilesScope | null, fromVolume: (volume: SessionWorkspaceVolume) => Promise<T>, fromBox: (base: string) => Promise<T>): Promise<T> {
  if (baseUrl) return fromBox(baseUrl);
  const volume = await volumeForRead(path, owner);
  if (volume) return fromVolume(volume);
  assertFilesScope(owner);
  return fromBox(useRuntimeStore.getState().getActiveServerUrl());
}

/** One folder level. */
export function listFiles(dirPath: string, baseUrl?: string): Promise<FileNode[]> {
  return listFilesOf(currentFilesScope(), dirPath, baseUrl);
}

/** One folder level of `owner`'s workspace (the scope an operation took at its start). */
export function listFilesOf(owner: DriveFilesScope | null, dirPath: string, baseUrl?: string): Promise<FileNode[]> {
  return readVia(dirPath, baseUrl, owner, (v) => listVolumeFolder(v, dirPath), (base) => listSandboxFiles(dirPath, base));
}

/**
 * Paths whose names match `query` in `owner`'s workspace, from its computer's
 * find. A Workspace Volume has no find: its search reads the volume's
 * listings, and the runtime can be another session's computer.
 */
export function findFilesOf(owner: DriveFilesScope | null, query: string, options?: { type?: 'file' | 'directory'; limit?: number }): Promise<string[]> {
  return readVia('/workspace', undefined, owner, async () => [], (base) => findSandboxFiles(query, options, base));
}

/** Read a file's content (text, or base64 for binaries). */
export async function readFile(filePath: string, baseUrl?: string): Promise<FileContent> {
  const owner = currentFilesScope();
  const drive = baseUrl ? null : await sessionDriveFileFor(filePath, owner);
  if (drive) return readSessionDriveContent(drive);
  return readVia(filePath, baseUrl, owner, (v) => readVolumeContent(v, filePath), (base) => readSandboxFile(filePath, base));
}

/** Read a file as a Blob. `signal` aborts the download. */
export function readFileAsBlob(filePath: string, baseUrl?: string, signal?: AbortSignal): Promise<Blob> {
  return readBlobOf(currentFilesScope(), filePath, baseUrl, signal);
}

async function readBlobOf(owner: DriveFilesScope | null, filePath: string, baseUrl?: string, signal?: AbortSignal): Promise<Blob> {
  const drive = baseUrl ? null : await sessionDriveFileFor(filePath, owner);
  if (drive) return readSessionDriveBlob(drive, signal);
  return readVia(filePath, baseUrl, owner, (v) => readVolumeBlob(v, filePath, signal), (base) => readSandboxBlob(filePath, base, signal));
}

/** Upload into `targetPath` (/workspace by default), never over an existing file. */
export async function uploadFile(file: File | Blob, targetPath?: string, filename?: string, options?: UploadFileOptions, owner = currentFilesScope()): Promise<UploadResult[]> {
  const dir = targetPath || '/workspace';
  const name = filename || (file instanceof File ? file.name : '');
  const viaVolume = name && file.size <= VOLUME_WRITE_MAX_BYTES ? async (v: SessionWorkspaceVolume) => {
    const landed = await uploadVolumeFile(v, dir, name, file);
    try {
      options?.onProgress?.({ loadedBytes: file.size, totalBytes: file.size });
    } catch {
      // A host's progress callback never turns a landed upload into a failure (the SDK's rule).
    }
    return [landed];
  } : null;
  return viaVolumeOrBox(dir, viaVolume, () => uploadSandboxFile(file, targetPath, filename, options), owner);
}

/** Write `content` to the exact `filePath`, replacing a file there. */
export async function writeFile(filePath: string, content: Blob | File): Promise<WriteFileResult> {
  const viaVolume = content.size <= VOLUME_WRITE_MAX_BYTES ? async (v: SessionWorkspaceVolume) => {
    const written = await writeVolumeFile(v, filePath, content, true);
    return { path: written.path, bytes: written.size };
  } : null;
  return viaVolumeOrBox(filePath, viaVolume, () => writeSandboxFile(filePath, content));
}

/**
 * Save an edit over the exact `filePath`. Through the volume, only while the
 * file is still at `revision` (the version the text was read at, or the one of
 * the Blob a binary editor's draft was made from, `volumeBlobVersion`): a file
 * changed since answers 409 `file_changed` and nothing is overwritten. A save
 * with a `revision` never falls back to the box, whose write cannot carry the
 * condition: a computer that started since the read answers 409 `file_changed`
 * (reload, then save). Without one, through the box while it runs, as
 * `writeFile` does. `overwriteOnBox`: a draft opened while the computer ran
 * (a workbook or a database) still overwrites the box's file through the box
 * while it runs; through the volume it keeps its condition. A volume save
 * answers the version it wrote (`revision`).
 */
export async function saveFile(filePath: string, content: Blob | File, revision?: string, { overwriteOnBox = false, owner = currentFilesScope() }: { overwriteOnBox?: boolean; owner?: DriveFilesScope | null } = {}): Promise<WriteFileResult & { revision?: string }> {
  const viaVolume = content.size <= VOLUME_WRITE_MAX_BYTES ? async (v: SessionWorkspaceVolume) => {
    const saved = await saveVolumeFile(v, filePath, content, revision);
    return { path: saved.path, bytes: saved.size, ...(saved.revision ? { revision: saved.revision } : {}) };
  } : null;
  return viaVolumeOrBox(filePath, viaVolume, revision && !overwriteOnBox ? null : () => writeSandboxFile(filePath, content), owner);
}

/** Create an empty file; throws `FileExistsError` when anything is at the path. */
export async function createFile(filePath: string, owner = currentFilesScope()): Promise<UploadResult[]> {
  return viaVolumeOrBox(filePath, async (v) => {
    try {
      return [await writeVolumeFile(v, filePath, new Blob([]), false)];
    } catch (error) {
      if (pathTaken(error)) throw new FileExistsError(toSandboxAbsolutePath(filePath));
      throw error;
    }
  }, () => createSandboxFile(filePath), owner);
}

/** Copy a file beside `destPath`, never over an existing file. Source and destination are the same session's, the one open when the copy started. */
export async function copyFile(sourcePath: string, destPath: string, owner = currentFilesScope()): Promise<UploadResult[]> {
  // A bare name (Paste at the Files root) is a /workspace file: split it only once it is absolute.
  const dest = toSandboxAbsolutePath(destPath);
  const slash = dest.lastIndexOf('/');
  return viaVolumeOrBox(destPath, async (v) => [await uploadVolumeFile(v, dest.slice(0, slash) || '/workspace', dest.slice(slash + 1), await readBlobOf(owner, sourcePath))],
    () => copySandboxFile(sourcePath, destPath), owner);
}

/** Delete a file, or a folder with everything in it. */
export async function deleteFile(filePath: string, owner = currentFilesScope()): Promise<boolean> {
  return viaVolumeOrBox(filePath, (v) => deleteVolumeFile(v, filePath), () => deleteSandboxFile(filePath), owner);
}

/** Create a folder, with any missing parents. */
export async function mkdirFile(dirPath: string, owner = currentFilesScope()): Promise<boolean> {
  return viaVolumeOrBox(dirPath, (v) => makeVolumeFolder(v, dirPath), () => mkdirSandbox(dirPath), owner);
}

/** Rename or move. Through the volume an existing destination is refused (409); through the box it is replaced. */
export async function renameFile(from: string, to: string, owner = currentFilesScope()): Promise<boolean> {
  return viaVolumeOrBox(from, (v) => moveVolumeFile(v, from, to), () => renameSandboxFile(from, to), owner);
}

// ── browser-only helpers (DOM/JSZip) — not data-layer, stay in the host UI ──

// JSZip (~100 KB) loads only when a zip download starts. A static import put it
// in every route: session-browser-store → kortix-computer-store → this file.
async function createZip() {
  const { default: JSZip } = await import('jszip');
  return new JSZip();
}

/** Formats that are inert as a top-level document, so opening one can never run
 * author script. HTML and SVG stay excluded even though a browser tab renders
 * them natively and `openFileInNewTab` no longer uses a same-origin blob URL:
 * both can carry `<script>`, and a top-level tab — unlike the preview iframe —
 * carries no `sandbox` attribute to inert it. Widening this set is a security
 * decision about the API origin, not a side effect of fixing the URL, so it is
 * deliberately left alone here. In-app preview already renders HTML inertly, so
 * nothing is lost; everything else gets Download only, since an omitted control
 * beats a disabled one with no explanation (W4). */
const BROWSER_VIEWABLE_EXT = new Set([
  'pdf',
  'txt',
  'md',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'bmp',
]);

export function isBrowserViewable(fileName: string): boolean {
  const dot = fileName.lastIndexOf('.');
  const ext = dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : '';
  return BROWSER_VIEWABLE_EXT.has(ext);
}

/** Thrown when the tab can't be opened because the session's runtime has no
 * sandbox bound yet. Callers surface this rather than opening a URL that would
 * resolve against the *viewer's* own machine. */
export class RuntimeNotBoundError extends Error {
  constructor() {
    super("This session's workspace isn't running, so the file has no address yet.");
    this.name = 'RuntimeNotBoundError';
  }
}

/**
 * Open a workspace file in a real browser tab, at a real address.
 *
 * This used to hand the tab a `blob:` object URL built from bytes already in
 * memory. That is not an address: it dies on reload, can't be bookmarked, can't
 * be sent to anyone, and self-revoked after 60s. It also silently constrained
 * `isBrowserViewable` above — a blob URL is *same-origin*, so HTML/SVG had to be
 * excluded to avoid running author script on this app's origin.
 *
 * Instead we address the sandbox's static file server through the preview proxy
 * (`/v1/p/{sandbox}/3211/open?path=…`), which lives on the API origin, not this
 * app's. Auth is the `__preview_session` cookie, so mint it first: nothing has
 * necessarily rendered a preview for this sandbox yet, and without the cookie
 * the proxy answers 401.
 *
 * The localhost guard is load-bearing. When a session's runtime has not bound,
 * `buildStaticFilePreviewUrl` falls back to a bare `http://localhost:3211/…`
 * (see `hasPreviewTarget` in the SDK) — opening that would load a port on the
 * *viewer's* machine. That is the same class of bug as the `/v1/p//PORT/`
 * preview links fixed in cd5f4513ff, so it fails loudly here instead.
 */
export async function openFileInNewTab(filePath: string): Promise<void> {
  const url = getActiveStaticFilePreviewUrl(filePath);
  if (!url || isInternalLocalhostUrl(url)) throw new RuntimeNotBoundError();

  // Not `ensurePreviewSessionCookie`: that mints a cookie for the API host,
  // which a preview ORIGIN never receives — the tab would open unauthenticated
  // and land on the sign-in gate. `authorizePreviewUrl` gives whichever form
  // this deployment serves the credential it actually accepts.
  const authorized = await authorizePreviewUrl(url);
  window.open(authorized, '_blank', 'noopener,noreferrer');
}

/** Download a single file to the user's machine. */
export async function downloadFile(filePath: string, fileName?: string): Promise<void> {
  const owner = currentFilesScope();
  const blob = await readRuntimeFileWithRetry(filePath, () => readBlobOf(owner, filePath));
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName || filePath.split('/').pop() || 'download';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Recursively collect absolute file paths under a directory. */
async function listAllFilesRecursive(owner: DriveFilesScope | null, dirPath: string): Promise<string[]> {
  const entries = await listFilesOf(owner, dirPath);
  const results = await Promise.all(
    entries.map(async (entry) => {
      if (entry.type === 'file') return [entry.path];
      if (entry.type === 'directory') return listAllFilesRecursive(owner, entry.path);
      return [];
    }),
  );
  return results.flat();
}

/** Characters Windows Explorer's extractor (and NTFS itself) refuses in a
 * filename — most notably `:`, which turns "Pitch: intro.pptx" into a
 * silently-truncated or failed extraction on Windows even though macOS/Linux
 * accept it fine. Replaced with '-' before dedup so the zip is extractable
 * cross-platform, not just on the OS the agent happened to build it on. */
const UNSAFE_ZIP_NAME_CHARS = /[:\\/<>|?*"]/g;

/** Zip entry names must be unique; outputs often share basenames across dirs
 * (`report.md` from two different tool calls). Collisions get a `-2`, `-3`, …
 * suffix inserted before the extension, so the file stays recognizable. */
export function uniqueZipNames(names: string[]): string[] {
  const used = new Map<string, number>();
  return names.map((rawName) => {
    const name = rawName.replace(UNSAFE_ZIP_NAME_CHARS, '-');
    const count = (used.get(name) ?? 0) + 1;
    used.set(name, count);
    if (count === 1) return name;
    const dot = name.lastIndexOf('.');
    return dot > 0 ? `${name.slice(0, dot)}-${count}${name.slice(dot)}` : `${name}-${count}`;
  });
}

/** Download a specific set of files as one zip (W15) — outputs are scattered
 * paths across the sandbox, not one directory, so `downloadDirectory` doesn't
 * fit: there is no common root to walk. */
export async function downloadFilesAsZip(
  files: Array<{ path: string; name: string }>,
  zipName: string,
): Promise<void> {
  const owner = currentFilesScope();
  const zip = await createZip();
  const names = uniqueZipNames(files.map((f) => f.name));
  await Promise.all(
    files.map(async (f, i) =>
      zip.file(names[i], await readRuntimeFileWithRetry(f.path, () => readBlobOf(owner, f.path))),
    ),
  );
  const blob = await zip.generateAsync({ type: 'blob' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${zipName || 'outputs'}.zip`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Download a directory as a zip (recursively bundled). */
export async function downloadDirectory(
  dirPath: string,
  dirName?: string,
  onProgress?: (progress: number) => void,
): Promise<void> {
  const owner = currentFilesScope();
  const zip = await createZip();
  const name = dirName || dirPath.split('/').filter(Boolean).pop() || 'directory';
  const allFiles = await listAllFilesRecursive(owner, dirPath);

  if (allFiles.length === 0) {
    zip.file('.gitkeep', '');
  } else {
    let done = 0;
    await Promise.all(
      allFiles.map(async (filePath) => {
        const relativePath = filePath.startsWith(dirPath + '/')
          ? filePath.slice(dirPath.length + 1)
          : filePath.split('/').pop() || filePath;
        zip.file(relativePath, await readRuntimeFileWithRetry(filePath, () => readBlobOf(owner, filePath)));
        done++;
        onProgress?.(done / allFiles.length);
      }),
    );
  }

  const zipBlob = await zip.generateAsync({ type: 'blob' });
  const url = URL.createObjectURL(zipBlob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${name}.zip`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
