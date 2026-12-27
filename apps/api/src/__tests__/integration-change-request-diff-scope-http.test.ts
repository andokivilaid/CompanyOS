/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): `GET change-requests/:crId/diff` applies the agent and skill
 * scope the file routes apply. The workspace:
 * `helpers/agent-skill-scope-workspace.ts` (OUT is scoped out of the `writer`
 * agent and the `notes` skill). Each change request carries the head commit's
 * changes: `writer`'s prompt and the `notes` folder move, `agents/editor.md`
 * changes, and the `pdf` skill and a new `kortix.yaml` land.
 * - An open change request (`main` into `old`) and a merged one (its snapshot
 *   commits): a scoped-out member's `files` and `patch` leave out the hidden
 *   agent's and skill's files, under the new and the old name, and the counts
 *   cover only the files shown.
 * - A change request (`odd` into `main`) that moves a hidden prompt to a path
 *   no config names, and adds a file to a hidden skill folder: a scoped-out
 *   member sees only the visible change.
 * - A change request (`drop` into `old`) that deletes the hidden prompt and
 *   skill, and whose head manifest names neither: only the merge base names
 *   them, so the scope is read there too.
 * - An in-scope member and the owner get every file.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { changeRequests } from '@kortix/db';
import { db } from '../shared/db';
import { NOTES_DESCRIPTION, scopedWorkspace, type ScopedWorkspace, type Who } from './helpers/agent-skill-scope-workspace';

let w: ScopedWorkspace;
const cr: Record<'open' | 'merged' | 'odd' | 'drop', string> = { open: '', merged: '', odd: '', drop: '' };

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-change-request-diff-scope-http');
  w = await scopedWorkspace('change-request-diff-scope');
  const base = { accountId: w.accountId, projectId: w.projectId, title: 'Move writer and notes', baseRef: 'old', headRef: 'main', createdBy: crypto.randomUUID() };
  const rows = await db
    .insert(changeRequests)
    .values([
      { ...base, number: 1 },
      { ...base, number: 2, status: 'merged', baseCommitSha: w.oldSha, headCommitSha: w.headSha, mergedAt: new Date() },
      { ...base, number: 3, baseRef: 'main', headRef: 'odd' },
      { ...base, number: 4, baseRef: 'old', headRef: 'drop' },
    ])
    .returning({ crId: changeRequests.crId, number: changeRequests.number });
  const names = { 1: 'open', 2: 'merged', 3: 'odd', 4: 'drop' } as const;
  for (const row of rows) cr[names[row.number as keyof typeof names]] = row.crId;
});

afterAll(async () => {
  await w?.remove();
});

async function diffAs(who: Who, which: keyof typeof cr) {
  const res = await w.jsonAs(who, `/change-requests/${cr[which]}/diff`);
  expect([which, who, res.status]).toEqual([which, who, 200]);
  return res.body as { files: Array<{ path: string; old_path: string | null }>; files_changed: number; additions: number; deletions: number; patch: string };
}

describe('GET change-requests/:crId/diff', () => {
  for (const which of ['open', 'merged'] as const) {
    test(`${which}: a scoped-out member sees only the visible files, and the counts cover only them`, async () => {
      const out = await diffAs('OUT', which);
      expect(out.files.map((f) => f.path).sort()).toEqual(['agents/editor.md', 'kortix.yaml', 'skills/pdf/SKILL.md']);
      // kortix.yaml (+3 -2), agents/editor.md (+1), skills/pdf/SKILL.md (+5).
      expect([out.files_changed, out.additions, out.deletions]).toEqual([3, 9, 2]);
      expect(out.patch).toContain('diff --git a/agents/editor.md b/agents/editor.md');
      expect(out.patch).toContain('diff --git a/skills/pdf/SKILL.md b/skills/pdf/SKILL.md');
      // kortix.yaml is not hidden and names both paths: only the hidden files' own patches must be absent.
      for (const hidden of ['b/agents/writer.md', 'prompts/writer.md b/', 'skills/notes/SKILL.md', 'private']) expect(out.patch).not.toContain(hidden);
    });

    test(`${which}: an in-scope member and the owner see every file`, async () => {
      for (const who of ['IN', 'OWNER'] as const) {
        const all = await diffAs(who, which);
        expect(all.files.map((f) => f.path).sort()).toEqual(['agents/editor.md', 'agents/writer.md', 'kortix.yaml', 'skills/notes/SKILL.md', 'skills/pdf/SKILL.md']);
        expect([all.files_changed, all.additions, all.deletions]).toEqual([5, 10, 2]);
        expect(all.patch).toContain('New private line.');
      }
    });
  }

  test('a change that moves a hidden prompt to a path no config names: a scoped-out member sees only the visible change', async () => {
    const out = await diffAs('OUT', 'odd');
    expect(out.files.map((f) => f.path)).toEqual(['docs/guide.md']);
    expect([out.files_changed, out.additions, out.deletions]).toEqual([1, 1, 0]);
    expect(out.patch).toContain('+A new line.');
    for (const hidden of ['Private text under an odd name.', 'drafts/', 'agents/writer.md', 'skills/notes']) expect(out.patch).not.toContain(hidden);
    const owner = await diffAs('OWNER', 'odd');
    expect(owner.files.length).toBe(3);
    expect(owner.patch).toContain('rename from agents/writer.md');
  });

  test('a change that deletes files only the merge base names: a scoped-out member sees only the visible change', async () => {
    const out = await diffAs('OUT', 'drop');
    expect(out.files.map((f) => f.path)).toEqual(['kortix.yaml']);
    // kortix.yaml (-4): the writer and notes entries.
    expect([out.files_changed, out.additions, out.deletions]).toEqual([1, 0, 4]);
    for (const hidden of ['Old private prompt.', 'diff --git a/prompts/writer.md', 'diff --git a/lib/skills/notes', NOTES_DESCRIPTION]) expect(out.patch).not.toContain(hidden);
    const owner = await diffAs('OWNER', 'drop');
    expect(owner.files.map((f) => f.path).sort()).toEqual(['kortix.yaml', 'lib/skills/notes/SKILL.md', 'prompts/writer.md']);
    expect(owner.patch).toContain('-You write. Old private prompt.');
  });
});
