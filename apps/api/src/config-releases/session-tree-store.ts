/**
 * The object store of session trees (One Tree Plan P2, `session-tree.ts`):
 * the bucket of config archives, one prefix per project. A cache: every
 * object is built again from the config volume on a miss.
 *
 * `projects/<project>/session-trees/v1/<view key>/<name>` holds, per view of
 * one version, `<version>.tar.gz` and `<version>.json` (its file list,
 * written after the archive), and the same pair for the changes since a
 * version (`<version>-from-<since>`). The view key is a hash of everything
 * that decides what the view reads, so two views never share an object
 * unless they read the same files.
 */
import { config } from '../config';
import { ObjectStore } from '../object-store/s3';
import { isUuid } from '../shared/validate';
import { CONFIG_ARCHIVE_CONTENT_TYPE, configArchiveTarget } from './store';

export interface SessionTreeStore {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  read(key: string, maxBytes: number): Promise<Uint8Array | null>;
  /** A signed download URL, or null when there is no object at `key`. */
  downloadUrl(key: string, ttlSeconds: number): Promise<string | null>;
  /** The objects under `prefix`, with the time each was written. */
  list(prefix: string): Promise<Array<{ key: string; at: number }>>;
  remove(keys: string[]): Promise<void>;
}

export const TREE_ARCHIVE_TYPE = CONFIG_ARCHIVE_CONTENT_TYPE;

const HEX64 = /^[0-9a-f]{64}$/;

export function sessionTreeProjectPrefix(projectId: string): string {
  if (!isUuid(projectId)) throw new Error(`invalid project id: ${projectId}`);
  return `projects/${projectId.toLowerCase()}/session-trees/v1/`;
}

export function sessionTreeViewPrefix(projectId: string, viewKey: string): string {
  if (!HEX64.test(viewKey)) throw new Error('invalid view key');
  return `${sessionTreeProjectPrefix(projectId)}${viewKey}/`;
}

class S3SessionTreeStore implements SessionTreeStore {
  constructor(
    private readonly objects: ObjectStore,
    private readonly prefix: string,
  ) {}

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.objects.put(this.prefix + key, body, contentType);
  }
  read(key: string, maxBytes: number): Promise<Uint8Array | null> {
    return this.objects.getBytes(this.prefix + key, { maxBytes });
  }
  async downloadUrl(key: string, ttlSeconds: number): Promise<string | null> {
    if (!(await this.objects.head(this.prefix + key))) return null;
    return (await this.objects.presignDownload(this.prefix + key, ttlSeconds)).url;
  }
  async list(prefix: string): Promise<Array<{ key: string; at: number }>> {
    const found = await this.objects.list(this.prefix + prefix, { pageSize: 1000, maxPages: 4 });
    return found.map((object) => ({ key: object.key.slice(this.prefix.length), at: object.lastModified?.getTime() ?? 0 }));
  }
  async remove(keys: string[]): Promise<void> {
    await this.objects.remove(keys.map((key) => this.prefix + key));
  }
}

let store: SessionTreeStore | null = null;

/** The process store. Built on first use, so an import never touches the network. */
export function getSessionTreeStore(): SessionTreeStore {
  if (!store) {
    const prefix = config.KORTIX_CONFIG_ARCHIVE_S3_PREFIX.trim().replace(/^\/+|\/+$/g, '');
    store = new S3SessionTreeStore(new ObjectStore(configArchiveTarget), prefix ? `${prefix}/` : '');
  }
  return store;
}
