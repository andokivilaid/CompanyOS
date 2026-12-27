/**
 * `config-volume-import.ts --one-tree`: turn `config_one_tree` on for many
 * workspaces, or say what that would do (One Tree Plan P5). The switch is the
 * flag's own write (feature-flags/write.ts), without the bound of its route.
 *
 * `print` gets ids, states, codes and counts only; `record` gets the paths.
 * Neither gets file text or an error message.
 */
import { toggleEffectsSettled } from '../feature-flags/toggle-effects';
import { writeProjectFeatureFlag } from '../feature-flags/write';
import { configOneTreeFlag, loadConfigImport, loadOneTreeMove, loadProjectRow, OneTreeRefusedError, type OneTreeReport } from '../projects/surface';
import { filesReservedNameHttpAnswer } from '../drives/reserved-names';
import { recordAuditEvent } from '../shared/audit';
import { mapWithConcurrency } from '../shared/map-with-concurrency';

export interface OneTreeBatchOptions {
  dryRun: boolean;
  /** Switch although files cannot move: they stay in the `/Project` backup only. */
  acceptLeftOut: boolean;
  maxFailures: number;
  concurrency: number;
  /** Workspaces an earlier run finished. */
  done: ReadonlySet<string>;
  print(line: string): void;
  record(entry: Record<string, unknown>): Promise<void>;
}

type Outcome = { state: 'would_move' | 'moved' | 'already_moved' | 'refused' | 'failed'; code: string | null } & Record<string, unknown>;

const counted = <T>(items: readonly T[], key: (item: T) => string) =>
  items.reduce<Record<string, number>>((out, item) => ({ ...out, [key(item)]: (out[key(item)] ?? 0) + 1 }), {});
const line = (counts: Record<string, number>) => Object.entries(counts).sort().map(([k, v]) => `${k} ${v}`).join(', ') || 'none';

function outcomeOf(report: OneTreeReport): Outcome {
  return {
    state: report.status,
    code: report.refusals[0]?.code ?? null,
    refusals: report.refusals.map(({ code, paths, count }) => ({ code, count, paths })),
    config: report.config,
    memory: report.memory,
    same: report.same,
    collisions: report.collisions,
    left_out: report.left_out,
    access: report.access,
  };
}

async function switchOne(id: string, opts: OneTreeBatchOptions): Promise<Outcome> {
  const project = await loadProjectRow(id);
  if (!project) return { state: 'refused', code: 'project_not_found' };
  if (await configOneTreeFlag(project)) return { state: 'already_moved', code: null };
  const { acceptLeftOut } = opts;
  if (opts.dryRun) return outcomeOf(await (await loadOneTreeMove()).dryRunOneTree(id, { acceptLeftOut }));
  let report: OneTreeReport | null = null;
  await writeProjectFeatureFlag(id, 'config_one_tree', true, { operatorChecked: true, oneTree: { acceptLeftOut, onReport: (r) => (report = r) } });
  await recordAuditEvent({
    accountId: project.accountId,
    projectId: id,
    actorUserId: null,
    action: 'admin.project.feature.set',
    resourceType: 'project',
    resourceId: id,
    before: { config_one_tree: false },
    after: { config_one_tree: true, via: 'script' },
  }).catch(() => undefined);
  return report ? outcomeOf(report) : { state: 'already_moved', code: null };
}

/** The refusal or failure as a stable code; paths go to the record. */
async function refusalOf(err: unknown): Promise<Outcome> {
  if (err instanceof OneTreeRefusedError) return { state: 'refused', code: err.code, ...err.detail };
  const reserved = filesReservedNameHttpAnswer(err);
  if (reserved) return { state: 'refused', code: String((reserved.body as { code?: string }).code) };
  return { state: 'failed', ...(await loadConfigImport()).configImportFailure(err) };
}

/** Returns how many workspaces were refused or failed. */
export async function runOneTreeBatch(ids: readonly string[], opts: OneTreeBatchOptions): Promise<number> {
  const outcomes: Outcome[] = [];
  let skipped = 0;
  let failures = 0;
  await mapWithConcurrency([...ids], opts.concurrency, async (id) => {
    if (opts.done.has(id) || failures >= opts.maxFailures) {
      skipped++;
      opts.print(`${id}  skipped`);
      return;
    }
    const start = performance.now();
    const outcome = await switchOne(id, opts).catch(refusalOf);
    if (outcome.state === 'refused' || outcome.state === 'failed') failures++;
    outcomes.push(outcome);
    const duration_ms = Math.round(performance.now() - start);
    const r = outcome as unknown as Partial<OneTreeReport>;
    const counts = r.config && r.memory && r.access
      ? `  config ${r.config.files} (${r.config.bytes} bytes)  memory ${r.memory.files} (${r.memory.bytes} bytes)  same ${r.same}  collisions ${r.collisions!.length}  left_out ${r.left_out!.length}  access_rows ${r.access.rows}  empty_shares ${r.access.empty_shares.length}`
      : '';
    const codes = r.refusals?.length ? r.refusals.map((x) => `${x.code} ${x.count}`).join('  ') : outcome.code;
    opts.print(`${id}  ${outcome.state}${codes ? `  ${codes}` : ''}${counts}  ${duration_ms} ms`);
    if (r.left_out?.length) opts.print(`${id}    left out: ${line(counted(r.left_out, (f) => f.reason))}`);
    await opts.record({ project_id: id, step: 'one_tree', dry_run: opts.dryRun, ...outcome, duration_ms, at: new Date().toISOString() });
  });
  // Late edits come over once no box mounts `/Project`: that runs behind the flag's write.
  if (!opts.dryRun) await toggleEffectsSettled();
  const states = counted(outcomes, (o) => o.state);
  opts.print(`total ${ids.length}${opts.dryRun ? ' (dry run)' : ''}: ${line(skipped ? { ...states, skipped } : states)}`);
  opts.print(`codes: ${line(counted(outcomes.filter((o) => o.code), (o) => String(o.code)))}`);
  return failures;
}
