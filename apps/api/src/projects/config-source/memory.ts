/**
 * One version of a workspace's config held in memory: the tree a switch of
 * `config_volume` is about to save, read by the same code that reads it from
 * the volume afterwards (projects/config-switch/plan.ts). So a refusal that
 * would come after the import comes before it, and a dry run answers what the
 * real switch does.
 */
import { ManifestImportError, ManifestSyntaxError } from '@kortix/manifest-schema';
import { createHash } from 'node:crypto';
import type { ConfigFileMode } from '../config-volume';
import { compileFromReader, emptyRecord, type VersionReader } from '../config-volume/record';
import { RepoFileNotFoundError } from '../git/files';
import { parsedManifestFromFile } from '../manifest-io';
import type { VersionView } from './apply-change';
import type { ConfigManifestFile, ConfigRefReader } from './types';

export interface MemoryFile {
  path: string;
  bytes: Uint8Array;
  mode: ConfigFileMode;
}

export interface MemoryVersion {
  /** As the save checks read a version. */
  view: VersionView;
  /** As every reader of a version does. */
  reader: ConfigRefReader;
}

const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

export function memoryVersion(id: string, files: readonly MemoryFile[], manifestPath: string | null): MemoryVersion {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const paths = [...byPath.keys()].sort();
  const size = (path: string) => byPath.get(path)!.bytes.byteLength;
  const under = (folder: string) => (folder ? paths.filter((path) => path.startsWith(`${folder}/`)) : paths);
  const file = (path: string): MemoryFile => {
    const found = byPath.get(path);
    if (!found) throw new RepoFileNotFoundError(path, id);
    return found;
  };
  const versionReader: VersionReader = {
    list: async (folder, recursive) => under(folder).filter((path) => recursive || !path.slice(folder ? folder.length + 1 : 0).includes('/')).map((path): [string, number] => [path, size(path)]),
    read: async (path) => {
      const { bytes } = file(path);
      return [decoder.decode(bytes), createHash('sha256').update(bytes).digest('hex')];
    },
  };
  const readManifestFile = async (): Promise<ConfigManifestFile | null> => {
    const compiled = await compileFromReader(versionReader, id, manifestPath);
    if (compiled.valid) return compiled.manifest && structuredClone(compiled.manifest);
    const [issue] = compiled.issues;
    if (issue?.code === 'manifest_import') throw new ManifestImportError(issue.message);
    throw new ManifestSyntaxError(issue?.message ?? 'The config does not compile', issue?.line, issue?.column);
  };
  return {
    view: {
      id,
      reader: versionReader,
      record: emptyRecord(),
      everyPathChecked: false,
      file: async (path) => (byPath.has(path) ? { size: size(path), mode: byPath.get(path)!.mode } : null),
      folder: async (path) => under(path).length > 0,
    },
    reader: {
      store: 'volume',
      version: id,
      readFile: async (path) => decoder.decode(file(path).bytes),
      readFileBytes: async (path) => file(path).bytes,
      listFiles: async (prefix) => {
        const folder = (prefix ?? '').replace(/^\/+|\/+$/g, '');
        const listed = byPath.has(folder) ? [folder] : under(folder);
        return listed.map((path) => ({ path, type: 'file' as const, size: size(path) }));
      },
      listFolder: async (path, opts) => {
        const folder = (path ?? '').replace(/^\/+|\/+$/g, '');
        const at = folder ? folder.length + 1 : 0;
        const children = new Map<string, { path: string; type: 'file' | 'directory' }>();
        for (const each of under(folder)) {
          const slash = each.indexOf('/', at);
          const child = slash < 0 ? each : each.slice(0, slash);
          children.set(child, { path: child, type: slash < 0 ? 'file' : 'directory' });
        }
        return [...children.values()].slice(0, opts?.limit ?? children.size);
      },
      prefetchFiles: async () => {},
      readManifestFile,
      readServedManifest: async () => {
        const found = await readManifestFile();
        return found && parsedManifestFromFile(found);
      },
    },
  };
}
