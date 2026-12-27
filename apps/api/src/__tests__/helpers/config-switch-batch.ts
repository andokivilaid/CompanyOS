/**
 * Fixtures of the suites that run `config-volume-import.ts --switch` as a
 * batch: a dry run and a run of the same workspace, side by side, and proof
 * that the dry run wrote nothing.
 */
import { expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import { ensureProjectDrive, openVolumeFor } from '../../drives/service';
import { runConfigSwitchBatch, type ConfigSwitchBatchOptions } from '../../scripts/config-switch-batch';
import { db } from '../../shared/db';
import { platinum, pushRaw, putFakeFile } from './config-import';
import type { GitWorkspace } from './config-switch';

type Record_ = Record<string, any>;

export async function batch(ids: string[], opts: Partial<ConfigSwitchBatchOptions> = {}) {
  const lines: string[] = [];
  const records: Record_[] = [];
  const failures = await runConfigSwitchBatch(ids, {
    dryRun: false, oneTree: false, acceptLeftOut: false, maxFailures: Infinity, concurrency: 1, done: new Set(),
    print: (line) => void lines.push(line),
    record: async (entry) => void records.push(entry),
    ...opts,
  });
  return { failures, out: lines.join('\n'), records };
}

/** Every row a switch can write for the workspace, as one text. */
export async function rowsOf(ws: GitWorkspace): Promise<string> {
  const { projectId, accountId } = ws;
  const [row] = await db.execute<{ rows: string }>(sql`select jsonb_build_object(
    'project', (select to_jsonb(p) from kortix.projects p where p.project_id = ${projectId}::uuid),
    'drives', (select count(*) from kortix.drives where project_id = ${projectId}::uuid),
    'config_volumes', (select jsonb_agg(to_jsonb(c)) from kortix.config_volumes c where c.project_id = ${projectId}::uuid),
    'versions', (select count(*) from kortix.config_version_paths where project_id = ${projectId}::uuid),
    'service_accounts', (select count(*) from kortix.service_accounts where account_id = ${accountId}::uuid),
    'grants', (select jsonb_agg(to_jsonb(r) order by r.assignment_id) from kortix.role_assignments r where r.account_id = ${accountId}::uuid),
    'sync', (select jsonb_agg(to_jsonb(l)) from kortix.repo_sync_links l where l.project_id = ${projectId}::uuid),
    'requests', (select jsonb_agg(to_jsonb(cr)) from kortix.change_requests cr where cr.project_id = ${projectId}::uuid),
    'audit', (select count(*) from kortix.audit_events where account_id = ${accountId}::uuid)
  )::text as rows`);
  return row!.rows;
}

/** Commit a symlink at `path` with the text `target`. */
export function commitLink(ws: GitWorkspace, path: string, target: string): void {
  pushRaw(ws.repo, [['bash', '-c', 'mkdir -p "$(dirname "$1")" && ln -s "$2" "$1"', 'link', path, target]]);
}

/** What people keep in the workspace's Files before the switch. */
export async function inFiles(ws: GitWorkspace, files: Record<string, string>): Promise<void> {
  const drive = await ensureProjectDrive(ws.accountId, ws.projectId);
  await openVolumeFor(drive);
  for (const [path, text] of Object.entries(files)) putFakeFile(drive.platinumVolumeName, path, Buffer.from(text));
}

const same = (record: Record_) => ({
  state: record.state.replace('would_heal', 'healed').replace('would_switch', 'switched'),
  code: record.code,
  refusals: record.refusals,
  git_sha: record.git_sha,
  config: record.config,
  project_folder: record.project_folder,
  left_out: record.left_out,
  agents: record.agents,
  converted_from: record.converted_from,
  converted: record.converted,
  one_tree: record.one_tree,
});

/** The dry run, then the run: the first writes nothing, and both answer the same. Returns what they answered. */
export async function dryThenReal(ws: GitWorkspace, opts: Partial<ConfigSwitchBatchOptions> = {}): Promise<Record_> {
  const before = await rowsOf(ws);
  platinum.requests = [];
  const dry = (await batch([ws.projectId], { ...opts, dryRun: true })).records[0]!;
  expect(platinum.writes()).toEqual([]);
  expect(await rowsOf(ws)).toBe(before);
  const real = (await batch([ws.projectId], opts)).records[0]!;
  expect(same(real)).toEqual(same(dry));
  // A refusal leaves the workspace as it was, too.
  if (real.state === 'refused') {
    expect(platinum.writes()).toEqual([]);
    expect(await rowsOf(ws)).toBe(before);
  }
  return real;
}
