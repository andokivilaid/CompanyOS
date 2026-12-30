'use client';

import { fetchAttachmentPart, findFiles, getProjectSession, getSandboxUrlForExternalId, isSandboxNotReadyError, listFiles, readBlob, readFile, startWorkspaceSession } from '@kortix/sdk';
import { createWorkspaceSearchClient } from '@kortix/sdk/workspace-search';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';

import { blobToFileContent, readSessionDriveBlob, sessionDriveFileFor } from '../../internal/files/session-drive-files';
import { listVolumeFolder, ownerVolumeForRead, readVolumeBlob } from '../../internal/files/session-workspace-volume';
import { type FileOwner, fileOwnerScope } from '../../internal/stores/file-preview-store';
import type { FileSource } from '../viewer/file-source';
import { useMediaStream } from './hooks/use-media-stream';
import { keepBlobIfUnchanged } from './hooks/blob-identity';

/** The query key prefix of every read of `owner`'s files, text and bytes. */
export function sessionFilesKey({ projectId, sessionId }: FileOwner): readonly unknown[] {
  return ['session-file', projectId, sessionId];
}

/** The query key of `owner`'s bytes at `path`. */
export function sessionBlobKey(owner: FileOwner, path: string | null): readonly unknown[] {
  return [...sessionFilesKey(owner), 'blob', path];
}

/** No owner: `useSessionFileSource` still runs (hooks run every render) but a null path never reads. */
export const NO_OWNER: FileOwner = { projectId: '', sessionId: '' };

/** How long an opened file waits for its session's computer to wake. */
const WAKE_TIMEOUT_MS = 90_000;

async function ownerRuntimeUrl({ projectId, sessionId }: FileOwner): Promise<string> {
  const row = await getProjectSession(projectId, sessionId, { showErrors: false });
  const externalId = row.sandbox_url?.match(/\/p\/([^/]+)\//)?.[1];
  if (!externalId) throw new Error('This session has no available computer.');
  return getSandboxUrlForExternalId(externalId);
}

/** A transcript part is served by its owner's daemon, not by the workspace file API. */
export async function readOwnedAttachmentPart(owner: FileOwner, ref: string, signal?: AbortSignal): Promise<Blob> {
  return fetchAttachmentPart(ref, { baseUrl: await ownerRuntimeUrl(owner), signal });
}

/** One search client, and so one cached index, per owner and the place its files are read from. */
const ownedSearches = new Map<string, ReturnType<typeof createWorkspaceSearchClient>>();

/** Paths matching `query` in `owner`'s workspace: its Workspace Volume, else its own computer. Never the active runtime. */
export async function searchOwnedFiles(owner: FileOwner, query: string): Promise<string[]> {
  const volume = await ownerVolumeForRead(owner, '/workspace');
  const base = volume ? '' : await ownerRuntimeUrl(owner);
  const key = `${fileOwnerScope(owner)}:${base || 'volume'}`;
  const search = ownedSearches.get(key) ?? createWorkspaceSearchClient(
    volume
      // A Workspace Volume has no find: its search reads the volume's listings.
      ? { listFiles: (path) => listVolumeFolder(volume, path), findFiles: async () => [] }
      : { listFiles: (path) => listFiles(path, base), findFiles: (q, options) => findFiles(q, options, base) },
    () => key,
  );
  ownedSearches.set(key, search);
  return search.searchWorkspaceFilePaths(query, { limit: 50, apiLimit: 100 });
}

/** Wake the session's computer, as opening the session does, and resolve once it answers. */
async function wakeSession({ projectId, sessionId }: FileOwner): Promise<void> {
  const deadline = Date.now() + WAKE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const started = await startWorkspaceSession(projectId, sessionId, { waitMs: 20_000 });
    if (started?.stage === 'ready') return;
    if (started && !started.retriable) break;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error('This session has no available computer.');
}

/**
 * What a read does when the session's computer sleeps:
 *   report  report an unavailable file without waking the computer, including on download.
 *   skip    the card wakes nothing, but its explicit Download does.
 *   wake    wake the computer, then read: the person opened the file.
 */
export type AsleepPolicy = 'report' | 'skip' | 'wake';

/**
 * Read-only live bytes from an explicit session. Never adopts its runtime. The
 * bytes come from its Workspace Volume when it has one, whatever its computer
 * does, so that read never starts it; a session without one reads its
 * computer, which starts only as `asleep` says. A path in one of its drive
 * mounts (`/drives/agent/…`) reads that drive: neither of the two has it.
 */
export function useSessionFileSource(owner: FileOwner, asleep: AsleepPolicy = 'report'): FileSource {
  const { projectId, sessionId } = owner;
  const client = useQueryClient();
  return useMemo(() => {
    const filesKey = sessionFilesKey({ projectId, sessionId });
    // An opened file reads under its own key: joined to a card's read in flight, it would wake nothing.
    const policyKey = asleep === 'wake' ? ['wake'] : [];
    const owner = { projectId, sessionId };
    async function readFrom<T>(read: (url: string) => Promise<T>, policy: AsleepPolicy): Promise<T> {
      try {
        return await read(await ownerRuntimeUrl(owner));
      } catch (error) {
        if (!isSandboxNotReadyError(error)) throw error;
        // Unlike the active file client, these queries do not poll a sleeping computer.
        if (policy !== 'wake') throw new Error('This session has no available computer.', { cause: error });
        await wakeSession({ projectId, sessionId });
        // The cards draw now. A first read still in flight may yet answer "asleep", and an invalidation would join it: drop it.
        const cards = { queryKey: filesKey, predicate: ({ queryKey }: { queryKey: readonly unknown[] }) => queryKey.at(-1) !== 'wake' };
        void client.cancelQueries(cards).then(() => client.invalidateQueries(cards));
        return read(await ownerRuntimeUrl(owner));
      }
    }
    /** The bytes at `path` from the session's drive mount or its Workspace Volume; null: only its computer has them. */
    async function storedBytes(path: string): Promise<Blob | null> {
      const drive = await sessionDriveFileFor(path, { projectId, sessionId, queryClient: client });
      if (drive) return readSessionDriveBlob(drive);
      const volume = await ownerVolumeForRead(owner, path);
      return volume ? readVolumeBlob(volume, path) : null;
    }
    async function bytes(path: string, policy: AsleepPolicy): Promise<Blob> {
      return (await storedBytes(path)) ?? readFrom((url) => readBlob(path, url), policy);
    }
    const scope = fileOwnerScope({ projectId, sessionId });
    const source: FileSource = {
      id: scope,
      captionScope: scope,
      bytesOnly: true,
      volumeOwner: { projectId, sessionId },
      editablePreview: false,
      useMediaStream: (path) => useMediaStream(path, owner),
      useFileContent: (path) => useQuery({
        queryKey: [...filesKey, 'text', path, ...policyKey],
        queryFn: async () => {
          if (!path) throw new Error('No file selected.');
          const stored = await storedBytes(path);
          return stored ? blobToFileContent(stored) : readFrom((url) => readFile(path, url), asleep);
        },
        enabled: !!path,
        retry: false,
      }),
      useBinaryBlob: (path) => {
        const queryClient = useQueryClient();
        const queryKey = [...sessionBlobKey({ projectId, sessionId }, path), ...policyKey];
        const query = useQuery({
          queryKey,
          queryFn: async () => {
            if (!path) throw new Error('No file selected.');
            // Same bytes keep the same Blob, so a refetch redraws nothing and a
            // digest check of these bytes runs once.
            return keepBlobIfUnchanged(queryClient.getQueryData<Blob>(queryKey), await bytes(path, asleep));
          },
          enabled: !!path,
          retry: false,
        });
        const [blobUrl, setBlobUrl] = useState<string | null>(null);
        useEffect(() => {
          if (!query.data) { setBlobUrl(null); return; }
          const url = URL.createObjectURL(query.data);
          setBlobUrl(url);
          return () => URL.revokeObjectURL(url);
        }, [query.data]);
        return { blobUrl, blob: query.data ?? null, isLoading: query.isLoading, error: query.error?.message ?? null };
      },
      read: (path) => bytes(path, asleep === 'report' ? 'report' : 'wake'),
      download: async (path, name) => {
        const url = URL.createObjectURL(await bytes(path, asleep === 'report' ? 'report' : 'wake'));
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 0);
      },
      upload: async () => { throw new Error('Embedded session previews are read-only.'); },
    };
    return source;
  }, [projectId, sessionId, asleep, client]);
}
