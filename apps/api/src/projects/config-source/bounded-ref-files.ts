/**
 * The files of one version for a walk past the manifest (nested-references.ts),
 * from a reader pinned to it: reads within the compile's bounds, and fails
 * closed past them (A4.9 round 3).
 */
import { CONFIG_COMPILE_MAX_READ_BYTES, boundedFileReader, readBudget } from '../config-volume/record';
import { nestedFilesOf, nestedReadRefusal, type NestedFiles } from './nested-references';
import type { ConfigRefReader } from './types';

export function boundedRefFiles(reader: ConfigRefReader): NestedFiles {
  return nestedFilesOf(
    boundedFileReader(
      {
        list: async (folder, recursive) =>
          recursive
            ? (await reader.listFiles(folder || null)).map((entry): [string, number] => [entry.path, entry.size ?? 0])
            : (await reader.listFolder(folder || null)).filter((entry) => entry.type === 'file').map((entry): [string, number] => [entry.path, entry.size ?? 0]),
        read: async (path) => [await reader.readFile(path), ''],
      },
      readBudget(CONFIG_COMPILE_MAX_READ_BYTES),
      nestedReadRefusal,
    ),
  );
}
