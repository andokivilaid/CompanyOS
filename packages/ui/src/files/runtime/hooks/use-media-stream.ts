'use client';

import {
  ApiError,
  ensurePreviewSessionCookie,
  fileRawRevision,
  fileRawUrl,
  isRuntimeStartingError,
  isSessionAttachmentRef,
} from '@kortix/sdk';
import { parseSessionAttachmentRef } from '@kortix/shared';
import { binaryBlobKeys, useImpersonation, useRuntimeStore } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import {
  sandboxWakingRefetchInterval,
  UPLOADED_FILE_READ_MAX_RETRIES,
  UPLOADED_FILE_READ_RETRY_DELAY_MS,
} from '../../../internal/files/file-read-retry';
import { type SessionDriveFile, sessionDriveMountPath, useSessionDriveFile } from '../../../internal/files/session-drive-files';
import { useWorkspaceVolumeSource, workspaceVolumePath } from '../../../internal/files/session-workspace-volume';
import { useSessionIds } from '../../../providers/session-ids';
import { type FileOwner, sessionBlobKey } from '../../../internal/stores/file-preview-store';
import type { MediaStreamResult } from '../../viewer/file-source';
import { useFilesScope } from './use-files-scope';
import { useServerHealth } from './use-server-health';
import { driveFileHref } from '../../drives/drive-path-param';
import { useUiHostConfig } from '../../../providers/ui-provider';
import { useTranslations } from '../../../i18n';

/** The preview cookie holds the bearer for up to an hour; re-mint well inside it. */
const COOKIE_REFRESH_MS = 5 * 60_000;

/** Legacy sessions and paths outside /workspace still stream via the daemon. */
function useDaemonMediaStream(filePath: string | null): MediaStreamResult {
  const serverUrl = useRuntimeStore((s) => s.getActiveServerUrl());
  const scope = useFilesScope();
  const { parked } = useServerHealth();
  const [failed, setFailed] = useState<string | null>(null);
  const address = filePath && serverUrl ? fileRawUrl(filePath, serverUrl) : null;
  const wanted = !!address && address !== failed;
  const cookie = useQuery({
    queryKey: ['preview-session-cookie', serverUrl],
    // Never throws: a refused mint still plays the address, and its 401 is the
    // media error that falls back to the Blob read.
    queryFn: () => ensurePreviewSessionCookie(serverUrl),
    enabled: wanted,
    staleTime: COOKIE_REFRESH_MS,
    refetchInterval: COOKIE_REFRESH_MS,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const revision = useQuery({
    queryKey: [...binaryBlobKeys.file(scope, filePath ?? ''), 'stream-revision', serverUrl],
    queryFn: ({ signal }) => fileRawRevision(filePath ?? '', serverUrl, signal),
    enabled: wanted,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
    refetchInterval: (query) => sandboxWakingRefetchInterval(query.state.error, parked),
  });
  // A computer still starting keeps the preview pending. A refetch that fails
  // otherwise keeps the playing stream, except a 404: the file is gone, so the
  // Blob read shows that.
  const waking = revision.isError && isRuntimeStartingError(revision.error);
  const gone = revision.error instanceof ApiError && revision.error.status === 404;
  const active = wanted && !(revision.isError && !waking && (revision.data === undefined || gone));
  const onError = useCallback(() => setFailed(address), [address]);
  const url =
    active && cookie.isFetched && revision.data !== undefined
      ? `${address}&v=${encodeURIComponent(revision.data)}`
      : null;
  return { active, url, onError };
}

/** A one-byte range reads the current ETag without buffering an entire file. */
async function probeVolumeMedia(address: string, signal: AbortSignal) {
  const response = await fetch(address, { headers: { Range: 'bytes=0-0' }, signal });
  if (response.status === 404) {
    const body: { code?: string } | null = await response.json().catch(() => null);
    return { legacy: body?.code === 'no_workspace_volume', version: null };
  }
  await response.body?.cancel();
  return { legacy: false, version: response.status === 206 ? response.headers.get('etag') ?? '' : null };
}

/** How long Drive may take to answer one byte before the preview says that it does not. Storage that was idle took 24 s to answer its first read. */
export const DRIVE_PROBE_TIMEOUT_MS = 60_000;

/**
 * The version of a Drive file, from a one-byte range. Null: read the Blob instead, which owns a file that is
 * served whole (a config file), an empty one, a type the route does not play and a cookie to refresh.
 */
async function probeDriveMedia(address: string, signal: AbortSignal): Promise<string | null> {
  const deadline = new AbortController();
  const abort = () => deadline.abort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => deadline.abort(new Error('Drive did not answer.')), DRIVE_PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(address, { headers: { Range: 'bytes=0-0' }, signal: deadline.signal });
    if (response.ok || [401, 415, 416].includes(response.status)) {
      await response.body?.cancel();
      return response.status === 206 ? response.headers.get('etag') ?? '' : null;
    }
    const body: { message?: string; code?: string } | null = await response.json().catch(() => null);
    throw new ApiError(body?.message || 'Could not load file', {
      status: response.status,
      code: body?.code,
      details: body ?? undefined,
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

/** A Drive stream, with the refusal of its read (`driveListOnlyRefusal`). */
export interface DriveMediaStream extends MediaStreamResult {
  refusal: unknown;
}

/**
 * A video or audio file in Drive, played from byte ranges the drive API authorizes one by one. A stream that
 * fails is an error with Try again, never a whole-file read: that read is the wait this avoids. `key`: the
 * file's cache key, so its Refresh asks again. `awaitsFile`: a file missing now can be on its way (the session's
 * computer syncs a new one in seconds).
 */
export function useDriveMediaStream(file: SessionDriveFile | null, key: readonly unknown[], awaitsFile = false): DriveMediaStream {
  const { driveMediaPath } = useUiHostConfig();
  const impersonation = useImpersonation();
  const t = useTranslations('hardcodedUi');
  const address = file && driveMediaPath && !impersonation
    ? `${driveMediaPath}/${encodeURIComponent(file.driveId)}?${new URLSearchParams({ path: file.path })}`
    : null;
  const probe = useQuery({
    queryKey: [...key, 'drive-stream-revision', address],
    queryFn: ({ signal }) => probeDriveMedia(address ?? '', signal),
    enabled: address !== null,
    retry: (failures, error) =>
      awaitsFile && error instanceof ApiError && error.status === 404 && failures < UPLOADED_FILE_READ_MAX_RETRIES,
    retryDelay: UPLOADED_FILE_READ_RETRY_DELAY_MS,
    refetchOnWindowFocus: false,
    staleTime: 30_000,
  });
  // The answer the player failed on: a newer one (Try again, Refresh, a turn's end) plays again.
  const [failedAt, setFailedAt] = useState<number | null>(null);
  const { data: version, dataUpdatedAt, error, isFetching, refetch } = probe;
  const onError = useCallback(() => setFailedAt(dataUpdatedAt), [dataUpdatedAt]);
  const retry = useCallback(() => void refetch(), [refetch]);
  // A refresh that fails in transport keeps the playing stream; a refused or missing file ends it.
  const refusal = error && (version === undefined || (error instanceof ApiError && (error.status ?? 500) < 500)) ? error : null;
  const broken = refusal !== null || (version !== undefined && failedAt === dataUpdatedAt);
  const active = address !== null && version !== null;
  return {
    active,
    url: active && !broken && version !== undefined ? `${address}&v=${encodeURIComponent(version)}` : null,
    error: active && broken && !isFetching ? driveErrorText(refusal, t) : null,
    refusal,
    retry,
    onError,
  };
}

/** What the API said, else that the file did not load. */
function driveErrorText(error: unknown, t: ReturnType<typeof useTranslations<'hardcodedUi'>>): string {
  return error instanceof ApiError
    ? error.message
    : t.raw('featuresFilesComponentsFileContentRenderer.line692JsxTextFailedToLoadFile');
}

/** A path in one of the session's Drive mounts: the drive file it names, then its stream. */
function useMountedDriveStream(filePath: string | null, owner?: FileOwner): MediaStreamResult {
  const scope = useFilesScope();
  const t = useTranslations('hardcodedUi');
  const { driveMediaPath } = useUiHostConfig();
  const impersonation = useImpersonation();
  const { data: file, error, isFetching, refetch, projectId } = useSessionDriveFile(filePath, owner);
  const key = owner ? sessionBlobKey(owner, filePath) : binaryBlobKeys.file(scope, filePath ?? '');
  const stream = useDriveMediaStream(file ?? null, key, true);
  const retry = useCallback(() => void refetch(), [refetch]);
  if (file !== undefined || !(isFetching || error) || !driveMediaPath || impersonation) {
    return { ...stream, driveLink: file && projectId ? driveFileHref(projectId, file.path) : null };
  }
  return { active: true, url: null, error: isFetching ? null : driveErrorText(error, t), retry, onError: stream.onError };
}

/** A scoped /workspace file uses the volume in every box state. Only an explicit
 * no-volume response may send it to the daemon; errors go to the volume Blob read.
 * A Drive mount's file streams from Drive. */
export function useMediaStream(filePath: string | null, owner?: FileOwner): MediaStreamResult {
  const ids = useSessionIds();
  const { projectId, sessionId } = owner ?? ids;
  const scope = useFilesScope();
  const { sessionWorkspaceMediaPath } = useUiHostConfig();
  const impersonation = useImpersonation();
  const [failed, setFailed] = useState<string | null>(null);
  const file = filePath && !isSessionAttachmentRef(filePath) && !sessionDriveMountPath(filePath) ? filePath : null;
  const path = file && workspaceVolumePath(file);
  const address = projectId && sessionId && path && sessionWorkspaceMediaPath && !impersonation
    ? `${sessionWorkspaceMediaPath}/${encodeURIComponent(projectId)}/${encodeURIComponent(sessionId)}?${new URLSearchParams({ path })}`
    : null;
  const wanted = address !== null && address !== failed;
  const revision = useQuery({
    queryKey: [...binaryBlobKeys.file(scope, file ?? ''), 'volume-stream-revision', address],
    queryFn: ({ signal }) => probeVolumeMedia(address ?? '', signal),
    enabled: wanted,
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: 30_000,
  });
  const drivePath = sessionDriveMountPath(filePath) ? filePath : null;
  const drive = useMountedDriveStream(drivePath, owner);
  const legacySource = useWorkspaceVolumeSource(false, !owner && !address ? file : null);
  const legacy = !owner && (address ? revision.data?.legacy === true && !revision.isError : legacySource === 'other');
  const daemon = useDaemonMediaStream(legacy ? file : null);
  const onError = useCallback(() => setFailed(address), [address]);
  if (drivePath) return drive;
  if (legacy) return daemon;
  const version = revision.data?.version;
  const active = wanted && (revision.isPending || (revision.isSuccess && version != null));
  return { active, url: active && version != null ? `${address}&v=${encodeURIComponent(version)}` : null, onError };
}

/** The web host forwards its own session cookie to the API's normal read gate.
 * Other hosts and act-as sessions keep the bearer/Blob path. */
export function useStoredMediaStream(ref: string | null): MediaStreamResult {
  const { sessionAttachmentMediaPath } = useUiHostConfig();
  const impersonation = useImpersonation();
  const [failed, setFailed] = useState<string | null>(null);
  const scope = parseSessionAttachmentRef(ref);
  const url = scope && sessionAttachmentMediaPath && !impersonation
    ? `${sessionAttachmentMediaPath}/${scope.projectId}/${scope.sessionId}/${scope.attachmentId}`
    : null;
  const active = url !== null && url !== failed;
  const onError = useCallback(() => setFailed(url), [url]);
  return { active, url: active ? url : null, onError };
}
