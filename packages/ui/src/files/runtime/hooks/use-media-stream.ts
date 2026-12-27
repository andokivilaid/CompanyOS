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
import { sandboxWakingRefetchInterval } from '../../../internal/files/file-read-retry';
import { sessionDriveMountPath } from '../../../internal/files/session-drive-files';
import { useWorkspaceVolumeSource, workspaceVolumePath } from '../../../internal/files/session-workspace-volume';
import { useSessionIds } from '../../../providers/session-ids';
import type { FileOwner } from '../../../internal/stores/file-preview-store';
import type { MediaStreamResult } from '../../viewer/file-source';
import { useFilesScope } from './use-files-scope';
import { useServerHealth } from './use-server-health';
import { useUiHostConfig } from '../../../providers/ui-provider';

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

/** A scoped /workspace file uses the volume in every box state. Only an explicit
 * no-volume response may send it to the daemon; errors go to the volume Blob read. */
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
  const legacySource = useWorkspaceVolumeSource(false, !owner && !address ? file : null);
  const legacy = !owner && (address ? revision.data?.legacy === true && !revision.isError : legacySource === 'other');
  const daemon = useDaemonMediaStream(legacy ? file : null);
  const onError = useCallback(() => setFailed(address), [address]);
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
