/** GitHub sync next to the rest (projects/repo-sync): the one-way export before and after it, who a commit belongs to, and a pass that loses its lease. */
import { execFileSync } from 'node:child_process';
import { describe, expect, test } from 'bun:test';
import { accountMembers, configVersionPaths, repoSyncLinks } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { runConfigGitExportTick } from '../projects/config-git-export/export';
import { disableSyncLink } from '../projects/repo-sync/store';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { platinum, pushRaw } from './helpers/config-import';
import { branchFiles, commitsSince, configFiles, folderFiles, installRepoSyncSuite, linkOf, saveConfig, settle, syncedWorkspace, type SyncedWorkspace, tick, tip, turnOn } from './helpers/repo-sync';

installRepoSyncSuite('integration-repo-sync-handover.test.ts');

/** The export job a minute from now: a row its last run put off is due. */
const exportTick = () => runConfigGitExportTick(new Date(Date.now() + 60_000));

const authorOf = async (ws: SyncedWorkspace, path: string) => {
  const version = (await linkOf(ws.projectId)).configVersionId!;
  const [row] = await db.select().from(configVersionPaths).where(and(eq(configVersionPaths.projectId, ws.projectId), eq(configVersionPaths.path, path), eq(configVersionPaths.versionId, version)));
  return row && { kind: row.authorKind, id: row.authorId, label: row.authorLabel };
};

describe('GitHub sync: hand-over', () => {
  test('while the sync is on the export job leaves the workspace alone; after it goes off, the export goes on from the synced commit', async () => {
    const ws = await syncedWorkspace();
    await settle();
    await saveConfig(ws.projectId, { 'agents/writer.md': 'Synced.\n' }, [], 'While synced');
    const before = tip(ws);
    await exportTick();
    expect(tip(ws)).toBe(before);
    await settle();
    const synced = tip(ws);
    expect(commitsSince(ws.repo, before).map((c) => c.subject)).toEqual(['While synced']);

    await disableSyncLink(ws.projectId);
    await saveConfig(ws.projectId, { 'agents/writer.md': 'Exported.\n' }, [], 'After the sync');
    await exportTick();
    expect(commitsSince(ws.repo, synced).map((c) => c.subject)).toEqual(['After the sync']);
    expect(branchFiles(ws.repo)['agents/writer.md']).toBe('Exported.\n');
  });

  test('turned on again, the sync goes on from the last common state: what each side changed meanwhile crosses over', async () => {
    const ws = await syncedWorkspace();
    await settle();
    await disableSyncLink(ws.projectId);
    await ws.repo.push({ 'apps/site/index.html': '<h1>While off</h1>\n', 'memory/notes.md': null });
    await saveConfig(ws.projectId, { 'agents/writer.md': 'Edited while off.\n' });
    await turnOn(ws.projectId);
    await settle();
    expect(await folderFiles(ws.projectId)).toEqual({ 'Apps/site/index.html': '<h1>While off</h1>\n', 'README.md': '# Synthetic\n' });
    expect(branchFiles(ws.repo)).toMatchObject({ 'agents/writer.md': 'Edited while off.\n', 'apps/site/index.html': '<h1>While off</h1>\n' });
  });

  test('a commit belongs to the member with its confirmed email; an unconfirmed email and a person outside the account stay "GitHub"', async () => {
    const ws = await syncedWorkspace();
    await settle();
    const people = { member: crypto.randomUUID(), unconfirmed: crypto.randomUUID(), outsider: crypto.randomUUID() };
    for (const [name, id] of Object.entries(people)) {
      await db.execute(sql`
        insert into auth.users (id, email, instance_id, aud, role, email_confirmed_at)
        values (${id}::uuid, ${`${id}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', ${name === 'unconfirmed' ? null : sql`now()`})`);
      if (name !== 'outsider') await insertIntoView(db, accountMembers, { accountId: ws.accountId, userId: id, accountRole: 'owner', isSuperAdmin: false });
    }
    const pushAs = async (id: string, text: string) => {
      const seed = `${ws.repo.root}/seed`;
      pushRaw(ws.repo, [['sh', '-c', `git fetch -q origin && git reset -q --hard origin/main && printf '%s\\n' '${text}' > agents/writer.md`]]);
      // The same commit, as another author.
      execFileSync('git', ['commit', '--quiet', '--amend', '--no-edit', `--author=Someone <${id.toUpperCase()}@example.test>`], { cwd: seed, env: { ...process.env, GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@kortix.invalid' } });
      execFileSync('git', ['push', '--quiet', '--force', 'origin', 'HEAD:refs/heads/main'], { cwd: seed });
      await settle();
      expect((await configFiles(ws.projectId))['agents/writer.md']).toBe(`${text}\n`);
      return authorOf(ws, 'agents/writer.md');
    };
    expect(await pushAs(people.member, 'By a member.')).toMatchObject({ kind: 'person', id: people.member });
    expect(await pushAs(people.unconfirmed, 'By an unconfirmed email.')).toEqual({ kind: 'system', id: 'github', label: 'GitHub' });
    expect(await pushAs(people.outsider, 'By an outsider.')).toEqual({ kind: 'system', id: 'github', label: 'GitHub' });
  });

  test('a pass whose lease another one took stops before it writes; the other pass finishes the work', async () => {
    const ws = await syncedWorkspace();
    await settle();
    await ws.repo.push({ 'README.md': '# One\n', 'docs/a.md': 'A\n' });
    const before = await linkOf(ws.projectId);
    let taken = false;
    platinum.onWrite = () => {
      if (taken) return;
      taken = true;
      void db.update(repoSyncLinks).set({ leaseId: crypto.randomUUID() }).where(eq(repoSyncLinks.projectId, ws.projectId)).execute();
    };
    await tick();
    platinum.onWrite = null;
    // The pass that lost its lease recorded nothing.
    expect(await linkOf(ws.projectId)).toMatchObject({ commitSha: before.commitSha, status: before.status });
    await db.update(repoSyncLinks).set({ leaseId: null, leaseUntil: null }).where(eq(repoSyncLinks.projectId, ws.projectId));
    await settle();
    expect(await folderFiles(ws.projectId)).toMatchObject({ 'README.md': '# One\n', 'docs/a.md': 'A\n' });
    expect(await linkOf(ws.projectId)).toMatchObject({ commitSha: tip(ws), status: 'ok', leaseId: null });
  });
});
