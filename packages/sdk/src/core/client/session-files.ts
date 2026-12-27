import * as F from '../files/client';
import type { FileContent, FileNode } from '../files/types';
import { ApiError } from '../http/api/errors';
import { authenticatedFetch } from '../http/auth';
import { authenticatedRequest } from '../http/authenticated-request';
import { platformConfig } from '../http/config';
import { getDriveFileUrl, listDriveFolder, listSessionDrives } from '../rest/projects-client/drives';
import { findWorkspaceVolumeFiles, findWorkspaceVolumeText, getWorkspaceVolume, listWorkspaceVolumeFiles, workspaceVolumeContentUrl, workspaceVolumeRawResponse } from '../rest/projects-client/workspace-volume';
import type { SessionRuntimeEntry } from '../session/session-runtime-registry';
import { bindSessionReadiness } from './session-readiness';

const MOUNT = '/workspace';

/** Resolve dot segments before choosing a storage provider. */
function absolutePath(raw: string): string {
  const path = raw === '/drives' || raw.startsWith('/drives/') ? raw : F.toSandboxAbsolutePath(raw);
  const segments: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '..') segments.pop();
    else if (segment && segment !== '.') segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

function isWorkspace(path: string) {
  return path === MOUNT || path.startsWith(`${MOUNT}/`);
}

function isDrive(path: string) {
  return path === '/drives' || path.startsWith('/drives/');
}

function fileNode(path: string, type: 'file' | 'directory'): FileNode {
  return { name: path.slice(path.lastIndexOf('/') + 1), type, path, absolute: path, ignored: false };
}

// A plain 404 can mean a missing file, unavailable project, or denied session.
// Only the explicit no-volume refusal opts an old session into daemon reads.
function noVolume(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.code === 'no_workspace_volume';
}

async function asFileContent(response: Response): Promise<FileContent> {
  const nativeText = typeof TextDecoder === 'undefined' ? response.clone() : undefined;
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.includes(0)) {
    if (typeof TextDecoder !== 'undefined') {
      try {
        return { type: 'text', content: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
      } catch { /* Invalid UTF-8 is binary. */ }
    } else if (nativeText) {
      const content = await nativeText.text();
      if (!content.includes('\uFFFD')) return { type: 'text', content };
    }
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const mimeType = response.headers.get('content-type') ?? undefined;
  return { type: 'binary', encoding: 'base64', content: btoa(binary), mimeType };
}

/** Bind file operations to one session using the host's configured client. */
export function sessionFiles(projectId: string, sessionId: string) {
  const { ensureReady } = bindSessionReadiness(projectId, sessionId, platformConfig());
  return bindSessionFiles({ projectId, sessionId, ensureReady });
}

export function bindSessionFiles({ projectId, sessionId, ensureReady }: {
  projectId: string;
  sessionId: string;
  ensureReady: () => Promise<SessionRuntimeEntry>;
}) {
  const runtime = async () => (await ensureReady()).runtimeUrl;

  async function volumeOrLegacy<T>(volume: () => Promise<T>, legacy: () => Promise<T>): Promise<T> {
    try { return await volume(); } catch (error) {
      if (!noVolume(error)) throw error;
      return legacy();
    }
  }

  async function driveAt(path: string) {
    const mounts = (await listSessionDrives(projectId, sessionId))
      .sort((a, b) => b.mountPath.length - a.mountPath.length);
    const mount = mounts.find((m) => path === m.mountPath || path.startsWith(`${m.mountPath}/`));
    const subdir = mount ? `${mount.subdir.replace(/\/$/, '')}${path.slice(mount.mountPath.length)}` || '/' : '/';
    return { mounts, mount, subdir };
  }

  async function driveUrl(path: string) {
    const { mount, subdir } = await driveAt(path);
    if (!mount) throw new ApiError('Drive file not found', { status: 404 });
    return getDriveFileUrl(mount.driveId, subdir);
  }

  async function rawResponse(filePath: string, options?: { signal?: AbortSignal; range?: string; method?: 'GET' | 'HEAD' }): Promise<Response> {
    const path = absolutePath(filePath);
    const fetchRaw = async (url: string) => {
      const response = await authenticatedFetch(url, {
        signal: options?.signal, method: options?.method,
        headers: options?.range ? { Range: options.range } : undefined,
      });
      if (!response.ok && response.status !== 416) throw new ApiError(`File could not be read (${response.status})`, { status: response.status, response });
      return response;
    };
    if (isDrive(path)) return fetchRaw(await driveUrl(path));
    const legacy = async () => fetchRaw(F.fileRawUrl(filePath, await runtime()));
    if (!isWorkspace(path)) return legacy();
    // HEAD carries no refusal body: establish the provider with a typed lookup.
    return volumeOrLegacy(async () => {
      if (options?.method === 'HEAD') await getWorkspaceVolume(projectId, sessionId, options.signal);
      return workspaceVolumeRawResponse(projectId, sessionId, path, options);
    }, legacy);
  }

  return {
    list: async (dirPath: string): Promise<FileNode[]> => {
      const path = absolutePath(dirPath);
      if (isDrive(path)) {
        const { mounts, mount, subdir } = await driveAt(path);
        const entries = mount ? (await listDriveFolder(mount.driveId, subdir)).entries : [];
        const nodes = entries.map((entry) => fileNode(`${path}/${entry.path.split('/').pop()}`, entry.type === 'dir' ? 'directory' : 'file'));
        const prefix = `${path}/`;
        const children = new Set(mounts.filter((m) => m.mountPath.startsWith(prefix)).map((m) => m.mountPath.slice(prefix.length).split('/')[0]));
        for (const child of children) if (child && !nodes.some((n) => n.name === child)) nodes.push(fileNode(`${prefix}${child}`, 'directory'));
        return nodes;
      }
      const legacy = async () => F.listFiles(dirPath, await runtime());
      if (!isWorkspace(path)) return legacy();
      return volumeOrLegacy(async () => (await listWorkspaceVolumeFiles(projectId, sessionId, path)).map((entry) => fileNode(entry.path, entry.type)), legacy);
    },
    read: async (filePath: string, signal?: AbortSignal): Promise<FileContent> => {
      const path = absolutePath(filePath);
      const legacy = async () => F.readFile(filePath, await runtime(), signal);
      if (isDrive(path)) return asFileContent(await rawResponse(filePath, { signal }));
      if (!isWorkspace(path)) return legacy();
      return volumeOrLegacy(async () => asFileContent(await workspaceVolumeRawResponse(projectId, sessionId, path, { signal })), legacy);
    },
    readBlob: async (filePath: string, signal?: AbortSignal): Promise<Blob> => {
      const path = absolutePath(filePath);
      const legacy = async () => F.readBlob(filePath, await runtime(), signal);
      if (isDrive(path)) return (await rawResponse(filePath, { signal })).blob();
      if (!isWorkspace(path)) return legacy();
      return volumeOrLegacy(async () => (await workspaceVolumeRawResponse(projectId, sessionId, path, { signal })).blob(), legacy);
    },
    rawResponse,
    /** Authenticated request for a native, stream-to-disk download. */
    downloadRequest: async (filePath: string, signal?: AbortSignal) => {
      const path = absolutePath(filePath);
      if (isDrive(path)) return authenticatedRequest(await driveUrl(path));
      const legacy = async () => F.fileDownloadRequest(filePath, await runtime());
      if (!isWorkspace(path)) return legacy();
      return volumeOrLegacy(async () => {
        await getWorkspaceVolume(projectId, sessionId, signal);
        return authenticatedRequest(workspaceVolumeContentUrl(projectId, sessionId, path));
      }, legacy);
    },
    status: async () => F.getFileStatus((await ensureReady()).runtimeUrl),
    findFiles: async (query: string, options?: { type?: 'file' | 'directory'; limit?: number }) =>
      volumeOrLegacy(() => findWorkspaceVolumeFiles(projectId, sessionId, query, options),
        async () => F.findFiles(query, options, await runtime())),
    findText: async (pattern: string) => volumeOrLegacy(
      () => findWorkspaceVolumeText(projectId, sessionId, pattern),
      async () => F.findText(pattern, await runtime()),
    ),
    upload: async (
      file: File | Blob,
      targetPath?: string,
      filename?: string,
      options?: F.UploadFileOptions,
    ) => F.uploadFile(file, targetPath, filename, (await ensureReady()).runtimeUrl, options),
    /**
     * Overwrite `filePath` in place. The daemon's upload endpoint never
     * overwrites (it uniquifies a colliding name), so a plain `upload` over
     * an existing path silently writes a DIFFERENT file — see `writeFile`.
     */
    write: async (filePath: string, content: Blob | File) =>
      F.writeFile(filePath, content, (await ensureReady()).runtimeUrl),
    create: async (filePath: string) => F.createFile(filePath, (await ensureReady()).runtimeUrl),
    copy: async (sourcePath: string, destPath: string) =>
      F.copyFile(sourcePath, destPath, (await ensureReady()).runtimeUrl),
    remove: async (filePath: string) => F.deleteFile(filePath, (await ensureReady()).runtimeUrl),
    mkdir: async (dirPath: string) => F.mkdir(dirPath, (await ensureReady()).runtimeUrl),
    rename: async (from: string, to: string) =>
      F.renameFile(from, to, (await ensureReady()).runtimeUrl),
  };
}
