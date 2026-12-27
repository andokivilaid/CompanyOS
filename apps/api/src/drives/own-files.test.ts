// Which of a person's own files a session sees (Drive-style Access Plan A5.5,
// AD24): the stored scope, the narrowed Files grants, the split of picks into
// mounts and copies, and what a box may reach through its copies.
import { describe, expect, test } from 'bun:test';
import type { FolderGrant } from './folders';
import { folderAccess } from './folders';
import {
  copyAllows,
  copyListed,
  copyShowsDir,
  fileScopeMetadata,
  goalScopeFolder,
  narrowOwnFolderGrants,
  normalizeFileScope,
  recordedDriveCopies,
  sessionFileScope,
  sessionGoalFolder,
  splitOwnPicks,
  withGoalFolder,
  withOwnMemory,
  withinScope,
  withoutAgentViewScope,
  type RecordedDriveCopies,
} from './own-files';
import { renderDriveNotes, type SessionDriveView } from './service';

const OWN = '/Users/ana';
const grants: FolderGrant[] = [
  { path: OWN, level: 'manage', principalType: 'user', principalId: 'ana', source: 'system' },
  { path: `${OWN}/Shared`, level: 'read', principalType: 'agent', principalId: 'sa', source: 'manual' },
  { path: '/Company', level: 'write', principalType: 'agent', principalId: 'sa', source: 'system' },
];
const subject = { userId: 'ana', agentIds: new Set(['sa']), groupIds: new Set<string>(), projectFolderMade: false };

describe('the stored scope', () => {
  test('paths are made relative to the folder, deduplicated and sorted; a path outside it is refused', () => {
    expect(normalizeFileScope(['notes/', '/plan.md', 'notes', 'a/b.md'])).toEqual({ paths: ['a/b.md', 'notes', 'plan.md'] });
    expect(normalizeFileScope(['a/./b.md'])).toEqual({ invalid: 'a/./b.md' });
    expect(normalizeFileScope([])).toEqual({ paths: [] });
    expect(normalizeFileScope(['../bob/secret.md'])).toEqual({ invalid: '../bob/secret.md' });
    expect(normalizeFileScope(['/'])).toEqual({ invalid: '/' });
  });

  test('read back from session metadata: absent is the whole folder, an empty list is none, a bad entry never widens', () => {
    expect(sessionFileScope({})).toBeNull();
    expect(sessionFileScope({ file_scope: fileScopeMetadata([], 'session') })).toEqual([]);
    expect(sessionFileScope({ file_scope: { paths: ['b.md', 'a.md', 7, '../x'], from: 'default' } })).toEqual(['a.md', 'b.md']);
    expect(sessionFileScope({ file_scope: 'all' })).toBeNull();
  });

  test("AD84: My Kortix drops only the rule's agent-view scope; a chosen scope stays", () => {
    const rule: Record<string, unknown> = { file_scope: fileScopeMetadata([], 'agent_view'), other: 1 };
    expect(sessionFileScope(rule)).toEqual([]);
    expect(withoutAgentViewScope(rule)).toEqual({ other: 1 });
    for (const from of ['session', 'default', 'parent'] as const) {
      const chosen: Record<string, unknown> = { file_scope: fileScopeMetadata([], from) };
      expect(withoutAgentViewScope(chosen)).toBe(chosen);
    }
    expect(withoutAgentViewScope(undefined)).toBeUndefined();
  });

  test('a session started from inside another sees no more than it', () => {
    expect(withinScope(null, ['notes'])).toEqual(['notes']);
    expect(withinScope(['notes/a.md', 'plan.md'], ['notes'])).toEqual(['notes/a.md']);
    expect(withinScope(['notes'], ['notes/a.md', 'plan.md'])).toEqual(['notes/a.md']);
    expect(withinScope(['plan.md'], [])).toEqual([]);
  });
});

describe('Files access of a narrowed session (AD24)', () => {
  const access = (paths: string[], path: string) => folderAccess(path, narrowOwnFolderGrants(grants, OWN, 'ana', paths), subject);

  test('the person’s level on a picked file or folder, none elsewhere in the folder', () => {
    expect(access(['a.md', 'notes'], `${OWN}/a.md`)).toBe('manage');
    expect(access(['a.md', 'notes'], `${OWN}/notes/x/y.md`)).toBe('manage');
    expect(access(['a.md', 'notes'], `${OWN}/b.md`)).toBe('none');
    expect(access(['a.md', 'notes'], `${OWN}/a.md.bak`)).toBe('none');
    expect(access([], `${OWN}/a.md`)).toBe('none');
  });

  test('the agent’s own view is unchanged: its share inside the folder and its other folders stay', () => {
    expect(access([], `${OWN}/Shared/doc.md`)).toBe('read');
    expect(access([], '/Company/x.md')).toBe('write');
  });
});

describe('the person’s memory folder stays in every scope (AD25 clarification)', () => {
  const access = (paths: string[], path: string) => folderAccess(path, narrowOwnFolderGrants(grants, OWN, 'ana', paths), subject);

  test('a narrowed scope and an empty one both read and write Memory; the other files stay out', () => {
    for (const scope of [['a.md'], []]) {
      expect(access(scope, `${OWN}/Memory/facts.md`)).toBe('manage');
      expect(access(scope, `${OWN}/Memory/mykortix/page.md`)).toBe('manage');
      expect(access(scope, `${OWN}/b.md`)).toBe('none');
      expect(access(scope, `${OWN}/Memory.md`)).toBe('none');
      expect(access(scope, `${OWN}/notes/Memory/x.md`)).toBe('none');
    }
  });

  test('the rule adds the folder once and drops a pick inside it; the stored scope is untouched', () => {
    expect(withOwnMemory([])).toEqual(['Memory']);
    expect(withOwnMemory(['a.md', 'Memory/x.md', 'z'])).toEqual(['Memory', 'a.md', 'z']);
    expect(withOwnMemory(['Memory'])).toEqual(['Memory']);
    expect(sessionFileScope({ file_scope: fileScopeMetadata([], 'session') })).toEqual([]);
  });

  test('the memory folder mounts before its first page: a missing one is a folder, never a missing pick', () => {
    expect(splitOwnPicks(withOwnMemory(['a.md']), (p) => (p === 'a.md' ? 'file' : null))).toEqual({ folders: ['Memory'], files: ['a.md'], missing: [] });
  });
});

describe("a goal's own folder stays in reach of that goal's sessions (AD25 clarification)", () => {
  const access = (paths: string[], path: string) => folderAccess(path, narrowOwnFolderGrants(grants, OWN, 'ana', paths), subject);

  test('a session of the goal reads and writes its goal folder; the files beside it and another goal stay out', () => {
    for (const picks of [['a.md'], []]) {
      const scope = withGoalFolder(picks, 'Goals/launch');
      expect(access(scope, `${OWN}/Goals/launch/GOAL.md`)).toBe('manage');
      expect(access(scope, `${OWN}/Goals/launch/evidence/report.md`)).toBe('manage');
      expect(access(scope, `${OWN}/Goals/other/GOAL.md`)).toBe('none');
      expect(access(scope, `${OWN}/Goals/launch-2/GOAL.md`)).toBe('none');
      expect(access(scope, `${OWN}/b.md`)).toBe('none');
    }
  });

  test('a session of no goal is unchanged; the rule adds the folder once and drops a pick inside it', () => {
    expect(withGoalFolder(['a.md'], null)).toEqual(['a.md']);
    expect(withGoalFolder(['a.md', 'Goals/launch/notes.md'], 'Goals/launch')).toEqual(['Goals/launch', 'a.md']);
    expect(access(withGoalFolder(['a.md'], null), `${OWN}/Goals/launch/GOAL.md`)).toBe('none');
  });

  test('only exactly Goals/<slug> is a goal folder, as stored and as read back from the session', () => {
    expect(goalScopeFolder('Goals/launch')).toBe('Goals/launch');
    expect(goalScopeFolder('/Goals/launch/')).toBe('Goals/launch');
    for (const bad of ['Goals', 'Goals/launch/evidence', 'notes', '../Goals/launch', 'Goals/../b.md', '', 7, null]) expect(goalScopeFolder(bad)).toBeNull();
    expect(sessionGoalFolder({ file_scope: { paths: ['a.md'], from: 'parent', goal_folder: 'Goals/launch' } })).toBe('Goals/launch');
    expect(sessionGoalFolder({ file_scope: { paths: ['a.md'], from: 'parent', goal_folder: 'notes' } })).toBeNull();
    expect(sessionGoalFolder({ file_scope: fileScopeMetadata(['a.md'], 'session') })).toBeNull();
    expect(sessionGoalFolder({})).toBeNull();
  });

  test('the goal folder mounts before its first file; a missing pick named like it in a session of no goal stays missing', () => {
    expect(splitOwnPicks(withGoalFolder(['a.md'], 'Goals/launch'), (p) => (p === 'a.md' ? 'file' : null), 'Goals/launch')).toEqual({ folders: ['Goals/launch'], files: ['a.md'], missing: [] });
    expect(splitOwnPicks(['Goals/launch'], () => null)).toEqual({ folders: [], files: [], missing: ['Goals/launch'] });
  });
});

describe('picks split into mounts and copies', () => {
  const kinds: Record<string, 'file' | 'dir'> = { notes: 'dir', 'notes/a.md': 'file', 'plan.md': 'file', 'deep/x.md': 'file' };
  test('folders mount, files arrive as copies, a pick inside a picked folder is covered, a missing one is listed', () => {
    expect(splitOwnPicks(['deep/x.md', 'gone.md', 'notes', 'notes/a.md', 'plan.md'], (p) => kinds[p] ?? null)).toEqual({
      folders: ['notes'],
      files: ['deep/x.md', 'plan.md'],
      missing: ['gone.md'],
    });
  });
});

describe('what a box reaches through its copies', () => {
  const copies: RecordedDriveCopies = { driveId: 'd1', mountPath: '/drives/me', subdir: OWN, files: ['a.md', 'notes/b.md'], readOnly: false };

  test('exactly the copied files and conflict copies of them; nothing else of the folder', () => {
    expect(copyAllows(copies, 'd1', `${OWN}/a.md`, 'write')).toBe(true);
    expect(copyAllows(copies, 'd1', `${OWN}/notes/b (conflict 2026-12-13 0101).md`, 'write')).toBe(true);
    expect(copyAllows(copies, 'd1', `${OWN}/c.md`, 'read')).toBe(false);
    expect(copyAllows(copies, 'd1', `${OWN}/notes`, 'read')).toBe(false);
    expect(copyAllows(copies, 'd2', `${OWN}/a.md`, 'read')).toBe(false);
    expect(copyAllows({ ...copies, readOnly: true }, 'd1', `${OWN}/a.md`, 'write')).toBe(false);
    expect(copyAllows(null, 'd1', `${OWN}/a.md`, 'read')).toBe(false);
  });

  test('a listing shows only the folders on the way to a copy and the copies', () => {
    expect(copyShowsDir(copies, 'd1', OWN)).toBe(true);
    expect(copyShowsDir(copies, 'd1', `${OWN}/notes`)).toBe(true);
    expect(copyShowsDir(copies, 'd1', `${OWN}/other`)).toBe(false);
    expect(copyShowsDir(copies, 'd1', '/Users')).toBe(false);
    expect(copyListed(copies, 'd1', { path: `${OWN}/c.md`, type: 'file' })).toBe(false);
    expect(copyListed(copies, 'd1', { path: `${OWN}/notes/b.md`, type: 'file' })).toBe(true);
    expect(copyListed(copies, 'd1', { path: `${OWN}/other`, type: 'dir' })).toBe(false);
  });

  test('a record that is not one reads as none', () => {
    expect(recordedDriveCopies({ driveCopies: { ...copies } })).toEqual(copies);
    expect(recordedDriveCopies({ driveCopies: { ...copies, files: [] } })).toBeNull();
    expect(recordedDriveCopies({ driveCopies: 'x' })).toBeNull();
    expect(recordedDriveCopies(null)).toBeNull();
  });
});

// Dev 2026-12-17: a session with none of the person's files mounts only their
// Memory folder, at /drives/me/Memory. The notes file called it "a shared
// Drive: everyone who may use this agent sees it" and said nothing about
// where the user's memory goes.
describe('the notes file names a pick of the person’s own folder as theirs', () => {
  const pick = (rel: string): SessionDriveView =>
    ({ mountPath: `/drives/me/${rel}`, subdir: `${OWN}/${rel}`, role: 'drive', viaPerson: true, readOnly: false }) as SessionDriveView;
  const shared = { mountPath: '/drives/company', subdir: '/Company', role: 'drive', readOnly: false } as SessionDriveView;

  test('none of their files: Memory is the user’s own, private, and where the user’s memory goes', () => {
    const text = renderDriveNotes([pick('Memory')], []);
    expect(text).toContain(`| /drives/me/Memory | ${OWN}/Memory (in the user’s own folder: only the user sees it) | read-write |`);
    expect(text).not.toContain('a shared Drive');
    expect(text).toContain('/drives/me holds only what the user gave this session from their own folder: only the user sees it.');
    expect(text).toContain('Keep what you learn about the user in /drives/me/Memory/ (load the kortix-user-memory skill).');
  });

  test('picked folders beside a shared Drive: each pick is theirs, the shared Drive stays shared', () => {
    const text = renderDriveNotes([pick('Memory'), pick('notes'), shared], []);
    expect(text).toContain(`| /drives/me/notes | ${OWN}/notes (in the user’s own folder: only the user sees it) | read-write |`);
    expect(text).toContain('| /drives/company | /Company (a shared Drive: everyone who may use this agent sees it) | read-write |');
    expect(text).toContain('A shared Drive is seen by everyone who may use this agent.');
  });

  test('a pick read-only in a private channel’s thread says so', () => {
    const text = renderDriveNotes([{ ...pick('Memory'), readOnly: true }], [], null, [], { privateChannel: true });
    expect(text).toContain('read-only in this thread: this thread is in a private channel');
    expect(text).not.toContain('Keep what you learn about the user');
  });
});
