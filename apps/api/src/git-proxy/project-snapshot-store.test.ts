import { describe, expect, test } from 'bun:test';

import { config } from '../config';
import {
  __resetProjectSnapshotS3ClientForTests,
  getObjectText,
  headObject,
  presignProjectSnapshotDownload,
  projectSnapshotProbeUrls,
  putObjectIfAbsent,
  resolvePresignTarget,
} from './project-snapshot-store';

describe('resolvePresignTarget — where the sandbox downloads from', () => {
  test('plain AWS: the API client signs, on the regional endpoint', () => {
    expect(resolvePresignTarget({ publicEndpoint: '', accelerate: false, forcePathStyle: false })).toEqual({
      endpoint: '',
      useAccelerateEndpoint: false,
      forcePathStyle: false,
      sameAsApiClient: true,
    });
  });

  test('Transfer Acceleration: a separate client on the accelerate endpoint, never path-style', () => {
    // The SDK refuses forcePathStyle together with useAccelerateEndpoint, so
    // a stray path-style flag must not leak into the presign client.
    expect(resolvePresignTarget({ publicEndpoint: '', accelerate: true, forcePathStyle: true })).toEqual({
      endpoint: '',
      useAccelerateEndpoint: true,
      forcePathStyle: false,
      sameAsApiClient: false,
    });
  });

  test('a custom public endpoint (MinIO behind a tunnel) wins over acceleration, keeps path-style', () => {
    expect(
      resolvePresignTarget({ publicEndpoint: ' https://store.example.test ', accelerate: true, forcePathStyle: true }),
    ).toEqual({
      endpoint: 'https://store.example.test',
      useAccelerateEndpoint: false,
      forcePathStyle: true,
      sameAsApiClient: false,
    });
  });
});

test('snapshots publish once to the volume and restore old objects from the original store only on a miss', async () => {
  const calls: string[] = [];
  const objects = new Map<string, string>();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      calls.push(`${request.method} ${pathname}`);
      if (pathname === '/volume/blocked') return new Response(null, { status: 403 });
      if (request.method === 'PUT') {
        if (request.headers.get('if-none-match') !== '*') return new Response(null, { status: 400 });
        if (objects.has(pathname)) return new Response(null, { status: 412 });
        objects.set(pathname, await request.text());
      }
      const value = objects.get(pathname);
      if (value === undefined) return new Response(null, { status: 404 });
      return new Response(request.method === 'HEAD' ? null : value, { headers: { 'Content-Length': String(value.length) } });
    },
  });
  const endpoint = server.url.origin;
  const settings = {
    KORTIX_PROJECT_SNAPSHOT_S3_BUCKET: 'legacy',
    KORTIX_PROJECT_SNAPSHOT_S3_REGION: 'us-east-1',
    KORTIX_PROJECT_SNAPSHOT_S3_ENDPOINT: endpoint,
    KORTIX_PROJECT_SNAPSHOT_S3_PUBLIC_ENDPOINT: '',
    KORTIX_PROJECT_SNAPSHOT_S3_FORCE_PATH_STYLE: true,
    KORTIX_PROJECT_SNAPSHOT_S3_ACCELERATE: false,
    KORTIX_PROJECT_SNAPSHOT_S3_ACCESS_KEY_ID: 'fixture-original',
    KORTIX_PROJECT_SNAPSHOT_S3_SECRET_ACCESS_KEY: 'fixture-original-secret',
    KORTIX_PROJECT_SNAPSHOT_PLATINUM_BUCKET: '',
    KORTIX_PROJECT_SNAPSHOT_PLATINUM_ENDPOINT: endpoint,
    KORTIX_PROJECT_SNAPSHOT_PLATINUM_ACCESS_KEY_ID: 'fixture-volume',
    KORTIX_PROJECT_SNAPSHOT_PLATINUM_SECRET_ACCESS_KEY: 'fixture-volume-secret',
  };
  const saved = Object.fromEntries(Object.keys(settings).map((key) => [key, config[key as keyof typeof config]]));
  const publish = (key: string, body: string) => putObjectIfAbsent({ key, body, contentType: 'application/json' });
  try {
    Object.assign(config, settings);
    __resetProjectSnapshotS3ClientForTests();
    expect(await publish('old', 'history')).toBe('created');
    Object.assign(config, { KORTIX_PROJECT_SNAPSHOT_PLATINUM_BUCKET: 'volume' });
    calls.length = 0;
    const probes = await Promise.all(projectSnapshotProbeUrls('probe'));
    expect(probes.map((url) => new URL(url).pathname)).toEqual(['/volume/probe', '/legacy/probe']);
    expect(calls).toEqual([]);
    expect(await publish('new', 'current')).toBe('created');
    expect(await publish('new', 'replace')).toBe('exists');
    expect(await getObjectText('new')).toBe('current');
    expect(await headObject('new')).toMatchObject({ bytes: 7 });
    expect(calls.every((call) => call.includes('/volume/'))).toBe(true);
    expect(await getObjectText('old')).toBe('history');
    expect(await headObject('old')).toMatchObject({ bytes: 7 });
    for (const [key, bucket, credential, body] of [
      ['old', 'legacy', 'fixture-original', 'history'],
      ['new', 'volume', 'fixture-volume', 'current'],
    ] as const) {
      const { url } = await presignProjectSnapshotDownload(key, 60);
      expect(new URL(url).pathname).toBe(`/${bucket}/${key}`);
      expect(new URL(url).searchParams.get('X-Amz-Credential')?.split('/')[0]).toBe(credential);
      expect(await (await fetch(url)).text()).toBe(body);
    }
    expect(await getObjectText('absent')).toBeNull();
    expect((await fetch((await presignProjectSnapshotDownload('absent')).url)).status).toBe(404);
    calls.length = 0;
    await expect(getObjectText('blocked')).rejects.toThrow();
    await expect(headObject('blocked')).rejects.toThrow();
    await expect(presignProjectSnapshotDownload('blocked')).rejects.toThrow();
    expect(calls.every((call) => call.includes('/volume/'))).toBe(true);
  } finally {
    Object.assign(config, saved);
    __resetProjectSnapshotS3ClientForTests();
    server.stop(true);
  }
});
