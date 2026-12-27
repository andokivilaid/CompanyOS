// Sharing in Files with `path_access` on (Drive-style Access Plan A6.1): a
// config path (`/Config` and everything in it) is shared with people, teams
// and agents, its access view names the role rule (`generalAccess`), every
// refusal a host branches on reads as one typed value, and a Files write the
// API holds as a suggestion (202) is never taken for a saved file.
import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { ApiError } from '../../http/api-client';
import { configureKortix } from '../../http/config';
import {
  DRIVE_ACCESS_REFUSAL_CODES,
  deleteDriveFile,
  driveAccessRefusal,
  driveLimitRefusal,
  driveListOnlyRefusal,
  driveWriteHeld,
  getFolderAccess,
  listDriveFolder,
  makeDriveFolder,
  moveDriveFile,
  readDriveFile,
  shareFolder,
  unshareFolder,
  uploadDriveFile,
  type DriveAccessRefusal,
  type FolderAccessView,
  type FolderGeneralAccess,
  type FolderGeneralAccessRow,
  type FolderGeneralLevel,
  type FolderGrant,
  type FolderListedAccess,
  type FolderShareInput,
} from './drives';
import { CONFIG_HOLD_REASON_CODES, type ConfigChangeHeld, type ConfigHoldReasonCode } from './config-versions';

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
let next: { status: number; body: string | null } = { status: 200, body: '{}' };
const respond = (status: number, body: unknown) => (next = { status, body: body === null ? null : JSON.stringify(body) });
const reported: unknown[] = [];
// Put the real fetch back: a later file in the same `bun test` process reads it
// at import (drives.test.ts opens a real socket with it).
const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  calls = [];
  reported.length = 0;
  respond(200, {});
  globalThis.fetch = mock(async (input: unknown, init: RequestInit = {}) => {
    const raw = init.body;
    calls.push({
      url: String(input instanceof Request ? input.url : input),
      method: init.method ?? 'GET',
      body: typeof raw === 'string' ? JSON.parse(raw) : raw,
    });
    return new Response(next.body, { status: next.status, headers: next.body === null ? {} : { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok', onError: (error) => reported.push(error) });
const D = '11111111-2222-4333-8444-555555555555';
const PERSON = '33333333-2222-4333-8444-555555555555';
const TEAM = '44444444-2222-4333-8444-555555555555';

/** The 202 body of a config write the API holds (`ConfigChangeHeldResult`). */
const HELD: ConfigChangeHeld = {
  status: 'held',
  held: true,
  change_request: { cr_id: 'cr-7', number: 7, url: 'https://kortix.example.test/review?id=cr:cr-7' },
  reason: { code: 'config_level_insufficient', text: 'Saving this change needs write on /Config/agents/writer.yaml. Its author has read there.' },
  message: 'Nothing was saved yet: a person must merge change request #7 to apply this change.',
};

const caught = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error);

// ─── The access view and the share call ─────────────────────────────────────

test('a config path lists its config grants and the role rule as general access', async () => {
  const wire = {
    path: '/Config/agents/writer.yaml',
    access: 'manage',
    grantable: true,
    grants: [
      { grantId: 'g1', path: '/Config/agents', inherited: true, system: true, principalType: 'agent', principalId: 'sa-1', label: 'writer', level: 'manage' },
      { grantId: 'g2', path: '/Config/agents/writer.yaml', inherited: false, system: false, principalType: 'user', principalId: PERSON, label: 'ana@example.test', level: 'read' },
      { grantId: 'g3', path: '/Config/agents/writer.yaml', inherited: false, system: false, principalType: 'group', principalId: TEAM, label: 'Synthetic team', level: 'write' },
    ],
    generalAccess: { action: 'project.agent.write', level: 'manage', others: 'read' },
  };
  respond(200, wire);
  const view: FolderAccessView = await getFolderAccess(D, '/Config/agents/writer.yaml');
  expect(calls.at(-1)!.url).toBe(`http://test.local/drives/${D}/access?path=%2FConfig%2Fagents%2Fwriter.yaml`);
  const general: FolderGeneralAccess | undefined = view.generalAccess;
  expect(general).toEqual({ action: 'project.agent.write', level: 'manage', others: 'read' });
  expect(view.grants.map((g) => g.principalType)).toEqual(['agent', 'user', 'group']);

  // A Files folder, or any path with `path_access` off: no general access, as before.
  respond(200, { path: '/Sales', access: 'manage', grantable: true, grants: [] });
  expect((await getFolderAccess(D, '/Sales')).generalAccess).toBeUndefined();
});

test('general access says what everyone else gets: none in /Config/skills and the rest of /Config for a plain member, read in /Config/agents', async () => {
  const skills: FolderGeneralAccess = { action: 'project.skill.write', level: 'write', others: 'none' };
  respond(200, { path: '/Config/skills/triage', access: 'none', grantable: true, grants: [], generalAccess: skills });
  const view = await getFolderAccess(D, '/Config/skills/triage');
  expect(view.generalAccess?.others).toBe('none');
  const others: FolderGeneralAccess['others'][] = ['read', 'none'];
  expect(others).toContain(view.generalAccess!.others);
});

test('a grant Kortix derives (the caller’s /Project level, which follows repository access) has grantId null: only a grant with an id is unshared', async () => {
  respond(200, {
    path: '/Project',
    access: 'read',
    grantable: false,
    grants: [
      { grantId: null, path: '/Project', inherited: false, system: true, principalType: 'user', principalId: PERSON, label: 'ana@example.test', level: 'read' },
      { grantId: 'g-stored', path: '/Project', inherited: false, system: false, principalType: 'agent', principalId: 'sa-1', label: 'helper', level: 'write' },
    ],
  });
  const view = await getFolderAccess(D, '/Project');
  const ids: Array<FolderGrant['grantId']> = view.grants.map((g) => g.grantId);
  expect(ids).toEqual([null, 'g-stored']);
  // @ts-expect-error a grant may have no id: check it before passing it to `unshareFolder`.
  const unchecked: string = view.grants[0]!.grantId;
  expect(unchecked).toBeNull();
  respond(204, null);
  for (const g of view.grants) if (g.grantId !== null) await unshareFolder(D, g.grantId);
  expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual([`http://test.local/drives/${D}/access/g-stored`]);
});

test('a config path is shared with a person, a team or an agent: the body names the principal as the API takes it', async () => {
  respond(200, { grantId: 'g-new' });
  for (const [principalType, principalId] of [['user', PERSON], ['group', TEAM], ['agent', 'drafter']] as const) {
    expect(await shareFolder(D, { path: '/Config/agents/writer.yaml', principalType, principalId, level: 'write' })).toEqual({ grantId: 'g-new' });
    expect(calls.at(-1)).toEqual({
      url: `http://test.local/drives/${D}/access`,
      method: 'PUT',
      body: { path: '/Config/agents/writer.yaml', principalType, principalId, level: 'write' },
    });
  }
});

test('a config path with stored general access lists its general rows: everyone in the workspace, and a role on an area folder (A2.12)', async () => {
  const ROLE = '55555555-2222-4333-8444-555555555555';
  const wire = {
    path: '/Config/agents/writer.yaml',
    access: 'read',
    grantable: true,
    grants: [],
    generalAccess: { action: 'project.agent.write', level: 'manage', others: 'read' },
    general: [
      { grantId: 'r1', path: '/Config/agents', inherited: true, principalType: 'workspace', principalId: null, label: 'Everyone in the workspace', level: 'read', source: 'seed' },
      { grantId: 'r2', path: '/Config/agents', inherited: true, principalType: 'role', principalId: ROLE, label: 'Manager', level: 'manage', source: 'manual' },
    ],
  };
  respond(200, wire);
  const view: FolderAccessView = await getFolderAccess(D, '/Config/agents/writer.yaml');
  const rows: FolderGeneralAccessRow[] | undefined = view.general;
  expect(rows).toEqual(wire.general as FolderGeneralAccessRow[]);
  // The workspace row names no principal; a role row names the role.
  const ids: Array<FolderGeneralAccessRow['principalId']> = rows!.map((r) => r.principalId);
  expect(ids).toEqual([null, ROLE]);
  const types: Array<FolderGeneralAccessRow['principalType']> = rows!.map((r) => r.principalType);
  expect(types).toEqual(['workspace', 'role']);
  // The deprecated role-rule summary still reads as before.
  expect(view.generalAccess).toEqual({ action: 'project.agent.write', level: 'manage', others: 'read' });
  // A general row is removed as a grant is: by its id.
  respond(204, null);
  await unshareFolder(D, rows![1]!.grantId);
  expect(calls.at(-1)).toMatchObject({ url: `http://test.local/drives/${D}/access/r2`, method: 'DELETE' });

  // An API before stored general access, or a workspace that stores none yet: no `general`.
  respond(200, { path: '/Config/agents', access: 'manage', grantable: true, grants: [], generalAccess: { action: 'project.agent.write', level: 'manage', others: 'read' } });
  expect((await getFolderAccess(D, '/Config/agents')).general).toBeUndefined();
});

test('general access is set for the workspace (no principal id) or for a role (its id): the body names the audience as the API takes it', async () => {
  const ROLE = '55555555-2222-4333-8444-555555555555';
  respond(200, { grantId: 'g-general' });
  const workspace: FolderShareInput = { path: '/Config/agents', principalType: 'workspace', level: 'write' };
  expect(await shareFolder(D, workspace)).toEqual({ grantId: 'g-general' });
  expect(calls.at(-1)).toEqual({ url: `http://test.local/drives/${D}/access`, method: 'PUT', body: { path: '/Config/agents', principalType: 'workspace', level: 'write' } });
  const role: FolderShareInput = { path: '/Config/skills', principalType: 'role', principalId: ROLE, level: 'read' };
  expect(await shareFolder(D, role)).toEqual({ grantId: 'g-general' });
  expect(calls.at(-1)!.body).toEqual({ path: '/Config/skills', principalType: 'role', principalId: ROLE, level: 'read' });
});

// ─── Typed refusals ─────────────────────────────────────────────────────────

test('every sharing and config tree refusal reads as one typed value', async () => {
  const cases: Array<{ call: () => Promise<unknown>; status: number; body: Record<string, unknown>; expected: DriveAccessRefusal }> = [
    {
      // General access before the workspace stores it (A2.12): the API's code.
      call: () => shareFolder(D, { path: '/Config/agents', principalType: 'workspace', level: 'write' }),
      status: 409,
      body: { error: true, message: 'General access is not stored for this workspace yet.', status: 409, code: 'general_access_not_stored' },
      expected: { code: 'general_access_not_stored', status: 409, message: 'General access is not stored for this workspace yet.' },
    },
    {
      // A role's general access below a top folder (A2.12): the API's code.
      call: () => shareFolder(D, { path: '/Config/agents/writer.yaml', principalType: 'role', principalId: TEAM, level: 'write' }),
      status: 400,
      body: { error: true, message: "A role's general access is set on /Config/agents, /Config/skills, /Config or an entry directly in /Config only.", status: 400, code: 'general_role_top_folder_only' },
      expected: { code: 'general_role_top_folder_only', status: 400, message: "A role's general access is set on /Config/agents, /Config/skills, /Config or an entry directly in /Config only." },
    },
    {
      // Sharing, stopping a share, or moving or deleting a shared folder below manage: the API's code.
      call: () => shareFolder(D, { path: '/Config/agents/writer.yaml', principalType: 'user', principalId: PERSON, level: 'read' }),
      status: 403,
      body: { error: true, message: 'You cannot change who has access to this path', status: 403, code: 'share_needs_manage' },
      expected: { code: 'share_needs_manage', status: 403, message: 'You cannot change who has access to this path' },
    },
    {
      // A write below write: the API's code (from 2026-12-11).
      call: () => moveDriveFile(D, '/Sales/a.md', '/Sales/b.md'),
      status: 403,
      body: { error: true, message: 'You can only view this folder', status: 403, code: 'level_insufficient' },
      expected: { code: 'level_insufficient', status: 403, message: 'You can only view this folder' },
    },
    {
      // An API before share_needs_manage names no code for it; nor one before 2026-12-11 for a write below write: the SDK names it.
      call: () => unshareFolder(D, 'g-1'),
      status: 403,
      body: { error: true, message: 'You cannot change who has access to this folder', status: 403 },
      expected: { code: 'level_insufficient', status: 403, message: 'You cannot change who has access to this folder' },
    },
    {
      // A person or a team anywhere while `path_access` is off: the validation 400 on principalType.
      call: () => shareFolder(D, { path: '/Sales', principalType: 'group', principalId: TEAM, level: 'read' }),
      status: 400,
      body: {
        error: true,
        message: 'Validation failed',
        status: 400,
        issues: [{ code: 'invalid_value', values: ['agent'], path: ['principalType'], message: 'Invalid input: expected "agent"' }],
      },
      expected: { code: 'principal_not_accepted', status: 400, message: 'Validation failed' },
    },
    {
      call: () => shareFolder(D, { path: '/Config/agents/writer.yaml', principalType: 'user', principalId: PERSON, level: 'read' }),
      status: 403,
      body: { error: true, message: 'A session cannot change who has access to a folder.', status: 403, code: 'session_cannot_share' },
      expected: { code: 'session_cannot_share', status: 403, message: 'A session cannot change who has access to a folder.' },
    },
    {
      call: () => shareFolder(D, { path: '/Config', principalType: 'user', principalId: PERSON, level: 'read' }),
      status: 403,
      body: { error: true, message: "This key's scope does not hold project.file.write", status: 403, code: 'key_scope_insufficient' },
      expected: { code: 'key_scope_insufficient', status: 403, message: "This key's scope does not hold project.file.write" },
    },
    {
      call: () => shareFolder(D, { path: '/Config/agents/writer.yaml', principalType: 'user', principalId: PERSON, level: 'read' }),
      status: 400,
      body: { error: true, message: 'This person has no access to this workspace.', status: 400, code: 'grantee_not_in_workspace' },
      expected: { code: 'grantee_not_in_workspace', status: 400, message: 'This person has no access to this workspace.' },
    },
    {
      call: () => shareFolder(D, { path: '/Config/agents/writer.md', principalType: 'user', principalId: PERSON, level: 'read' }),
      status: 400,
      body: { error: true, message: 'Access to /Config/agents/writer.md follows /Config/agents/writer.yaml: share that instead.', status: 400, code: 'config_path_follows_agent' },
      expected: { code: 'config_path_follows_agent', status: 400, message: 'Access to /Config/agents/writer.md follows /Config/agents/writer.yaml: share that instead.' },
    },
    {
      call: () => shareFolder(D, { path: '/Project/docs', principalType: 'agent', principalId: 'writer', level: 'write' }),
      status: 400,
      body: { error: true, message: 'Kortix manages who reaches /Project.', status: 400, code: 'project_folder_not_shareable' },
      expected: { code: 'project_folder_not_shareable', status: 400, message: 'Kortix manages who reaches /Project.' },
    },
    {
      // A person or a team in /Project while `path_access` is on: its people's access is their repository access.
      call: () => shareFolder(D, { path: '/Project/docs', principalType: 'user', principalId: PERSON, level: 'write' }),
      status: 409,
      body: { error: true, message: '/Project follows repository access.', status: 409, code: 'project_folder_follows_repository' },
      expected: { code: 'project_folder_follows_repository', status: 409, message: '/Project follows repository access.' },
    },
    {
      call: () => unshareFolder(D, 'g1'),
      status: 409,
      body: { error: true, message: "Change the agent's access to read instead.", status: 409, code: 'agent_view_follows_release' },
      expected: { code: 'agent_view_follows_release', status: 409, message: "Change the agent's access to read instead." },
    },
    {
      call: () => makeDriveFolder(D, '/config'),
      status: 409,
      body: { error: true, message: '/config is the config tree.', status: 409, code: 'files_reserved_name_taken', folders: ['/config'] },
      expected: { code: 'files_reserved_name_taken', status: 409, folders: ['/config'], message: '/config is the config tree.' },
    },
    {
      call: () => moveDriveFile(D, '/Config/notes.md', '/Sales/notes.md'),
      status: 409,
      body: { error: true, message: 'Copy the file instead.', status: 409, code: 'files_move_crosses_config' },
      expected: { code: 'files_move_crosses_config', status: 409, message: 'Copy the file instead.' },
    },
    {
      call: () => moveDriveFile(D, '/Sales/notes.md', '/Project/notes.md'),
      status: 409,
      body: { error: true, message: 'A move or a delete of this folder is running. Try again in a moment.', status: 409, code: 'folder_busy' },
      expected: { code: 'folder_busy', status: 409, message: 'A move or a delete of this folder is running. Try again in a moment.' },
    },
    {
      call: () => makeDriveFolder(D, '/Config/new'),
      status: 400,
      body: { error: true, message: 'A config folder holds config files.', status: 400, code: 'config_tree_folder_needs_file' },
      expected: { code: 'config_tree_folder_needs_file', status: 400, message: 'A config folder holds config files.' },
    },
  ];
  for (const c of cases) {
    respond(c.status, c.body);
    const error = await caught(c.call());
    expect(error).toBeInstanceOf(ApiError);
    expect(driveAccessRefusal(error)).toEqual(c.expected);
  }
  // A refusal of sharing leaves the outcome to the caller: nothing reaches the app-wide handler.
  expect(reported).toEqual([]);
});

test('the refusal codes are exactly the listed ones; any other error is not an access refusal', async () => {
  expect([...DRIVE_ACCESS_REFUSAL_CODES].sort() as string[]).toEqual(
    [
      'agent_view_follows_release',
      'config_path_follows_agent',
      'config_tree_block_upload',
      'config_tree_folder_needs_file',
      'files_move_crosses_config',
      'files_reserved_name_taken',
      'folder_busy',
      'general_access_not_stored',
      'general_role_top_folder_only',
      'grantee_not_in_workspace',
      'key_scope_insufficient',
      'level_insufficient',
      'principal_not_accepted',
      'project_folder_follows_repository',
      'project_folder_not_shareable',
      'session_cannot_share',
      'share_needs_manage',
    ].sort(),
  );
  // A limit refusal is a limit refusal, not an access one.
  respond(403, { error: true, message: 'full', status: 403, code: 'storage_limit_exceeded', limit: 'project_bytes', max: 1, used: 1, requested: 2 });
  const limit = await caught(uploadDriveFile(D, '/Sales/a.txt', new Blob(['x'])));
  expect(driveAccessRefusal(limit)).toBeNull();
  expect(driveLimitRefusal(limit)?.code).toBe('storage_limit_exceeded');
  // A 400 validation of another field is no principal refusal.
  expect(
    driveAccessRefusal(new ApiError('Validation failed', { status: 400, code: '400', details: { issues: [{ path: ['level'], message: 'Invalid' }] } })),
  ).toBeNull();
  expect(driveAccessRefusal(new ApiError('Not found', { status: 404, code: '404' }))).toBeNull();
  expect(driveAccessRefusal(new ApiError('changed', { status: 409, code: 'file_changed' }))).toBeNull();
  expect(driveAccessRefusal(new Error('x'))).toBeNull();
  expect(driveAccessRefusal(null)).toBeNull();
});

// ─── A held write is a suggestion, never a saved file ───────────────────────

test('a config file save the API holds (202) throws: the held answer reads back, and it was sent once', async () => {
  respond(202, HELD);
  const error = await caught(uploadDriveFile(D, '/Config/agents/writer.yaml', new Blob(['agents: {}\n'])));
  expect(error).toBeInstanceOf(ApiError);
  expect(error).toMatchObject({ status: 202, code: 'drive_write_held', message: HELD.message });
  expect(driveWriteHeld(error)).toEqual(HELD);
  expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
  // A held change is an answer, not a failure: the app-wide handler hears nothing.
  expect(reported).toEqual([]);
  // A held answer is no access or limit refusal.
  expect(driveAccessRefusal(error)).toBeNull();
  expect(driveLimitRefusal(error)).toBeNull();
});

test('a held move and a held delete throw the same held answer; a delete still in line with sessions (202 pendingSessions) does not', async () => {
  respond(202, HELD);
  expect(driveWriteHeld(await caught(moveDriveFile(D, '/Config/a.md', '/Config/b.md')))).toEqual(HELD);
  respond(202, HELD);
  expect(driveWriteHeld(await caught(deleteDriveFile(D, '/Config/skills/triage', { recursive: true })))).toEqual(HELD);

  respond(202, { pendingSessions: 2 });
  expect(await deleteDriveFile(D, '/Sales/old')).toBeUndefined();
  respond(200, { from: '/Sales/a', to: '/Sales/b' });
  expect(await moveDriveFile(D, '/Sales/a', '/Sales/b')).toEqual({ from: '/Sales/a', to: '/Sales/b' });
  next = { status: 204, body: null };
  expect(await deleteDriveFile(D, '/Sales/b')).toBeUndefined();
  expect(reported).toEqual([]);
});

test('a save with progress (XMLHttpRequest) the API holds throws the same held answer', async () => {
  (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = class {
    upload = { onprogress: null };
    onload: (() => void) | null = null;
    onerror = null;
    onabort = null;
    status = 0;
    responseText = '';
    open() {}
    setRequestHeader() {}
    send() {
      queueMicrotask(() => {
        this.status = 202;
        this.responseText = JSON.stringify(HELD);
        this.onload?.();
      });
    }
    abort() {}
  };
  const error = await caught(uploadDriveFile(D, '/Config/notes.md', new Blob(['x']), { onProgress: () => undefined }));
  expect(driveWriteHeld(error)).toEqual(HELD);
});

afterEach(() => {
  delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
});

test('only a held answer reads as held: an older held body without its reason does, any other error does not', () => {
  const { reason: _reason, ...older } = HELD;
  expect(driveWriteHeld(new ApiError(older.message, { status: 202, code: 'drive_write_held', details: older }))).toEqual(older);
  expect(driveWriteHeld(new ApiError('x', { status: 202, code: 'drive_write_held', details: { held: true } }))).toBeNull();
  expect(driveWriteHeld(new ApiError('x', { status: 409, code: 'file_changed' }))).toBeNull();
  expect(driveWriteHeld(new Error('x'))).toBeNull();
  expect(driveWriteHeld(undefined)).toBeNull();
});

test('an AD37 hold (a removal of what another principal holds a grant on) reads with its own reason code', async () => {
  const ad37: ConfigChangeHeld = {
    ...HELD,
    reason: {
      code: 'removal_needs_manage',
      text: 'Saving this change needs manage on /Config/skills/extra. Its author has write there. The change removes what another person, team or agent holds a grant on: that needs manage there (AD37).',
    },
  };
  respond(202, ad37);
  const held = driveWriteHeld(await caught(deleteDriveFile(D, '/Config/skills/extra', { recursive: true })));
  const code: ConfigHoldReasonCode | undefined = held?.reason?.code;
  expect(code).toBe('removal_needs_manage');
  expect(CONFIG_HOLD_REASON_CODES).toContain('removal_needs_manage');
});

test('an AD39 hold (a skill added to an agent that the writer does not read) reads with its own reason code', async () => {
  const ad39: ConfigChangeHeld = {
    ...HELD,
    reason: {
      code: 'skill_not_readable',
      text: 'Saving this change needs read on /Config/skills/vault. Its author has no access there. The change adds skill "vault" to agent "writer".',
    },
  };
  respond(202, ad39);
  const held = driveWriteHeld(await caught(uploadDriveFile(D, '/Config/agents/writer.yaml', new Blob(['agents: {}\n']))));
  const code: ConfigHoldReasonCode | undefined = held?.reason?.code;
  expect(code).toBe('skill_not_readable');
  expect(CONFIG_HOLD_REASON_CODES).toContain('skill_not_readable');
});

// Decision AD82: "Can list" (`list`) shows a name and opens nothing; it is general access only.
test('a listing names an item at "Can list", and the general access row and the share carry it', async () => {
  respond(200, { access: 'list', entries: [{ path: '/Sales/plan.md', name: 'plan.md', type: 'file', size: 0, mtime: 0, access: 'list' }] });
  const folder = await listDriveFolder(D, '/Sales');
  const listed: FolderListedAccess = folder.entries[0]!.access;
  expect(listed).toBe('list');
  expect(folder.access).toBe('list');

  respond(200, { grantId: 'g-list' });
  const level: FolderGeneralLevel = 'list';
  await shareFolder(D, { path: '/Sales', principalType: 'workspace', level });
  expect(calls.at(-1)!.body).toEqual({ path: '/Sales', principalType: 'workspace', level: 'list' });

  const row: FolderGeneralAccessRow = { grantId: 'g-list', path: '/Sales', inherited: false, principalType: 'workspace', principalId: null, label: 'Everyone in the workspace', level: 'list', source: 'seed' };
  expect(row.level).toBe('list');
});

test('opening an item at "Can list" is a typed refusal that carries the access request to send', async () => {
  const request_access = { resource_type: 'folder', resource_id: `${D}:/Sales/plan.md`, level: 'read' };
  respond(403, { error: true, message: 'You can see /Sales/plan.md in the list but not open it.', status: 403, code: 'list_only', request_access, ask: 'kortix access ask …' });
  const err = await getFolderAccess(D, '/Sales/plan.md').catch((e: unknown) => e);
  const refusal = driveListOnlyRefusal(err);
  expect(refusal?.requestAccess).toEqual({ resourceType: 'folder', resourceId: `${D}:/Sales/plan.md`, level: 'read' });
  expect(refusal?.ask).toBe('kortix access ask …');
  // Not a sharing refusal: the code list a host maps exhaustively stays as it was.
  expect(driveAccessRefusal(err)).toBeNull();
  expect(driveListOnlyRefusal(new ApiError('Not found', { status: 404, code: '404' }))).toBeNull();
});

test('a file read at "Can list" keeps the refusal, so the viewer offers the access request', async () => {
  const request_access = { resource_type: 'folder', resource_id: `${D}:/Sales/plan.md`, level: 'read' };
  respond(403, { error: true, message: 'You can see /Sales/plan.md in the list but not open it.', status: 403, code: 'list_only', request_access, ask: 'kortix access ask …' });
  const err = await caught(readDriveFile(D, '/Sales/plan.md'));
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).status).toBe(403);
  expect((err as ApiError).message).toBe('You can see /Sales/plan.md in the list but not open it.');
  expect(driveListOnlyRefusal(err)?.requestAccess).toEqual({ resourceType: 'folder', resourceId: `${D}:/Sales/plan.md`, level: 'read' });
});
