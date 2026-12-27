/**
 * A session's Workspace Volume: the Platinum volume every box of the session
 * mounts at /workspace (`/v1/projects/:projectId/sessions/:sessionId/workspace-volume`).
 * Its files are read without a box, so they list, preview and download while
 * the session's computer is stopped or never started. Writes go to the volume
 * only while no box runs (`WorkspaceVolume.writable`); the API refuses one
 * otherwise with 409 {@link WORKSPACE_VOLUME_MOUNTED_CODE}, and the caller
 * writes through the box. Paths are the box's: `/workspace/…`.
 */
import type { FindMatch } from '../../files/types';
import { ApiError } from '../../http/api-client';
import { authenticatedFetch } from '../../http/auth';
import { platformConfig } from '../../http/config';
import { stripTrailingSlashes } from '../../../platform/strings';

/** The session's Workspace Volume and whether a box mounts it now. */
export interface WorkspaceVolume {
  /** The Platinum volume, `kws-<session_id>`. */
  name: string;
  /** Its Platinum region; null is the home region. */
  region: string | null;
  /** Where every box of the session mounts it. */
  mount: '/workspace';
  /** `none`: no box mounts it. `stopped`: a stopped or failed box does. `running`: a box is starting or running and holds the live copy. */
  box: 'none' | 'stopped' | 'running';
  /** True when writes go to the volume now. */
  writable: boolean;
}

/** One entry of a Workspace Volume folder. */
export interface WorkspaceVolumeEntry {
  name: string;
  /** The box's path: `/workspace/…`. */
  path: string;
  type: 'file' | 'directory';
  size: number;
  /** Milliseconds since the epoch. */
  mtime: number;
}

/** The 409 code of a write while a box runs: write through the box instead. */
export const WORKSPACE_VOLUME_MOUNTED_CODE = 'workspace_volume_mounted';

/** The Workspace Volume routes of one session, on the backend. */
function volumeBase(projectId: string, sessionId: string): string {
  const base = stripTrailingSlashes(platformConfig().backendUrl);
  return `${base}/workspaces/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/workspace-volume`;
}

const q = (query: Record<string, string>) => new URLSearchParams(query);

/** The response, or an `ApiError` with the API's status, sentence and `code`. */
async function send(url: string, init: RequestInit = {}, acceptRangeRefusal = false): Promise<Response> {
  const response = await authenticatedFetch(url, init);
  if (response.ok || (acceptRangeRefusal && response.status === 416)) return response;
  const body = (await response.json().catch(() => null)) as { error?: unknown; message?: unknown; code?: unknown } | null;
  const message = [body?.error, body?.message].find((v): v is string => typeof v === 'string' && v !== '') ?? `Workspace volume request failed (${response.status})`;
  throw new ApiError(message, { status: response.status, response, ...(typeof body?.code === 'string' ? { code: body.code } : {}) });
}

const json = <T>(response: Response) => response.json() as Promise<T>;
const jsonInit = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** The session's Workspace Volume. 404 `no_workspace_volume`: the session keeps its files on its box. */
export async function getWorkspaceVolume(projectId: string, sessionId: string, signal?: AbortSignal): Promise<WorkspaceVolume> {
  return json(await send(volumeBase(projectId, sessionId), { signal }));
}

/** One folder level, folders first. Never starts a box. */
export async function listWorkspaceVolumeFiles(projectId: string, sessionId: string, path: string, signal?: AbortSignal): Promise<WorkspaceVolumeEntry[]> {
  return (await json<{ entries: WorkspaceVolumeEntry[] }>(await send(`${volumeBase(projectId, sessionId)}/files?${q({ path })}`, { signal }))).entries;
}

export function workspaceVolumeContentUrl(projectId: string, sessionId: string, path: string): string {
  return `${volumeBase(projectId, sessionId)}/files/content?${q({ path })}`;
}

export function workspaceVolumeRawResponse(projectId: string, sessionId: string, path: string, options?: { signal?: AbortSignal; range?: string; method?: 'GET' | 'HEAD' }): Promise<Response> {
  return send(workspaceVolumeContentUrl(projectId, sessionId, path), {
    signal: options?.signal,
    method: options?.method,
    headers: options?.range ? { Range: options.range } : undefined,
  }, Boolean(options?.range));
}

/** Ranked workspace-relative paths; directories in mixed results end in `/`. Never starts the computer. */
export async function findWorkspaceVolumeFiles(projectId: string, sessionId: string, query: string, options?: { type?: 'file' | 'directory'; limit?: number }): Promise<string[]> {
  const params = q({ query });
  if (options?.type) params.set('type', options.type);
  if (options?.limit !== undefined) params.set('limit', String(options.limit));
  return json(await send(`${volumeBase(projectId, sessionId)}/files/find?${params}`));
}

/** Regex matches from a bounded scan of the current workspace volume. */
export async function findWorkspaceVolumeText(projectId: string, sessionId: string, pattern: string): Promise<FindMatch[]> {
  return json(await send(`${volumeBase(projectId, sessionId)}/files/find?${q({ pattern })}`));
}

/** A file's bytes and the version they are (the ETag): the `ifMatch` of a later write. Never starts a box. */
export async function readWorkspaceVolumeFile(projectId: string, sessionId: string, path: string, signal?: AbortSignal): Promise<{ blob: Blob; version: string | null }> {
  const response = await workspaceVolumeRawResponse(projectId, sessionId, path, { signal });
  return { blob: await response.blob(), version: response.headers.get('etag') };
}

/**
 * Write a file (at most 64 MiB). `overwrite: false` refuses an existing path
 * with 409; `ifMatch` (a version a write answered) refuses a file changed
 * since with 409 `file_changed`.
 */
export async function writeWorkspaceVolumeFile(
  projectId: string,
  sessionId: string,
  path: string,
  body: Blob,
  options: { overwrite?: boolean; ifMatch?: string } = {},
): Promise<{ path: string; size: number; version?: string }> {
  const query: Record<string, string> = { path, overwrite: String(options.overwrite ?? true) };
  const headers: Record<string, string> = { 'Content-Type': body.type || 'application/octet-stream' };
  if (options.ifMatch) headers['If-Match'] = options.ifMatch;
  // Bytes, not the Blob: a compiled Bun binary segfaults after a fetch whose body is a file-backed Blob (drives.ts).
  return json(await send(`${volumeBase(projectId, sessionId)}/files/content?${q(query)}`, { method: 'PUT', headers, body: new Uint8Array(await body.arrayBuffer()) }));
}

/** A folder, with any missing parents; an existing one is fine. */
export async function makeWorkspaceVolumeFolder(projectId: string, sessionId: string, path: string): Promise<void> {
  await send(`${volumeBase(projectId, sessionId)}/files/mkdir`, jsonInit('POST', { path }));
}

/** Rename or move. An existing destination is refused (409). */
export async function moveWorkspaceVolumeFile(projectId: string, sessionId: string, from: string, to: string): Promise<void> {
  await send(`${volumeBase(projectId, sessionId)}/files/move`, jsonInit('POST', { from, to }));
}

/** Delete a file, or a folder with everything in it. */
export async function deleteWorkspaceVolumeFile(projectId: string, sessionId: string, path: string): Promise<void> {
  await send(`${volumeBase(projectId, sessionId)}/files?${q({ path, recursive: 'true' })}`, { method: 'DELETE' });
}
