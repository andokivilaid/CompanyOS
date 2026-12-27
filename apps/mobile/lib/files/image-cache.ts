import type { ImageProps, ImageTransition } from 'expo-image';

/** A short fade for an image that arrives from the network. A cache hit shows at once. */
export const IMAGE_FADE: ImageTransition = { duration: 150, skipOnCacheHit: 'all' };

/**
 * The expo-image cache policy for a source. expo-image caches by URL and
 * ignores HTTP cache headers. A sandbox file read carries an Authorization
 * header, the daemon serves it `no-store`, and an agent can rewrite the file
 * at the same path: it is not cached (React Native's loader did not cache it
 * either), unless the source names a content key (`cacheKey`, the file's
 * sha256), which always means the same bytes. Every other source (a public
 * URL, a local file) is cached in memory and on disk.
 */
export function imageCachePolicy(source: unknown): NonNullable<ImageProps['cachePolicy']> {
  const { headers, cacheKey } = (source ?? {}) as { headers?: unknown; cacheKey?: unknown };
  return headers && !cacheKey ? 'none' : 'memory-disk';
}

/** `source` with its sha256 as the cache key, when known. The same object when not. */
export function withContentKey<T extends { uri: string }>(source: T, sha256: string | undefined): T & { cacheKey?: string } {
  return sha256 ? { ...source, cacheKey: sha256 } : source;
}
