'use client';

/**
 * The project's Files in the shared Drive-style explorer (`<DriveExplorer>`):
 * the same browser, preview, upload, rename and delete as the Repo view, over
 * the project drive instead of a git ref. Every hook reads the drive id from
 * `<DriveFilesProvider>`, so the hook functions stay module constants.
 *
 * Paths: the explorer works in drive paths without a leading slash
 * (`Users/ana/notes.md`); the API takes them with one.
 */

import type { FileNode } from '@kortix/ui/internal/files/types';
import { FILE_SAVE_SUGGESTED, getFileCategory, type FileContentResult, type FileSource, type ListedRefusal } from '@kortix/ui/file-viewer';
import type { ExplorerQueryResult, FileExplorerSource, ListedAccessRequest } from '@kortix/ui/files';
import { saveDriveFile, useDriveLimitMessage, useDriveMediaStream, useFolderAccess } from '@kortix/ui/files';
import { useHeldWriteToast } from '@kortix/ui/internal/lib/held-write-toast';
import { blobToFileContent, typedDriveBlob } from '@kortix/ui/internal/files/session-drive-files';
import {
  type ConfigChangeHeld,
  type DriveEntry,
  deleteDriveFile,
  driveListOnlyRefusal,
  driveWriteHeld,
  downloadDriveFile,
  listDriveFolder,
  makeDriveFolder,
  moveDriveFile,
  readDriveFile,
  requestAccessOf,
  uploadDriveFile,
} from '@kortix/sdk';
import { changeRequestsKey, driveFolderQueryOptions, qk, useFeatureFlag, useWorkspaceSearch } from '@kortix/sdk/react';
import { useTranslations } from '@/i18n/use-translations';
import { isMemoryShortcut, isMemoryTextPage, useFilesMemory } from './drive-memory';
import { CONFIG_TREE_ROOT, isConfigTreePath, listedDecidingPath } from './folder-audience';
import { useFilesStore } from '@kortix/ui/internal/stores/files-store';
import { ScopedCache } from '@kortix/ui/internal/lib/storage/managed-storage';
import { type QueryClient, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

const DriveFilesContext = createContext<{
  driveId: string;
  projectId?: string;
  userId?: string;
  personalFolder: string | null;
  /** Files shows the workspace config (see {@link useConfigTreeInFiles}). */
  configTree: boolean;
} | null>(null);

/**
 * Files shows the workspace config in one folder, `/Config`: `path_access`
 * is on and the config volume serves the workspace (AD81). Both flags are
 * read off the project row the page already loads; a missing row reads as
 * off.
 */
export function useConfigTreeInFiles(projectId: string | null | undefined): boolean {
  const pathAccess = useFeatureFlag(projectId, 'path_access').enabled;
  const configVolume = useFeatureFlag(projectId, 'config_volume').enabled;
  return pathAccess && configVolume;
}

/** `userId` turns on the saved listings below; they are kept per person. */
export function DriveFilesProvider({
  driveId,
  projectId,
  userId,
  personalFolder,
  children,
}: {
  driveId: string;
  projectId?: string;
  userId?: string;
  /** The caller's own folder, listed with "(You)". */
  personalFolder?: string | null;
  children: ReactNode;
}) {
  const configTree = useConfigTreeInFiles(projectId);
  const value = useMemo(
    () => ({ driveId, projectId, userId, personalFolder: personalFolder ?? null, configTree }),
    [driveId, projectId, userId, personalFolder, configTree],
  );
  return <DriveFilesContext.Provider value={value}>{children}</DriveFilesContext.Provider>;
}

function useDriveFilesContext() {
  const ctx = useContext(DriveFilesContext);
  if (!ctx) throw new Error('DriveFilesProvider is missing');
  return ctx;
}

function useDriveId(): string {
  return useDriveFilesContext().driveId;
}

type FolderListing = Awaited<ReturnType<typeof listDriveFolder>>;

/**
 * The last listing of each folder a person opened, kept across reloads so
 * Drive and every folder's item count paint at once; the request still runs
 * and replaces it. Scoped `user:drive:path`, so one person never sees
 * another's. ScopedCache keeps the 300 most recent and gives way under quota.
 */
const folderCache = new ScopedCache<FolderListing>('kortix_drive_folder', 300);
/** ponytail: a huge folder is not saved; page it in if those need to paint instantly too. */
const MAX_CACHED_ENTRIES = 1_000;

/** `Users/ana` or `/Users/ana/` -> `/Users/ana`; the root is `/`. */
export function toDrivePath(p: string | null | undefined): string {
  // A loop, not `/^\/+|\/+$/`: that regex backtracks quadratically on a long run of `/`.
  const raw = p ?? '';
  let start = 0;
  let end = raw.length;
  while (start < end && raw[start] === '/') start += 1;
  while (end > start && raw[end - 1] === '/') end -= 1;
  const trimmed = raw.slice(start, end);
  return trimmed ? `/${trimmed}` : '/';
}

const fromDrivePath = (p: string) => p.replace(/^\/+/, '');

/**
 * Top-level folders that only hold drives: a person's (`/Users/<name>`), an
 * agent's (`/Agents/<agent>`), a space's, a bot's, a private channel's. Users
 * stays as a folder; the other holders give way to the drives they hold
 * (`useHeldDrives`). The config tree's `/Config` is no holder (AD81).
 */
const HOLDERS: readonly string[] = ['/Users', '/Agents', '/Spaces', '/Bots', '/Channels'];

const isHolder = (e: DriveEntry) => e.type === 'dir' && e.path !== '/Users' && HOLDERS.includes(e.path);

/** `/Users/ana` for any path inside a held drive (`/Users/ana/notes`), else null. */
export function heldDriveOf(path: string): string | null {
  const parts = toDrivePath(path).split('/').filter(Boolean);
  return parts.length >= 2 && HOLDERS.includes(`/${parts[0]}`) ? `/${parts[0]}/${parts[1]}` : null;
}

/**
 * A folder that is a drive of its own: every top-level folder but the
 * holders (Company and each shared Drive), and each drive a holder holds.
 * Each mounts in a session on its own, under /drives. Everything inside one
 * is a folder. A shared Drive deeper in the tree is known only from the
 * caller's `Drive.sharedWithMe` (see `driveFolderTest`).
 */
function isDriveAt(path: string, configTree = false): boolean {
  const p = toDrivePath(path);
  // The config tree's root (`/Config`, AD81) is a plain folder, never a drive.
  if (configTree && p === CONFIG_TREE_ROOT) return false;
  if (p.split('/').filter(Boolean).length === 1) return !HOLDERS.includes(p);
  return heldDriveOf(p) === p;
}

/**
 * The top of Drive lists folders and named drives. Non-Users holders in the
 * listing of `/` give way to the drives they hold.
 * `entries` is undefined until `top` and every holder have listed.
 */
export function useHeldDrives(
  driveId: string,
  top: readonly DriveEntry[] | undefined,
): { entries: DriveEntry[] | undefined; error: unknown; retry: () => Promise<unknown> } {
  const holders = (top ?? []).filter(isHolder).map((e) => e.path);
  const held = useQueries({ queries: holders.map((h) => driveFolderQueryOptions(driveId, h)) });
  const error = held.find((q) => q.error)?.error ?? null;
  const retry = () => Promise.all(held.filter((q) => q.isError).map((q) => q.refetch()));
  const entries = top && !held.some((q) => !q.data)
    ? [...top.filter((e) => !isHolder(e)), ...held.flatMap((q) => q.data?.entries ?? [])]
    : undefined;
  return { entries, error, retry };
}

/** The storage handle is a secondary label only when display names collide. */
export function distinguishPeople(entries: readonly DriveEntry[]): DriveEntry[] {
  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
  return entries.map((entry) => {
    const handle = entry.path.split('/').pop();
    return (counts.get(entry.name) ?? 0) > 1 && handle
      ? { ...entry, name: `${entry.name} (${handle})` }
      : entry;
  });
}

/** {@link isDriveAt}, plus the shared Drives the caller reaches wherever they sit. */
export function driveFolderTest(
  sharedWithMe: ReadonlyArray<{ path: string }> | undefined,
  configTree = false,
): (path: string) => boolean {
  const shared = new Set((sharedWithMe ?? []).map((f) => f.path));
  return (path) => isDriveAt(path, configTree) || shared.has(toDrivePath(path));
}

const idle = <T,>(): ExplorerQueryResult<T> => ({
  data: undefined,
  isLoading: false,
  error: null,
  refetch: async () => undefined,
});

function useDriveFileList(dirPath: string): ExplorerQueryResult<FileNode[]> {
  const { driveId, projectId, userId, personalFolder } = useDriveFilesContext();
  const t = useTranslations('drives');
  const path = toDrivePath(dirPath);
  const scope = userId ? `${userId}:${driveId}:${path}` : null;
  const query = useQuery({
    ...driveFolderQueryOptions(driveId, path),
    // The saved listing paints first; updatedAt 0 marks it stale, so the
    // request still runs on mount.
    initialData: () => (scope ? folderCache.get(scope) : undefined),
    initialDataUpdatedAt: 0,
  });
  useEffect(() => {
    if (!scope || !query.data || query.dataUpdatedAt === 0) return;
    if (query.data.entries.length <= MAX_CACHED_ENTRIES) folderCache.set(scope, query.data);
  }, [scope, query.data, query.dataUpdatedAt]);
  const memory = useFilesMemory(projectId);
  const missingMemory = memory.enabled && isMemoryShortcut(path, personalFolder, memory) && (query.error as { status?: number } | null)?.status === 404;
  const memoryAccess = useFolderAccess(driveId, path, missingMemory);
  const held = useHeldDrives(driveId, path === '/' ? query.data?.entries : undefined);
  const listed = path === '/' ? held.entries : query.data?.entries;
  const entries = useMemo(() => path === '/Users' && listed ? distinguishPeople(listed) : listed, [path, listed]);
  const data = useMemo<FileNode[] | undefined>(
    () =>
      entries
        ?.filter((e) => e.type !== 'symlink')
        .map((e) => ({
          name: e.path === '/Users' ? t('users') : e.path === personalFolder ? t('treeYou', { name: e.name }) : e.name,
          path: fromDrivePath(e.path),
          absolute: e.path,
          type: e.type === 'dir' ? 'directory' : 'file',
          ignored: false,
          // "Can list" (AD82): the name shows, and opening it asks for access.
          ...(e.access === 'list' ? { listOnly: true } : {}),
        })),
    [entries, personalFolder, t],
  );
  return {
    data: missingMemory && memoryAccess.isSuccess ? [] : data,
    isLoading: (missingMemory && memoryAccess.isPending) || query.isLoading || (!!query.data && !entries && !held.error),
    isFetching: query.isFetching,
    error: missingMemory && memoryAccess.isSuccess ? null : query.error ?? held.error,
    refetch: () => Promise.all([query.refetch(), held.retry()]),
  };
}

/** Search this Drive folder and its descendants; Repo uses its own ref search. */
export const useDriveFileSearch: FileExplorerSource['useFileSearch'] = (query, options) => {
  const { projectId } = useDriveFilesContext();
  const path = toDrivePath(useFilesStore((state) => state.currentPath));
  const search = useWorkspaceSearch(
    projectId,
    { q: query, path: path === '/' ? undefined : path, limit: options?.limit },
    { enabled: options?.enabled },
  );
  return {
    data: search.isPlaceholderData ? undefined : search.data?.hits.map((hit) => `${hit.path}${hit.kind === 'dir' ? '/' : ''}`),
    isLoading: search.isFetching,
    error: search.error,
  };
};

const blobKey = (driveId: string, filePath: string) => [...qk.drives.drive(driveId), 'blob', filePath] as const;

/**
 * A file's bytes, read through the drive API (never a session's sandbox), with
 * the version they are. The type comes from the name: the API serves every
 * file as octet-stream, and the previewers pick on it (images, PDF).
 */
function useDriveBlob(filePath: string | null) {
  const driveId = useDriveId();
  return useQuery({
    queryKey: blobKey(driveId, filePath ?? ''),
    queryFn: async ({ signal }) => {
      const { blob, version } = await readDriveFile(driveId, toDrivePath(filePath), signal);
      return { blob: typedDriveBlob(blob, filePath ?? ''), version };
    },
    enabled: !!filePath,
    staleTime: 5_000,
    retry: false,
  });
}

/**
 * A video or audio file, played from byte ranges: its first frame does not wait for the whole file. One still going
 * up (`useUploadPreview`) is not in the drive yet: it plays the bytes this page holds, also after it lands.
 */
function useDriveStream(filePath: string | null) {
  const driveId = useDriveId();
  const key = blobKey(driveId, filePath ?? '');
  const uploading = useQueryClient().getQueryData<{ version: string | null }>(key)?.version === null;
  const [heldPath, setHeldPath] = useState<string | null>(null);
  if (uploading && heldPath !== filePath) setHeldPath(filePath);
  return useDriveMediaStream(filePath && heldPath !== filePath ? { driveId, path: toDrivePath(filePath) } : null, key);
}

/**
 * Save an edit over `filePath`, conditional on the version the viewer read: a
 * file someone changed since is refused (409 `file_changed`), never clobbered.
 */
async function saveDriveEdit(queryClient: QueryClient, driveId: string, filePath: string, file: File, revision?: string) {
  const written = await uploadDriveFile(driveId, toDrivePath(filePath), file, { ifMatch: revision });
  await queryClient.invalidateQueries({ queryKey: blobKey(driveId, filePath), refetchType: 'none' });
  return { revision: written.version };
}

async function driveFileContent(read: { blob: Blob; version: string | null }) {
  return { ...(await blobToFileContent(read.blob)), revision: read.version ?? undefined };
}

function useDriveFileContent(filePath: string | null): FileContentResult {
  const blob = useDriveBlob(filePath);
  const [decoded, setDecoded] = useState<{ path: string | null; content: Awaited<ReturnType<typeof driveFileContent>>; updatedAt: number }>();
  useEffect(() => {
    let cancelled = false;
    const read = blob.data;
    if (!read) return;
    void driveFileContent(read).then((content) => {
      if (!cancelled) setDecoded({ path: filePath, content, updatedAt: blob.dataUpdatedAt });
    });
    return () => {
      cancelled = true;
    };
  }, [blob.data, blob.dataUpdatedAt, filePath]);
  // While a refresh decodes new bytes, keep displaying the previous bytes with their own revision.
  const current = blob.data && decoded?.path === filePath ? decoded : undefined;
  const data = current?.content;
  return {
    data,
    isLoading: blob.isLoading || (!!blob.data && !data),
    error: blob.error,
    refetch: async () => {
      const refreshed = await blob.refetch();
      return { data: refreshed.data ? await driveFileContent(refreshed.data) : undefined };
    },
    dataUpdatedAt: current?.updatedAt,
  };
}

/**
 * The "Can list" refusal of the read of `filePath` (AD82: 403 `list_only`),
 * with the access request it names: the preview asks for access in place of
 * the file. The same read as the preview's, so no second request.
 */
function useDriveListedRefusal(filePath: string | null): ListedRefusal | null {
  const { projectId } = useDriveFilesContext();
  const category = getFileCategory(filePath?.split('/').pop() ?? '');
  const stream = useDriveStream(category === 'video' || category === 'audio' ? filePath : null);
  const blob = useDriveBlob(stream.active ? null : filePath);
  const error = stream.active ? stream.refusal : blob.error;
  return useMemo(() => {
    const request = driveListOnlyRefusal(error) ? requestAccessOf(error) : null;
    return request && projectId ? { workspaceId: projectId, request } : null;
  }, [error, projectId]);
}

function useDriveBinaryBlob(filePath: string | null) {
  const blob = useDriveBlob(filePath);
  const [url, setUrl] = useState<string | null>(null);
  const bytes = blob.data?.blob ?? null;
  useEffect(() => {
    if (!bytes) {
      setUrl(null);
      return;
    }
    const next = URL.createObjectURL(bytes);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [bytes]);
  return {
    blobUrl: url,
    blob: bytes,
    isLoading: blob.isLoading,
    error: blob.error ? (blob.error instanceof Error ? blob.error.message : String(blob.error)) : null,
  };
}

function useDriveUpload(driveId: string) {
  return async (file: File | Blob, targetPath?: string) => {
    const name = (file as File).name || 'file';
    const dir = toDrivePath(targetPath);
    return uploadDriveFile(driveId, `${dir === '/' ? '' : dir}/${name}`, file);
  };
}

/**
 * With the config tree in Files, a save the API holds (202 `drive_write_held`)
 * is a suggestion, never a failure: the held toast every surface shows
 * ("Sent as a suggestion", the change request it became, and a link to it).
 */
function useAnnounceSuggestion(projectId: string | undefined): (held: ConfigChangeHeld) => void {
  const heldToast = useHeldWriteToast();
  const queryClient = useQueryClient();
  return useCallback(
    (held: ConfigChangeHeld) => {
      heldToast.announce(held);
      // The suggestion is a new change request (`useConfigSuggestions`).
      if (projectId) void queryClient.invalidateQueries({ queryKey: changeRequestsKey(projectId) });
    },
    [heldToast, queryClient, projectId],
  );
}

function useDriveFileViewerSource(): FileSource {
  const { driveId, projectId, personalFolder, configTree } = useDriveFilesContext();
  const upload = useDriveUpload(driveId);
  const queryClient = useQueryClient();
  const { enabled: memoryOn, wiki } = useFilesMemory(projectId);
  const path = toDrivePath(useFilesStore((s) => s.selectedFilePath));
  const editConfig = configTree && isConfigTreePath(path);
  const memoryPage = memoryOn && isMemoryTextPage(path, personalFolder, wiki);
  const access = useFolderAccess(driveId, editConfig || memoryPage ? path : '', editConfig || memoryPage);
  // Config can offer a suggestion at read access; Memory uses the existing raw Files write permission only.
  const suggests = editConfig && access.data?.access === 'read';
  const editable = editConfig || (memoryPage && (access.data?.access === 'write' || access.data?.access === 'manage'));
  const announce = useAnnounceSuggestion(projectId);
  return useMemo<FileSource>(
    () => ({
      id: 'project-drive',
      bytesOnly: true,
      useFileContent: useDriveFileContent,
      useBinaryBlob: useDriveBinaryBlob,
      useMediaStream: useDriveStream,
      useListedRefusal: useDriveListedRefusal,
      download: (filePath, fileName) => saveDriveFile(driveId, toDrivePath(filePath), fileName),
      upload: (file, targetPath) => upload(file, targetPath),
      save: async (filePath, file, revision) => {
        if (memoryOn && isMemoryTextPage(toDrivePath(filePath), personalFolder, wiki) && !revision) {
          throw new Error('Reload the file before saving.');
        }
        try {
          return await saveDriveEdit(queryClient, driveId, filePath, file, revision);
        } catch (error) {
          const held = configTree ? driveWriteHeld(error) : null;
          if (!held) throw error;
          announce(held);
          return FILE_SAVE_SUGGESTED;
        }
      },
      ...(editable ? { editablePreview: true } : {}),
      ...(suggests ? { suggests: true } : {}),
    }),
    [driveId, upload, queryClient, editable, memoryOn, wiki, personalFolder, configTree, suggests, announce],
  );
}

/**
 * A drive write, followed by a refetch of ONLY the folders it changed
 * (`touched`, drive paths). Each folder card in view is a live listing query,
 * so refetching the whole drive scope after every file of a 12-file upload
 * sent 12 × (every card + the root + access + conflicts) requests, and
 * re-downloaded every thumbnail. Version history is marked stale (it refetches
 * only if it is open).
 */
function useDriveMutation<TArgs>(
  run: (driveId: string, args: TArgs) => Promise<unknown>,
  touched: (args: TArgs) => string[],
) {
  const driveId = useDriveId();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: TArgs) => run(driveId, args),
    onSettled: (_data, _error, args) =>
      Promise.all([
        ...[...new Set(touched(args))].map((folder) =>
          queryClient.invalidateQueries({ queryKey: qk.drives.files(driveId, folder), exact: true }),
        ),
        queryClient.invalidateQueries({ queryKey: qk.drives.versions(driveId), refetchType: 'none' }),
        // What the Files hold changed: the storage meter and the folder warnings read it again.
        queryClient.invalidateQueries({ queryKey: qk.drives.usage(driveId), exact: true }),
      ]),
    // A create, move or delete is not idempotent: retrying one the server
    // already applied answers "already exists" / "not found" for a success.
    retry: false,
    // Every explorer call site toasts its own outcome; the app-wide fallback
    // toast would add a second, generic one.
    onError: () => undefined,
  });
}

const parentOf = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';

/**
 * An item at "Can list" (AD82) asks for read on the path that decides it,
 * the same request the API's 403 `list_only` carries; a person who manages
 * it decides.
 */
function useDriveListedAccess(): ListedAccessRequest | null {
  const { driveId, projectId } = useDriveFilesContext();
  return useDriveListedAccessFor(driveId, projectId);
}

/** {@link useDriveListedAccess} for drive `driveId` of workspace `projectId`, outside the explorer (the folder tree). */
export function useDriveListedAccessFor(driveId: string, projectId: string | null | undefined): ListedAccessRequest | null {
  return useMemo(
    () =>
      projectId
        ? {
            workspaceId: projectId,
            requestFor: (node: FileNode) => ({ resourceType: 'folder', resourceId: `${driveId}:${listedDecidingPath(toDrivePath(node.path))}`, level: 'read' }),
          }
        : null,
    [driveId, projectId],
  );
}

export const driveExplorerSource: FileExplorerSource = {
  capabilities: {
    write: true,
    search: false,
    hiddenToggle: false,
    gitStatusChip: false,
    newFile: false,
    // Any size: above 64 MiB the SDK sends the file in 1 MiB blocks.
    maxUploadBytes: null,
    // The top level and `/Users` hold only folders; files go inside one.
    filesAllowedAt: (path) => {
      const p = toDrivePath(path);
      return p !== '/' && p !== '/Users';
    },
    // The API refuses to rename, move or delete these (`structural` in
    // apps/api/src/drives/routes.ts): never offer it.
    fixedAt: (path) => /^\/(Company|Users(\/[^/]+)?)$/.test(toDrivePath(path)),
    driveAt: (path) => isDriveAt(path),
  },
  useFileViewerSource: useDriveFileViewerSource,
  useFileList: useDriveFileList,
  useListedAccessRequest: useDriveListedAccess,
  // Files has no compute behind it to park.
  useReadinessParked: () => false,
  useGitStatus: () => ({ data: undefined }),
  useFileEventInvalidation: () => undefined,
  useFileSearch: () => ({ data: undefined, isLoading: false, error: null }),
  useFileHistory: () => idle(),
  useFileCommitDiff: () => idle(),
  useFileUpload: () => {
    const queryClient = useQueryClient();
    const limitMessage = useDriveLimitMessage();
    return useDriveMutation<{
      file: File | Blob;
      targetPath?: string;
      onProgress?: (sentBytes: number, totalBytes: number) => void;
    }>(
      async (driveId, { file, targetPath, onProgress }) => {
      const name = (file as File).name || 'file';
      const dir = toDrivePath(targetPath);
      const path = `${dir === '/' ? '' : dir}/${name}`;
      const key = blobKey(driveId, fromDrivePath(path));
      const local = typedDriveBlob(file, name);
      try {
        const result = await uploadDriveFile(driveId, path, file, { onProgress });
        queryClient.setQueryData(key, { blob: local, version: result.version ?? null });
        return result;
      } catch (err) {
        queryClient.removeQueries({ queryKey: key, exact: true });
        // A refused limit reads in the reader's language, with its numbers.
        const message = limitMessage(err, name, file.size);
        throw message ? new Error(message) : err;
      }
      },
      ({ targetPath }) => [toDrivePath(targetPath)],
    );
  },
  useUploadPreview: () => {
    const driveId = useDriveId();
    const queryClient = useQueryClient();
    // The local bytes are the file's preview while it goes up, so its
    // thumbnail paints at once and never asks the server for a file that is
    // not there yet (a 404 showed "File not found" until the upload landed).
    // ponytail: held fresh for 10 min; a slower upload refetches and may 404 once.
    return useCallback(
      (file: File, targetPath?: string) => {
        const dir = toDrivePath(targetPath);
        const path = `${dir === '/' ? '' : dir}/${file.name}`;
        queryClient.setQueryData(
          blobKey(driveId, fromDrivePath(path)),
          { blob: typedDriveBlob(file, file.name), version: null },
          { updatedAt: Date.now() + 10 * 60_000 },
        );
      },
      [driveId, queryClient],
    );
  },
  useDownloadZip: () => {
    const driveId = useDriveId();
    return useCallback(
      async (items: { path: string; name: string; type: 'file' | 'directory' }[], zipName: string) => {
        // ponytail: bytes are held in memory to build the zip; stream it if Drive holds GBs.
        const { default: JSZip } = await import('jszip');
        const zip = new JSZip();
        const add = async (path: string, inZip: string, type: 'file' | 'directory'): Promise<void> => {
          if (type === 'file') {
            zip.file(inZip, await downloadDriveFile(driveId, toDrivePath(path)));
            return;
          }
          zip.folder(inZip);
          const { entries } = await listDriveFolder(driveId, toDrivePath(path));
          for (const e of entries) {
            if (e.type === 'symlink') continue;
            await add(fromDrivePath(e.path), `${inZip}/${e.name}`, e.type === 'dir' ? 'directory' : 'file');
          }
        };
        for (const item of items) await add(item.path, item.name, item.type);
        const blob = await zip.generateAsync({ type: 'blob' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = zipName.endsWith('.zip') ? zipName : `${zipName}.zip`;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        // Revoke on the next task: Safari cancels a download revoked in the click's tick.
        setTimeout(() => URL.revokeObjectURL(url), 0);
      },
      [driveId],
    );
  },
  useFileDelete: () =>
    useDriveMutation<{ filePath: string }>(
      (driveId, { filePath }) => deleteDriveFile(driveId, toDrivePath(filePath), { recursive: true }),
      ({ filePath }) => [parentOf(toDrivePath(filePath))],
    ),
  useFileMkdir: () => {
    const queryClient = useQueryClient();
    return useDriveMutation<{ dirPath: string; everyone?: boolean }>(
      // `everyone` is ignored: nothing is shared with the whole project. A new
      // folder inherits its parent's agents; an admin adds more in Share.
      async (driveId, { dirPath }) => {
        const path = toDrivePath(dirPath);
        // A new folder is empty: its card reads 0 at once and never lists a
        // folder the server has not made yet. Access is its parent's, which
        // it inherits.
        const key = qk.drives.files(driveId, path);
        if (!queryClient.getQueryData(key)) {
          const parent = queryClient.getQueryData<FolderListing>(qk.drives.files(driveId, parentOf(path)));
          queryClient.setQueryData<FolderListing>(key, { entries: [], access: parent?.access ?? 'write' });
        }
        return makeDriveFolder(driveId, path);
      },
      ({ dirPath }) => [parentOf(toDrivePath(dirPath))],
    );
  },
  useFileRename: () =>
    useDriveMutation<{ from: string; to: string }>(
      (driveId, { from, to }) => moveDriveFile(driveId, toDrivePath(from), toDrivePath(to)),
      ({ from, to }) => [parentOf(toDrivePath(from)), parentOf(toDrivePath(to))],
    ),
  useFileCreate: () =>
    useDriveMutation<{ filePath: string }>(
      (driveId, { filePath }) =>
        uploadDriveFile(driveId, toDrivePath(filePath), new Uint8Array() as Uint8Array<ArrayBuffer>),
      ({ filePath }) => [parentOf(toDrivePath(filePath))],
    ),
  useFileCopy: () =>
    useDriveMutation<{ sourcePath: string; destPath: string }>(
      async (driveId, { sourcePath, destPath }) => {
        const blob = await downloadDriveFile(driveId, toDrivePath(sourcePath));
        return uploadDriveFile(driveId, toDrivePath(destPath), blob);
      },
      ({ destPath }) => [parentOf(toDrivePath(destPath))],
    ),
  useDirectoryDownload: () => ({ downloadDir: () => undefined, isDownloading: () => false }),
  useDownloadFile: () => {
    const driveId = useDriveId();
    return (filePath: string, fileName?: string) =>
      saveDriveFile(driveId, toDrivePath(filePath), fileName ?? toDrivePath(filePath).split('/').pop() ?? 'file');
  },
};

export { parentOf as parentDrivePath };
