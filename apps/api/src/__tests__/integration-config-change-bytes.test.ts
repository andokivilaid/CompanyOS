/**
 * Integration test (the app over HTTP, real Postgres, Platinum faked at
 * `fetch`): `POST /config/changes` with a file's bytes (`content_base64`) and
 * mode, which a workspace with `config_one_tree` takes (One Tree Plan P2: an
 * app's folder holds images and scripts, and a session saves them as git did).
 * Without the flag a change stays text. Synthetic names and files only.
 */
import { describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { projects } from '@kortix/db';
import { db } from '../shared/db';
import { V3, configVersionsHttpSuite } from './helpers/config-versions-http';

const { fake, workspace } = configVersionsHttpSuite('integration-config-change-bytes');
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0xc3, 0x28]);
const b64 = (bytes: Uint8Array | string) => Buffer.from(bytes).toString('base64');

async function oneTree(on = true) {
  const w = await workspace();
  if (on) await db.update(projects).set({ metadata: { experimental: { config_volume: true, path_access: true, config_one_tree: true } } }).where(eq(projects.projectId, w.projectId));
  const bytesAtHead = (path: string) => {
    const at = fake.volumes.get(w.volumeId)!.get(w.head())!.get(path);
    return at === undefined ? null : Buffer.from(at);
  };
  const modeAtHead = (path: string) => fake.modesAt.get(w.head())?.get(path) ?? null;
  const save = (files: unknown[], base = V3) => w.call('OWNER', 'POST', '/config/changes', { files, removes: [], base, message: 'synthetic' });
  return { ...w, bytesAtHead, modeAtHead, save };
}

describe('config_one_tree on', () => {
  test('an image saves byte for byte, and a script with its execute bit', async () => {
    const w = await oneTree();
    const r = await w.save([
      { path: 'apps/site/logo.png', content_base64: b64(PNG) },
      { path: 'apps/site/run.sh', content: '#!/bin/sh\n', mode: '100755' },
    ]);
    expect([r.status, r.body.status]).toEqual([200, 'applied']);
    expect(w.bytesAtHead('apps/site/logo.png')).toEqual(Buffer.from(PNG));
    expect([w.modeAtHead('apps/site/run.sh'), w.modeAtHead('apps/site/logo.png')]).toEqual([0o755, 0o644]);
  });

  test('a mode alone is a change; without one the file keeps its mode', async () => {
    const w = await oneTree();
    const file = { path: 'apps/site/run.sh', content: '#!/bin/sh\n' };
    await w.save([file]);
    const first = w.head();
    const r = await w.save([{ ...file, mode: '100755' }], first);
    expect(r.status).toBe(200);
    expect(w.head()).not.toBe(first);
    expect(w.modeAtHead(file.path)).toBe(0o755);
    await w.save([{ path: file.path, content: '#!/bin/sh\necho\n' }], w.head());
    expect(w.modeAtHead(file.path)).toBe(0o755);
  });

  test('bytes that are not text are refused in a file config reads as text: 422 naming it, nothing saved', async () => {
    const w = await oneTree();
    for (const path of ['kortix.yaml', 'agents/editor.md', 'apps/site/data.json']) {
      const r = await w.save([{ path, content_base64: b64(PNG) }]);
      expect([path, r.status, r.body.code, r.body.paths]).toEqual([path, 422, 'config_file_not_text', [path]]);
    }
    expect(w.head()).toBe(V3);
  });

  test('a secret in base64 text is found, as in text', async () => {
    const w = await oneTree();
    const text = `KEY = "${['AKIA', 'QWERTYUIOPASDFGH'].join('')}"\n`;
    const plain = await w.save([{ path: 'scripts/a.py', content: text }]);
    const encoded = await w.save([{ path: 'scripts/a.py', content_base64: b64(text) }]);
    expect(plain.body.code).toBe('config_secret_detected');
    expect([encoded.status, encoded.body.code]).toEqual([plain.status, plain.body.code]);
  });

  test('both forms, neither, or bytes that are no base64: 400, nothing saved', async () => {
    const w = await oneTree();
    for (const file of [{ path: 'a.txt', content: 'x', content_base64: 'eA==' }, { path: 'a.txt' }, { path: 'a.txt', content_base64: 'e*A=' }]) {
      expect((await w.save([file])).status).toBe(400);
    }
    expect(w.head()).toBe(V3);
  });

  test('the bound of one file counts the bytes, not their base64', async () => {
    const w = await oneTree();
    const r = await w.save([{ path: 'apps/site/big.bin', content_base64: b64(new Uint8Array(5 * 1024 * 1024 + 1).fill(255)) }]);
    expect([r.status, r.body.code]).toEqual([400, 'config_file_too_large']);
    expect((await w.save([{ path: 'apps/site/big.bin', content_base64: b64(new Uint8Array(5 * 1024 * 1024).fill(255)) }])).status).toBe(200);
  });
});

test('config_one_tree off: bytes are refused with 422 config_file_not_text, and a mode is ignored as before', async () => {
  const w = await oneTree(false);
  const r = await w.save([{ path: 'skills/notes/logo.png', content_base64: b64(PNG) }]);
  expect([r.status, r.body.code, r.body.paths]).toEqual([422, 'config_file_not_text', ['skills/notes/logo.png']]);
  expect((await w.save([{ path: 'skills/notes/run.sh', content: '#!/bin/sh\n', mode: '100755' }])).status).toBe(200);
  expect(w.modeAtHead('skills/notes/run.sh')).toBe(0o644);
});
