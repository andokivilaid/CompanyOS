/**
 * A loopback S3 endpoint whose folders are real, as on Platinum's volume S3
 * API (platinum `docs/internal/volume-s3-api.md`, "Operations" and "Listing"):
 *
 * - a PUT of a file makes every folder above it; a 0-byte key ending `/` is a folder;
 * - folders are not keys: a listing without a delimiter names files only;
 * - with delimiter `/`, every folder one level down is a common prefix, EMPTY TOO,
 *   so deleting a folder's files does not remove it from the listing;
 * - DeleteObject of a folder key removes an empty folder; while the folder
 *   still holds anything it is a success that removes nothing;
 * - a page may end early with no keys (`IsTruncated`), and its token moves on.
 *
 * Path-style only, no signature checks. One server holds every bucket.
 */
export interface FakeFolderS3 {
  url: string;
  /** Bucket-relative file keys of `bucket`, sorted. */
  files(bucket: string): string[];
  /** Bucket-relative folder keys (ending `/`) of `bucket`, sorted. */
  folders(bucket: string): string[];
  /** The next `n` listings without a delimiter answer one empty truncated page first. */
  emptyFirstPages(n: number): void;
  stop(): void;
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unxml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const answer = (body: string, status = 200) =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, { status, headers: { 'content-type': 'application/xml' } });

export function fakeFolderS3(): FakeFolderS3 {
  const fileMap = new Map<string, Uint8Array>();
  const folderSet = new Set<string>();
  let emptyPages = 0;
  const within = (bucket: string, set: Iterable<string>) =>
    [...set].filter((k) => k.startsWith(`${bucket}/`)).map((k) => k.slice(bucket.length + 1)).sort();
  const makeFolders = (bucket: string, key: string) => {
    const parts = key.split('/');
    for (let i = 1; i < parts.length; i++) folderSet.add(`${bucket}/${parts.slice(0, i).join('/')}/`);
  };

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const url = new URL(request.url);
      const [, bucket = '', ...rest] = decodeURIComponent(url.pathname).split('/');
      const key = rest.join('/');

      if (request.method === 'PUT') {
        const bytes = new Uint8Array(await request.arrayBuffer());
        if (key.endsWith('/') && bytes.byteLength === 0) {
          makeFolders(bucket, `${key}x`);
          return new Response(null, { status: 200, headers: { etag: '"folder"' } });
        }
        if (request.headers.get('if-none-match') === '*' && fileMap.has(`${bucket}/${key}`))
          return new Response('PreconditionFailed', { status: 412 });
        fileMap.set(`${bucket}/${key}`, bytes);
        makeFolders(bucket, key);
        return new Response(null, { status: 200, headers: { etag: '"file"' } });
      }

      if (request.method === 'POST' && url.searchParams.has('delete')) {
        const deleted: string[] = [];
        for (const match of (await request.text()).matchAll(/<Key>([^<]*)<\/Key>/g)) {
          const target = unxml(match[1]!);
          if (target.endsWith('/')) {
            const full = `${bucket}/${target}`;
            const holds = [...fileMap.keys(), ...folderSet].some((k) => k !== full && k.startsWith(full));
            if (!holds) folderSet.delete(full);
          } else {
            fileMap.delete(`${bucket}/${target}`);
          }
          deleted.push(target);
        }
        return answer(`<DeleteResult>${deleted.map((k) => `<Deleted><Key>${xml(k)}</Key></Deleted>`).join('')}</DeleteResult>`);
      }

      if (request.method === 'GET' && url.searchParams.get('list-type') === '2') {
        const prefix = url.searchParams.get('prefix') ?? '';
        const delimiter = url.searchParams.get('delimiter');
        const maxKeys = Number(url.searchParams.get('max-keys') ?? 1000);
        const token = url.searchParams.get('continuation-token');
        if (!delimiter && !token && emptyPages > 0) {
          emptyPages -= 1;
          return answer(
            `<ListBucketResult><Name>${xml(bucket)}</Name><Prefix>${xml(prefix)}</Prefix><KeyCount>0</KeyCount>` +
              `<MaxKeys>${maxKeys}</MaxKeys><IsTruncated>true</IsTruncated><NextContinuationToken>walked-empty-folders</NextContinuationToken></ListBucketResult>`,
          );
        }
        const after = token && token !== 'walked-empty-folders' ? token : '';
        const files = within(bucket, fileMap.keys()).filter((k) => k.startsWith(prefix));
        const entries: Array<{ key: string; folder: boolean }> = delimiter
          ? [
              ...files.filter((k) => !k.slice(prefix.length).includes('/')).map((k) => ({ key: k, folder: false })),
              ...within(bucket, folderSet)
                .filter((k) => k.startsWith(prefix) && k.length > prefix.length && !k.slice(prefix.length, -1).includes('/'))
                .map((k) => ({ key: k, folder: true })),
            ].sort((a, b) => (a.key < b.key ? -1 : 1))
          : files.map((k) => ({ key: k, folder: false }));
        const pending = entries.filter((e) => e.key > after);
        const page = pending.slice(0, maxKeys);
        const truncated = pending.length > page.length;
        return answer(
          `<ListBucketResult><Name>${xml(bucket)}</Name><Prefix>${xml(prefix)}</Prefix><KeyCount>${page.length}</KeyCount>` +
            `<MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${truncated}</IsTruncated>` +
            page
              .map((e) => (e.folder ? `<CommonPrefixes><Prefix>${xml(e.key)}</Prefix></CommonPrefixes>` : `<Contents><Key>${xml(e.key)}</Key><Size>1</Size></Contents>`))
              .join('') +
            (truncated ? `<NextContinuationToken>${xml(page.at(-1)!.key)}</NextContinuationToken>` : '') +
            '</ListBucketResult>',
        );
      }

      if (request.method === 'GET' || request.method === 'HEAD') {
        const bytes = fileMap.get(`${bucket}/${key}`);
        if (!bytes) return answer('<Error><Code>NoSuchKey</Code><Message>missing</Message></Error>', 404);
        return new Response(request.method === 'HEAD' ? null : Uint8Array.from(bytes), { status: 200, headers: { 'content-length': String(bytes.byteLength) } });
      }
      return new Response(null, { status: 405 });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    files: (bucket) => within(bucket, fileMap.keys()),
    folders: (bucket) => within(bucket, folderSet),
    emptyFirstPages: (n) => {
      emptyPages = n;
    },
    stop: () => server.stop(true),
  };
}
