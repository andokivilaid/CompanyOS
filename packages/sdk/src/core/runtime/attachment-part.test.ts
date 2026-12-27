import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { configureKortix } from '../http/config';

import { ATTACHMENT_PART_REF_PREFIX, fetchAttachmentPart, isAttachmentPartRef } from './attachment-part';

/**
 * A part reference is a DAEMON path. It starts with `/` like a workspace path
 * does, so every resolver has to recognise it BEFORE a workspace-path branch
 * claims it and asks the file API for a file that does not exist.
 */
describe('isAttachmentPartRef', () => {
  test('recognises the daemon part path', () => {
    expect(isAttachmentPartRef(`${ATTACHMENT_PART_REF_PREFIX}ses_1/msg_1/prt_1`)).toBe(true);
  });

  test('a workspace path, a data url, a remote url and non-strings are not refs', () => {
    expect(isAttachmentPartRef('/workspace/uploads/a.png')).toBe(false);
    expect(isAttachmentPartRef('data:image/png;base64,AAAA')).toBe(false);
    expect(isAttachmentPartRef('https://files.example.test/a.png')).toBe(false);
    expect(isAttachmentPartRef('')).toBe(false);
    expect(isAttachmentPartRef(null)).toBe(false);
    expect(isAttachmentPartRef(42)).toBe(false);
  });
});

/**
 * A side panel reads the parts of ANOTHER session than the active one: it
 * passes that session's own runtime base. Never the globally active runtime.
 */
describe('fetchAttachmentPart with an explicit runtime base', () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    configureKortix({ backendUrl: 'https://api.example.test/v1', getToken: async () => 'synthetic-token' });
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test('reads the part from the given base and passes the abort signal', async () => {
    const seen: Array<{ url: string; signal: AbortSignal | null | undefined }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input instanceof Request ? input.url : input), signal: init?.signal });
      return new Response('bytes', { headers: { 'content-type': 'image/png' } });
    }) as typeof fetch;
    const controller = new AbortController();

    const blob = await fetchAttachmentPart(`${ATTACHMENT_PART_REF_PREFIX}ses_1/msg_1/prt_1`, {
      baseUrl: 'https://api.example.test/v1/p/box-1/8000',
      signal: controller.signal,
    });

    expect(await blob.text()).toBe('bytes');
    expect(seen.map((s) => s.url)).toEqual(['https://api.example.test/v1/p/box-1/8000/kortix/part/ses_1/msg_1/prt_1']);
    // The transport composes the caller's signal with its deadline: aborting the caller aborts the read.
    expect(seen[0]?.signal?.aborted).toBe(false);
    controller.abort();
    expect(seen[0]?.signal?.aborted).toBe(true);
  });

  test('a base with trailing slashes, even a long run of them, reads the same part URL', async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input instanceof Request ? input.url : input));
      return new Response('bytes');
    }) as typeof fetch;
    const ref = `${ATTACHMENT_PART_REF_PREFIX}ses_1/msg_1/prt_1`;
    await fetchAttachmentPart(ref, { baseUrl: 'https://api.example.test/v1/p/box-1/8000/' });
    const started = performance.now();
    await fetchAttachmentPart(ref, { baseUrl: `https://api.example.test/v1/p/box-1/8000${'/'.repeat(100_000)}` });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(seen).toEqual([
      'https://api.example.test/v1/p/box-1/8000/kortix/part/ses_1/msg_1/prt_1',
      'https://api.example.test/v1/p/box-1/8000/kortix/part/ses_1/msg_1/prt_1',
    ]);
  });

  test('a reference that leaves the part endpoint is refused before any request', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response('x');
    }) as unknown as typeof fetch;

    await expect(
      fetchAttachmentPart(`${ATTACHMENT_PART_REF_PREFIX}../../files/secret`, { baseUrl: 'https://api.example.test/v1/p/box-1/8000' }),
    ).rejects.toThrow('not an attachment part reference');
    expect(calls).toBe(0);
  });

  test('a non-200 answer throws with its status', async () => {
    globalThis.fetch = (async () => new Response('gone', { status: 404 })) as unknown as typeof fetch;
    await expect(
      fetchAttachmentPart(`${ATTACHMENT_PART_REF_PREFIX}ses_1/msg_1/prt_1`, { baseUrl: 'https://api.example.test/v1/p/box-1/8000' }),
    ).rejects.toThrow('attachment part fetch failed: 404');
  });
});
