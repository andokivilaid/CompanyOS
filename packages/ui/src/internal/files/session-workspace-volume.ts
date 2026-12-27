'use client';

/**
 * The open session's /workspace files through its Workspace Volume.
 *
 * Every box of a session mounts the session's Workspace Volume at /workspace
 * (`GET /projects/:p/sessions/:s/workspace-volume` names it). Through the box,
 * a read of a stopped computer answers 503 and a write wakes it. Through the
 * volume, neither needs the computer. So the workspace file client
 * (`runtime-files.ts`) reads here whatever the computer does (the API commits
 * a running box's writes before a read), and writes here while the computer
 * is stopped, failed or never started; while it runs, writes go through the
 * box, which holds the live copy.
 *
 * A write asks the volume's state fresh. A write the API refuses because the
 * computer started meanwhile (409 `workspace_volume_mounted`) goes through the
 * box, unless it is a save on a version read from the volume (409
 * `file_changed`: reload, then save).
 */

import {
  ApiError,
  deleteWorkspaceVolumeFile,
  type FileNode,
  getWorkspaceVolume,
  listWorkspaceVolumeFiles,
  makeWorkspaceVolumeFolder,
  moveWorkspaceVolumeFile,
  readWorkspaceVolumeFile,
  toSandboxAbsolutePath,
  WORKSPACE_VOLUME_MOUNTED_CODE,
  writeWorkspaceVolumeFile,
} from '@kortix/sdk';
import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useSessionIds } from '../../providers/session-ids';
import { blobToFileContent, type DriveFilesScope, sessionFilesScope, typedDriveBlob } from './session-drive-files';
import type { FileContent } from './types';

/** One session's volume, addressed. */
export interface SessionWorkspaceVolume {
  projectId: string;
  sessionId: string;
}

const MOUNT = '/workspace';

/**
 * `filePath` as a /workspace path, resolved as the box resolves it (`.` is
 * /workspace, `a/../b` is `b`), or null for a path outside it (`/tmp`,
 * `/drives`, `/workspace/..`). The API takes no `.` or `..` segment. A name
 * keeps its spaces: `report.txt ` and `report.txt` are two files.
 */
export function workspaceVolumePath(filePath: string): string | null {
  const abs = resolvedPath(toSandboxAbsolutePath(filePath));
  return abs === MOUNT || abs.startsWith(`${MOUNT}/`) ? abs : null;
}

/**
 * The path a delete, mkdir, move or image reference names, as the box daemon
 * resolves it: an absolute path as written, a relative one under /workspace.
 * The box refuses `/drives/x` (outside its roots), so the API gets it as
 * written and refuses it too (400), instead of acting on `/workspace/drives/x`.
 */
export function namedVolumePath(filePath: string): string {
  return filePath.startsWith('/') ? resolvedPath(filePath) : (workspaceVolumePath(filePath) ?? filePath);
}

/** `path` without `.`, `..` or empty segments. */
function resolvedPath(path: string): string {
  const segments: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '..') segments.pop();
    else if (segment !== '' && segment !== '.') segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

/** The volume holds the files and may accept writes only after the computer stops or disappears. */
const offline = (box: unknown) => box === 'none' || box === 'stopped';

/** Only this response confirms that a session keeps /workspace on its box. */
async function lookupVolume(projectId: string, sessionId: string) {
  try {
    const volume = await getWorkspaceVolume(projectId, sessionId);
    if (volume.mount !== MOUNT) throw new Error('Unexpected workspace volume mount.');
    return volume;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404 && error.code === 'no_workspace_volume') return null;
    throw error;
  }
}

/** Shared by the preview and file client. Unmounting a preview must not cancel an in-flight lookup for a read. */
function workspaceVolumeQuery(projectId: string, sessionId: string) {
  return {
    queryKey: ['workspace-volume', projectId, sessionId] as const,
    queryFn: () => lookupVolume(projectId, sessionId),
    staleTime: 5_000,
  };
}

/** `current`: the scope the file operation took at its start. */
async function openVolume(fresh: boolean, current: DriveFilesScope | null) {
  const scope = sessionFilesScope(current);
  if (!scope) return null;
  const { projectId, sessionId, queryClient } = scope;
  const query = workspaceVolumeQuery(projectId, sessionId);
  const failed = queryClient.getQueryState(query.queryKey)?.status === 'error';
  const volume = await queryClient.fetchQuery({ ...query, ...(fresh || failed ? { staleTime: 0 } : {}) });
  return volume ? { projectId, sessionId, box: volume.box, writable: volume.writable === true } : null;
}

/**
 * A preview can use the box only if it is out of volume scope or the API
 * explicitly says the session has no volume (`other`). Pending or failed
 * lookups stay on the file-client path, which surfaces the refusal; so does a
 * cached running box no lookup since mount has confirmed. The box
 * state of a confirmed volume still selects the write adapter. A null path
 * disables the lookup; an omitted path asks about the workspace as a whole.
 */
export function useWorkspaceVolumeSource(
  parked: boolean,
  filePath?: string | null,
  owner?: SessionWorkspaceVolume,
): 'volume' | 'running-volume' | 'pending' | 'unavailable' | 'other' {
  const active = useSessionIds();
  const { projectId, sessionId } = owner ?? active;
  const asks = !!projectId && !!sessionId && (filePath === undefined || (!!filePath && !!workspaceVolumePath(filePath)));
  const query = useQuery({
    ...workspaceVolumeQuery(projectId ?? '', sessionId ?? ''),
    enabled: asks,
    retry: false,
    refetchInterval: asks ? 15_000 : false,
  });
  const { refetch } = query;
  useEffect(() => {
    if (asks) void refetch();
  }, [asks, parked, refetch]);
  if (!asks || (!query.isError && query.data === null)) return 'other';
  if (query.data && offline(query.data.box)) return 'volume';
  if (query.isError) return 'unavailable';
  // A cached "running" can be old (the computer stopped since): it opens the computer's preview only once a
  // lookup since mount confirmed it, and never after the latest lookup failed.
  return query.data && query.isFetchedAfterMount ? 'running-volume' : 'pending';
}

/** `current`'s /workspace uses its volume even while the computer runs. A lookup failure is not a fallback. */
export async function volumeForRead(filePath: string, current: DriveFilesScope | null): Promise<SessionWorkspaceVolume | null> {
  if (!workspaceVolumePath(filePath)) return null;
  return openVolume(false, current);
}

/** The explicit (owner/child) session follows the same rule, independent of the active session. */
export async function ownerVolumeForRead(owner: SessionWorkspaceVolume, filePath: string): Promise<SessionWorkspaceVolume | null> {
  if (!workspaceVolumePath(filePath)) return null;
  return (await lookupVolume(owner.projectId, owner.sessionId)) ? owner : null;
}

/**
 * Where a write of `filePath` goes, asked fresh: `box` while the computer runs
 * (or for a path outside /workspace, a session without a volume),
 * the volume while it takes writes, and `busy` while the computer does not run
 * and the volume does not take writes yet (its last writes are not merged, or
 * a `git` volume that a stopped box mounts). A write through the box then would
 * wake the computer; the caller refuses it instead ({@link WorkspaceVolumeBusyError}).
 */
export async function volumeForWrite(filePath: string, current: DriveFilesScope | null): Promise<SessionWorkspaceVolume | 'box' | 'busy'> {
  if (!workspaceVolumePath(filePath)) return 'box';
  // A lookup that fails throws: it does not say the session has no volume, and a box write could wake it.
  const volume = await openVolume(true, current);
  if (!volume || volume.box === 'running') return 'box';
  return offline(volume.box) && volume.writable ? volume : 'busy';
}

/** A write the volume cannot carry in one request (over 64 MiB) while the computer does not run: refused, nothing woke. */
export class WorkspaceVolumeTooLargeError extends ApiError {
  constructor() {
    super('Files over 64 MB can’t be added while the computer is stopped. Restart the session to add this file.', {
      status: 413,
      code: 'workspace_volume_too_large',
    });
    this.name = 'WorkspaceVolumeTooLargeError';
  }
}

/** A write refused while the computer is stopped and its volume does not take writes yet: nothing changed and nothing woke. */
export class WorkspaceVolumeBusyError extends ApiError {
  constructor() {
    super('These files can’t be changed right now: the computer is stopped and its last changes are still being saved. Try again in a moment, or restart the session.', {
      status: 409,
      code: 'workspace_volume_busy',
    });
    this.name = 'WorkspaceVolumeBusyError';
  }
}

/** True for the API's refusal of a volume write because the computer runs now. */
export function computerStarted(error: unknown): boolean {
  return error instanceof ApiError && error.code === WORKSPACE_VOLUME_MOUNTED_CODE;
}

/** True for a write refused because something is at the path already. */
export function pathTaken(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 && !computerStarted(error);
}

export async function listVolumeFolder(v: SessionWorkspaceVolume, dirPath: string): Promise<FileNode[]> {
  const entries = await listWorkspaceVolumeFiles(v.projectId, v.sessionId, workspaceVolumePath(dirPath) ?? MOUNT);
  return entries.map((e) => ({ name: e.name, path: e.path, absolute: e.path, type: e.type, ignored: false }));
}

/**
 * The version the bytes of each Blob read from a volume are, bound to that
 * Blob: an editor's draft keeps the Blob it was made from, so its save names
 * that version even after a newer read replaced the preview.
 */
const blobVersions = new WeakMap<Blob, string>();

/** The version of a Blob this client read from a volume, or undefined. */
export function volumeBlobVersion(blob: Blob): string | undefined {
  return blobVersions.get(blob);
}

export async function readVolumeBlob(v: SessionWorkspaceVolume, filePath: string, signal?: AbortSignal): Promise<Blob> {
  const { blob, version } = await readWorkspaceVolumeFile(v.projectId, v.sessionId, workspaceVolumePath(filePath) ?? filePath, signal);
  const typed = typedDriveBlob(blob, filePath);
  if (version) blobVersions.set(typed, version);
  return typed;
}

/** A file's content as the viewer reads it, with the version it is: the `revision` a save names. */
export async function readVolumeContent(v: SessionWorkspaceVolume, filePath: string, signal?: AbortSignal): Promise<FileContent> {
  const { blob, version } = await readWorkspaceVolumeFile(v.projectId, v.sessionId, workspaceVolumePath(filePath) ?? filePath, signal);
  const content = await blobToFileContent(typedDriveBlob(blob, filePath));
  return version ? { ...content, revision: version } : content;
}

/**
 * Save over the exact path, only while the file is still at `revision`: a file
 * changed since answers 409 `file_changed`. Answers the version it wrote, in
 * the read's ETag form, for the next save of the same draft.
 */
export async function saveVolumeFile(v: SessionWorkspaceVolume, filePath: string, content: Blob, revision?: string): Promise<{ path: string; size: number; revision?: string }> {
  const written = await writeWorkspaceVolumeFile(v.projectId, v.sessionId, workspaceVolumePath(filePath) ?? filePath, content, {
    overwrite: true,
    ...(revision ? { ifMatch: revision } : {}),
  });
  return { path: written.path, size: written.size, ...(written.version ? { revision: `"${written.version.replace(/^"|"$/g, '')}"` } : {}) };
}

export async function writeVolumeFile(v: SessionWorkspaceVolume, filePath: string, content: Blob, overwrite: boolean): Promise<{ path: string; size: number }> {
  const written = await writeWorkspaceVolumeFile(v.projectId, v.sessionId, workspaceVolumePath(filePath) ?? filePath, content, { overwrite });
  return { path: written.path, size: written.size };
}

/**
 * Upload as the box's upload does: never over an existing file. A name that
 * is taken gets a suffix before its extension (`notes-3f9a1c04.md`), and the
 * path the bytes landed at is returned.
 */
export async function uploadVolumeFile(v: SessionWorkspaceVolume, dirPath: string, name: string, content: Blob): Promise<{ path: string; size: number }> {
  const dir = workspaceVolumePath(dirPath) ?? MOUNT;
  for (let attempt = 0; ; attempt++) {
    const dot = name.lastIndexOf('.');
    const suffix = attempt === 0 ? '' : `-${Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, '0')).join('')}`;
    const candidate = dot > 0 ? `${name.slice(0, dot)}${suffix}${name.slice(dot)}` : `${name}${suffix}`;
    try {
      return await writeVolumeFile(v, `${dir}/${candidate}`, content, false);
    } catch (error) {
      if (!pathTaken(error) || attempt >= 3) throw error;
    }
  }
}

export async function makeVolumeFolder(v: SessionWorkspaceVolume, dirPath: string): Promise<boolean> {
  await makeWorkspaceVolumeFolder(v.projectId, v.sessionId, namedVolumePath(dirPath));
  return true;
}

export async function moveVolumeFile(v: SessionWorkspaceVolume, from: string, to: string): Promise<boolean> {
  await moveWorkspaceVolumeFile(v.projectId, v.sessionId, namedVolumePath(from), namedVolumePath(to));
  return true;
}

export async function deleteVolumeFile(v: SessionWorkspaceVolume, filePath: string): Promise<boolean> {
  await deleteWorkspaceVolumeFile(v.projectId, v.sessionId, namedVolumePath(filePath));
  return true;
}
