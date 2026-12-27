/**
 * `config-volume-import.ts --switch`: turn `config_volume` on for many
 * workspaces, with every file of each repository, and `--one-tree` with it;
 * or say what that would do. And `--off`: turn it off again. Each is the
 * flag's own write (feature-flags/write.ts), without the bounds of its route.
 *
 * A run makes the plan a dry run prints, and writes only when nothing in it
 * refuses. So a dry run and a run answer the same refusals.
 *
 * `print` gets ids, states, codes and counts only; `record` gets the paths.
 * Neither gets file text or an error message.
 */
import { resolveFeatureFlag } from '../feature-flags/registry';
import { toggleEffectsSettled } from '../feature-flags/toggle-effects';
import { metadataWithConfigVolume, writeProjectFeatureFlag } from '../feature-flags/write';
import {
  type ConfigOffReport,
  type ConfigSwitchReport,
  configOneTreeFlag,
  loadConfigImport,
  loadConfigSwitch,
  loadConfigSwitchErrors,
  loadOneTreeMove,
  loadProjectRow,
  type OneTreeReport,
} from '../projects/surface';
import { recordAuditEvent } from '../shared/audit';
import { mapWithConcurrency } from '../shared/map-with-concurrency';

export interface ConfigSwitchBatchOptions {
  dryRun: boolean;
  oneTree: boolean;
  /** Switch although files cannot move: git alone keeps them, or with one tree the `/Project` backup. */
  acceptLeftOut: boolean;
  maxFailures: number;
  concurrency: number;
  /** Workspaces an earlier run finished. */
  done: ReadonlySet<string>;
  print(line: string): void;
  record(entry: Record<string, unknown>): Promise<void>;
}

/** `config_switched`: only with `--one-tree`, when the second step did not end: the workspace works on `/Project`, and another run goes on from there. */
type State = 'would_switch' | 'would_heal' | 'switched' | 'healed' | 'already_switched' | 'refused' | 'failed' | 'config_switched' | 'switched_off' | 'already_off';
type Outcome = { state: State; code: string | null } & Record<string, unknown>;
interface Refusal {
  code: string;
  count: number;
  paths: string[];
}

const counted = <T>(items: readonly T[], key: (item: T) => string) =>
  items.reduce<Record<string, number>>((out, item) => ({ ...out, [key(item)]: (out[key(item)] ?? 0) + 1 }), {});
const line = (counts: Record<string, number>) => Object.entries(counts).sort().map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
const refusal = ({ code, detail }: { code: string; detail: Record<string, unknown> }): Refusal => {
  const paths = (Array.isArray(detail.paths) ? detail.paths : Array.isArray(detail.folders) ? detail.folders : []) as string[];
  return { code, paths, count: Number(detail.total ?? detail.count ?? paths.length) };
};

interface Looked {
  outcome: Outcome;
  /** What is left to do. */
  steps: { config: boolean; oneTree: boolean };
}

/** The whole plan of one workspace, with nothing written. */
async function look(id: string, opts: ConfigSwitchBatchOptions): Promise<Looked> {
  const nothing = { config: false, oneTree: false };
  const project = await loadProjectRow(id);
  if (!project) return { outcome: { state: 'refused', code: 'project_not_found' }, steps: nothing };
  const after = await metadataWithConfigVolume(project);
  // KORTIX_CONFIG_VOLUMES=off: the flag would be stored and change nothing.
  if (!resolveFeatureFlag(after, 'config_volume')) return { outcome: { state: 'refused', code: 'config_volumes_off_here' }, steps: nothing };
  const { planConfigSwitch, reportOf, doneStatus, openChangeRequests, runningSessions, githubSyncOf } = await loadConfigSwitch();
  const { switchRefusalOf } = await loadConfigSwitchErrors();
  const oneTree = opts.oneTree && !(await configOneTreeFlag(project));
  const plan = await planConfigSwitch(project, after, { limits: 'script', acceptLeftOut: opts.acceptLeftOut, oneTree });
  const done = doneStatus(plan);
  const report = reportOf(plan, id, done);
  let ahead: { refusals: Refusal[]; left_out: unknown[] } & Record<string, unknown> | null = null;
  if (oneTree && done === 'already_switched') {
    // Nothing to switch before it: the move's own dry run reads the workspace as it is.
    const r = await (await loadOneTreeMove()).dryRunOneTree(id, { acceptLeftOut: opts.acceptLeftOut });
    ahead = { refusals: r.refusals.map(({ code, paths, count }) => ({ code, paths, count })), config: r.config, memory: r.memory, left_out: r.left_out };
  } else if (plan.oneTree) {
    ahead = { ...plan.oneTree, refusals: plan.oneTree.refusals.map((err) => refusal(switchRefusalOf(err)!)) };
  }
  const refusals = [...report.refusals.map(refusal), ...(ahead?.refusals ?? [])];
  const steps = { config: done !== 'already_switched', oneTree };
  const state: State = refusals.length ? 'refused' : !steps.config && !steps.oneTree ? 'already_switched' : done === 'healed' ? 'would_heal' : 'would_switch';
  return {
    outcome: {
      state,
      code: refusals[0]?.code ?? null,
      git_sha: report.git_sha,
      refusals,
      config: report.config,
      project_folder: report.project_folder,
      left_out: report.left_out,
      agents: report.agents,
      converted_from: report.converted_from,
      converted: report.converted,
      one_tree: ahead && { config: ahead.config, memory: ahead.memory, left_out: ahead.left_out },
      open_change_requests: steps.config ? await openChangeRequests(id) : 0,
      running_sessions: steps.config ? await runningSessions(id) : 0,
      github_sync: await githubSyncOf(project),
    },
    steps,
  };
}

async function switchOne(id: string, opts: ConfigSwitchBatchOptions): Promise<Outcome> {
  const { outcome, steps } = await look(id, opts);
  if (opts.dryRun || outcome.state === 'refused' || outcome.state === 'already_switched') return outcome;
  let report: ConfigSwitchReport | null = null;
  if (steps.config) {
    await writeProjectFeatureFlag(id, 'config_volume', true, { operatorChecked: true, configOn: { limits: 'script', acceptLeftOut: opts.acceptLeftOut, onReport: (r) => void (report = r) } });
    await audited(id, 'config_volume', true, { left_out: (report as ConfigSwitchReport | null)?.left_out.length ?? 0 });
  }
  const r = report as ConfigSwitchReport | null;
  const switched: Outcome = { ...outcome, state: r?.status === 'healed' ? 'healed' : 'switched', ...(r ? { git_sha: r.git_sha, config: r.config, project_folder: r.project_folder, left_out: r.left_out, agents: r.agents, converted_from: r.converted_from, converted: r.converted } : {}) };
  if (!steps.oneTree) return switched;
  // What the first step runs behind its answer: a file a box wrote meanwhile is in `/Project` before the move reads it.
  await toggleEffectsSettled();
  try {
    let moved: OneTreeReport | null = null;
    await writeProjectFeatureFlag(id, 'config_one_tree', true, { operatorChecked: true, oneTree: { acceptLeftOut: opts.acceptLeftOut, onReport: (m) => void (moved = m) } });
    await audited(id, 'config_one_tree', true, {});
    const m = moved as OneTreeReport | null;
    return { ...switched, state: 'switched', one_tree: m && { config: m.config, memory: m.memory, left_out: m.left_out } };
  } catch (err) {
    return { ...switched, ...(await refusalOf(err)), state: 'config_switched' };
  }
}

async function audited(id: string, flag: 'config_volume' | 'config_one_tree', on: boolean, extra: Record<string, unknown>): Promise<void> {
  const project = await loadProjectRow(id);
  await recordAuditEvent({
    accountId: project!.accountId,
    projectId: id,
    actorUserId: null,
    action: 'admin.project.feature.set',
    resourceType: 'project',
    resourceId: id,
    before: { [flag]: !on },
    after: { [flag]: on, via: 'script', ...extra },
  }).catch(() => undefined);
}

/** The refusal or failure as a stable code; paths go to the record. */
async function refusalOf(err: unknown): Promise<Outcome> {
  const { switchRefusalOf } = await loadConfigSwitchErrors();
  const known = switchRefusalOf(err);
  if (known) return { state: 'refused', code: known.code, refusals: [refusal(known)] };
  return { state: 'failed', ...(await loadConfigImport()).configImportFailure(err) };
}

const FAILED: ReadonlySet<State> = new Set(['refused', 'failed', 'config_switched']);

/** Run `one` for each workspace, print and record it, and count what did not work. */
async function runBatch(ids: readonly string[], step: string, opts: Omit<ConfigSwitchBatchOptions, 'oneTree' | 'acceptLeftOut'>, one: (id: string) => Promise<Outcome>, countsOf: (outcome: Outcome) => string): Promise<number> {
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
    const outcome = await one(id).catch(refusalOf);
    if (FAILED.has(outcome.state)) failures++;
    outcomes.push(outcome);
    const duration_ms = Math.round(performance.now() - start);
    const refusals = outcome.refusals as Refusal[] | undefined;
    const codes = refusals?.length ? refusals.map((x) => `${x.code} ${x.count}`).join('  ') : outcome.code;
    opts.print(`${id}  ${outcome.state}${codes ? `  ${codes}` : ''}${countsOf(outcome)}  ${duration_ms} ms`);
    await opts.record({ project_id: id, step, dry_run: opts.dryRun, ...outcome, duration_ms, at: new Date().toISOString() });
  });
  // What runs behind each flag write ends before the process does.
  if (!opts.dryRun) await toggleEffectsSettled();
  const states = counted(outcomes, (o) => o.state);
  opts.print(`total ${ids.length}${opts.dryRun ? ' (dry run)' : ''}: ${line(skipped ? { ...states, skipped } : states)}`);
  opts.print(`codes: ${line(counted(outcomes.filter((o) => o.code), (o) => String(o.code)))}`);
  return failures;
}

/** Returns how many workspaces were refused, failed or stopped between the two steps. */
export function runConfigSwitchBatch(ids: readonly string[], opts: ConfigSwitchBatchOptions): Promise<number> {
  return runBatch(ids, opts.oneTree ? 'switch_one_tree' : 'switch', opts, (id) => switchOne(id, opts), (outcome) => {
    const { config, project_folder: folder, left_out: left, one_tree: tree, converted_from: from, converted } = outcome as Partial<ConfigSwitchReport> & { one_tree?: { config: { files: number }; memory: { files: number }; left_out: unknown[] } | null };
    if (!config) return '';
    return [
      `  config ${config.files} (${config.bytes} bytes)`,
      `project_folder ${folder?.files ?? 0} (${folder?.bytes ?? 0} bytes)`,
      `kept ${folder?.kept.length ?? 0}`,
      `left_out ${left?.length ?? 0}`,
      ...(from ? [`converted_from ${from}`, `converted ${converted!.rewrites.length + converted!.deletes.length}`] : []),
      ...(tree ? [`one_tree ${tree.config.files}`, `memory ${tree.memory.files}`, `one_tree_left_out ${tree.left_out.length}`] : []),
      `open_change_requests ${outcome.open_change_requests}`,
      `running_sessions ${outcome.running_sessions}`,
      `github_sync ${outcome.github_sync}`,
    ].join('  ');
  });
}

export interface ConfigOffBatchOptions extends Omit<ConfigSwitchBatchOptions, 'oneTree' | 'acceptLeftOut' | 'dryRun'> {
  /** Turn it off although git does not take every change. */
  leaveBehind: boolean;
}

/** `--off`: git gets every change made while the flag was on, then serves the workspace. Returns how many were refused or failed. */
export function runConfigOffBatch(ids: readonly string[], opts: ConfigOffBatchOptions): Promise<number> {
  const one = async (id: string): Promise<Outcome> => {
    const project = await loadProjectRow(id);
    if (!project) return { state: 'refused', code: 'project_not_found' };
    if (!resolveFeatureFlag(project.metadata, 'config_volume')) return { state: 'already_off', code: null };
    let report: ConfigOffReport | null = null;
    await writeProjectFeatureFlag(id, 'config_volume', false, { operatorChecked: true, configOff: { leaveBehind: opts.leaveBehind, onReport: (r) => void (report = r) } });
    await audited(id, 'config_volume', false, {});
    const r = report as ConfigOffReport | null;
    return { state: 'switched_off', code: null, git_sha: r?.git_sha ?? null, not_in_git: r?.not_in_git ?? [], ignored: r?.ignored ?? [] };
  };
  return runBatch(ids, 'off', { ...opts, dryRun: false }, one, (outcome) => {
    const r = outcome as Partial<ConfigOffReport>;
    return r.not_in_git ? `  not_in_git ${r.not_in_git.length}  ignored ${r.ignored!.length}` : '';
  });
}
