/**
 * Integration test (real local DB, real routes, fake storage): file artifacts.
 * A real .pptx, .xlsx, .csv, .pdf or .docx in Files is an artifact of type
 * `file`, opened in the file viewer: it keeps its name, its kind is its
 * extension's, and a PDF copy beside a deck is a download, not the entry.
 *
 * Storage is faked at the volumes module; routes, grants and the DB are real.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { accountMembers, accounts, artifacts, projectMembers, projects } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import * as realVolumes from '../drives/volumes';
import { config } from '../config';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

/** The files the fake storage holds: path → bytes. */
const stored = new Map<string, Uint8Array>();
const dirs = new Set<string>();
/** The paths storage was asked to stat. */
const stats: string[] = [];

function remember(path: string, bytes: Uint8Array) {
  stored.set(path, bytes);
  for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) dirs.add(path.slice(0, at));
}

mock.module('../drives/volumes', () => ({
  ...realVolumes,
  driveStorageAvailable: () => true,
  openDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: null }),
  getDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: 'c0' }),
  writeVolumeFile: async (_v: string, path: string, body: Uint8Array) => {
    remember(path, body);
    return { path, size: body.byteLength };
  },
  writeVolumeFiles: async (_v: string, files: Array<{ path: string; bytes: Uint8Array }>) => {
    for (const f of files) remember(f.path, f.bytes);
    return { commit_id: 'c1' };
  },
  listVolumeFiles: async (_v: string, dir: string, recursive: boolean) => [...stored.entries()]
    .filter(([path]) => path.startsWith(`${dir}/`) && (recursive || !path.slice(dir.length + 1).includes('/')))
    .map(([path, bytes]) => ({ path, type: 'file', size: bytes.byteLength, mtime: 0 })),
  statVolumeFile: async (_v: string, path: string) => {
    stats.push(path);
    if (stored.has(path)) return { path, type: 'file', size: stored.get(path)!.byteLength, mtime: 0, version: 'v1' };
    if (dirs.has(path)) return { path, type: 'dir', size: 0, mtime: 0 };
    throw new realVolumes.DriveStorageError(404, 'not found');
  },
  readVolumeFile: async (_v: string, path: string) => {
    if (!stored.has(path)) throw new realVolumes.DriveStorageError(404, 'not found');
    return new Response(new Blob([stored.get(path)! as Uint8Array<ArrayBuffer>]));
  },
  listVolumeCommits: async () => [],
}));
(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';

const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const ALICE = crypto.randomUUID();
const metadata = { experimental: { drives: true, artifacts: true } };
const minted: string[] = [];
let key = '';
/** Alice's own folder in Files (the first publish lands in it): a member may read and write it. */
let home = '';
/** Synthetic bytes: the type check reads a file's magic number, nothing parses the rest here. */
const b64 = (text: string) => Buffer.from(text).toString('base64');
const ZIP = 'PK\u0003\u0004';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');

async function req(method: string, path: string, body?: unknown) {
  const res = await app.request(`/v1/workspaces/${PROJECT}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'artifact-file' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'File test', repoUrl: 'https://example.test/f.git', metadata });
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
    values (${ALICE}::uuid, ${`${ALICE.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  await insertIntoView(db, accountMembers, [{ userId: ALICE, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId: ACCOUNT, projectId: PROJECT, userId: ALICE, projectRole: 'member' as const }]);
  const token = await createAccountToken({ accountId: ACCOUNT, userId: ALICE, projectId: PROJECT, name: 'artifact-file', agentGrant: null as any });
  minted.push(token.tokenId);
  key = token.secretKey;
});

afterAll(async () => {
  for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  await db.execute(sql`delete from kortix.role_assignments where account_id = ${ACCOUNT}::uuid`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  await db.execute(sql`delete from auth.users where id = ${ALICE}::uuid`);
});

describe('file artifacts', () => {
  test('a deck with its PDF copy: type file, kind slides, the .pptx is the entry and the PDF a file beside it', async () => {
    const res = await req('POST', '/artifacts', {
      files: { 'Q3 board deck.pptx': { content_base64: b64(`${ZIP}deck`) }, 'Q3 board deck.pdf': { content_base64: b64('%PDF-1.7') } },
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ type: 'file', kind: 'slides', entry: 'Q3 board deck.pptx', title: 'Q3 board deck' });
    home = res.body.path.split('/Artifacts/')[0];
    expect(home).toMatch(/^\/Users\//);
    expect(res.body.version.files.map((f: { path: string }) => f.path).sort()).toEqual(['Q3 board deck.pdf', 'Q3 board deck.pptx']);
    expect(res.body.version.files.find((f: { path: string }) => f.path.endsWith('.pptx')).content_type).toBe('application/vnd.openxmlformats-officedocument.presentationml.presentation');
    // The bytes are stored as sent, under their own name.
    const path = [...stored.keys()].find((p) => p.endsWith('/Q3 board deck.pptx'))!;
    expect(new TextDecoder().decode(stored.get(path)!)).toBe(`${ZIP}deck`);
    const [row] = await db.select({ type: artifacts.type, kind: artifacts.kind }).from(artifacts).where(eq(artifacts.artifactId, res.body.artifact_id));
    expect(row).toEqual({ type: 'file', kind: null });
  });

  test('a spreadsheet, a CSV, a PDF and a Word file each show as their own kind; the list filters on type file', async () => {
    const kinds: Record<string, string> = {};
    for (const [name, content] of [['Budget 2027.xlsx', ZIP], ['pipeline.csv', 'a,b'], ['Contract.pdf', '%PDF-1.7'], ['Memo.docx', ZIP]] as const) {
      const res = await req('POST', '/artifacts', { title: `Synthetic ${name}`, files: { [name]: { content_base64: b64(content) } } });
      expect(res.status).toBe(201);
      kinds[name] = res.body.kind;
    }
    expect(kinds).toEqual({ 'Budget 2027.xlsx': 'sheet', 'pipeline.csv': 'sheet', 'Contract.pdf': 'pdf', 'Memo.docx': 'doc' });
    const list = await req('GET', '/artifacts?type=file');
    expect(list.status).toBe(200);
    expect(list.body.artifacts.length).toBe(5);
    expect(list.body.artifacts.every((a: { type: string }) => a.type === 'file')).toBe(true);
  });

  test('a kind that is not the file\'s own → 400 kind_mismatch; two decks with no entry → 400 ambiguous_entry; nothing is written', async () => {
    const before = stored.size;
    const sheetDeck = await req('POST', '/artifacts', { kind: 'sheet', files: { 'deck.pptx': { content_base64: b64(ZIP) } } });
    expect(sheetDeck.status).toBe(400);
    expect(sheetDeck.body.code).toBe('kind_mismatch');
    const two = await req('POST', '/artifacts', { files: { 'a.pptx': { content_base64: b64(ZIP) }, 'b.pptx': { content_base64: b64(ZIP) } } });
    expect(two.status).toBe(400);
    expect(two.body.code).toBe('ambiguous_entry');
    const named = await req('POST', '/artifacts', { entry: 'b.pptx', files: { 'a.pptx': { content_base64: b64(ZIP) }, 'b.pptx': { content_base64: b64(ZIP) } } });
    expect(named.status).toBe(201);
    expect(named.body.entry).toBe('b.pptx');
    expect(stored.size).toBe(before + 2);
    const image = await req('POST', '/artifacts', { files: { 'logo.png': { content_base64: PNG } } });
    expect(image.status).toBe(400);
    expect(image.body.code).toBe('missing_entry');
  });

  test('sharing a lone spreadsheet in Files makes a one-file artifact; a folder with a deck and its PDF opens the deck', async () => {
    remember(`${home}/Finance/Forecast.xlsx`, new TextEncoder().encode(`${ZIP}sheet`));
    const lone = await req('POST', '/artifacts/share', { path: `${home}/Finance/Forecast.xlsx` });
    expect(lone.status).toBe(201);
    expect(lone.body).toMatchObject({ type: 'file', kind: 'sheet', entry: 'Forecast.xlsx', title: 'Forecast', path: `${home}/Finance/Forecast.xlsx` });
    expect(lone.body.version.files.map((f: { path: string }) => f.path)).toEqual(['Forecast.xlsx']);

    remember(`${home}/Decks/Launch/Launch.pdf`, new TextEncoder().encode('%PDF-1.7'));
    remember(`${home}/Decks/Launch/Launch.pptx`, new TextEncoder().encode(`${ZIP}deck`));
    const folder = await req('POST', '/artifacts/share', { path: `${home}/Decks/Launch` });
    expect(folder.status).toBe(201);
    expect(folder.body).toMatchObject({ type: 'file', kind: 'slides', entry: 'Launch.pptx', path: `${home}/Decks/Launch` });

    remember(`${home}/Notes/todo.txt`, new TextEncoder().encode('x'));
    const none = await req('POST', '/artifacts/share', { path: `${home}/Notes` });
    expect(none.status).toBe(400);
    expect(none.body.code).toBe('missing_entry');
  });

  test('the page of a one-file artifact asks storage for its file once, and stays inside its statement budget', async () => {
    const path = `${home}/once.pdf`;
    remember(path, new TextEncoder().encode('%PDF-1.7'));
    const shared = await req('POST', '/artifacts/share', { path });
    expect(shared.status, JSON.stringify(shared.body)).toBe(201);
    const page = () => app.request(`/v1/workspaces/${PROJECT}/artifacts/${shared.body.artifact_id}`, { headers: { Authorization: `Bearer ${key}` } });
    await page();
    stats.length = 0;
    const res = await page();
    expect(await res.json()).toMatchObject({ entry_version: 'v1', can_edit: true, version: { files: [{ path: 'once.pdf', size: 8, revision: 'v1' }] } });
    expect(stats).toEqual([path]);
    const statements = Number(/\bdb;[^,]*desc="n=(\d+)/.exec(res.headers.get('server-timing') ?? '')?.[1]);
    expect(statements).toBeGreaterThan(0);
    // Measured on this fixture (2026-12-24): 30 before, 28 after.
    expect(statements).toBeLessThanOrEqual(28);
    // Its file gone from Files, the page answers as storage does.
    stored.delete(path);
    expect((await page()).status).toBe(404);
  });

  test('saving a new version of a one-file deck under another name writes over its entry', async () => {
    remember(`${home}/Decks/Pitch.pptx`, new TextEncoder().encode(`${ZIP}v1`));
    const shared = await req('POST', '/artifacts/share', { path: `${home}/Decks/Pitch.pptx` });
    expect(shared.status).toBe(201);
    const saved = await req('PUT', `/artifacts/${shared.body.artifact_id}`, { files: { 'Pitch v2.pptx': { content_base64: b64(`${ZIP}v2`) } } });
    expect(saved.status).toBe(200);
    expect(new TextDecoder().decode(stored.get(`${home}/Decks/Pitch.pptx`)!)).toBe(`${ZIP}v2`);
    expect(stored.has(`${home}/Decks/Pitch v2.pptx`)).toBe(false);
    const wrong = await req('PUT', `/artifacts/${shared.body.artifact_id}`, { files: { 'Pitch.pdf': { content_base64: b64('%PDF-1.7') } } });
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe('single_file');
    const text = await req('PUT', `/artifacts/${shared.body.artifact_id}`, { files: { 'index.md': { content: '# Not a deck' } } });
    expect(text.status).toBe(400);
    expect(text.body.code).toBe('single_file');
    expect(new TextDecoder().decode(stored.get(`${home}/Decks/Pitch.pptx`)!)).toBe(`${ZIP}v2`);
  });
});
