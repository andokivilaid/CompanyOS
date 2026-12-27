/**
 * Operator job, run once (Drive-style Access Plan A2.3): seed the workspaces
 * that turned `path_access` on before the switch seeded. The switch seeds on
 * every off→on itself (feature-flags/write.ts); a workspace that was on
 * already has no `path_access_seed` marker, so its agents keep their live
 * rule (T12) until this runs.
 *
 *   dotenvx run -f apps/api/.env.<env> -- bun run apps/api/scripts/path-access-seed.ts            # dry run
 *   dotenvx run -f apps/api/.env.<env> -- bun run apps/api/scripts/path-access-seed.ts --apply    # write
 *   ... --project <uuid>   one workspace
 *   ... --all              also re-seed a workspace that has a marker already
 *
 * A workspace qualifies when `path_access` resolves on and its config volume
 * serves it (a head). Without `--all` one that has a marker is skipped: the
 * switch seeded it. The seed itself is idempotent (projects/path-access-seed.ts):
 * it upserts its own rows (`source = 'seed'`), deletes the ones it no longer
 * derives, and never touches a row a person shared (T20). A dry run writes
 * nothing and makes no service account. It prints counts per workspace and
 * no name.
 *
 *   ... --access-move      dry run of the switch's access move (owner decision
 *                          M5, A1.5) for every workspace with path_access off
 *                          whose config volume serves it: per workspace, the
 *                          access rows, how many the switch would move into
 *                          the agents' files, and what it would refuse, by
 *                          reason. Writes nothing; counts only.
 *   ... --switch [--apply] the fold (A8.5): switch each workspace on the config
 *                          volume whose path_access is off and not stored off
 *                          by an operator (registry `pathAccessFoldsIn`), as a
 *                          write of `config_volume` on switches one now: the
 *                          split, the seed, the flag (feature-flags/write.ts).
 *                          A dry run lists them with the access move plan. A
 *                          refusal keeps that workspace on today's rules and is
 *                          printed with its code; the others go on. Idempotent:
 *                          a switched workspace is no candidate.
 *   ... --list-access [--apply]
 *                          the "Can list" step (decision AD82), once per
 *                          workspace: for each workspace with path_access on
 *                          and stored general access whose marker has no
 *                          `list`, a workspace row at "Can list" on `/Config`
 *                          (unless a workspace row is there, at any level) and
 *                          on each ordinary top-level Files folder, then
 *                          `list: true` in the marker. Nothing else of the
 *                          seed runs. A dry run prints the counts per
 *                          workspace. Idempotent: a marked workspace is no
 *                          candidate, and a second run adds nothing.
 *   ... --resplit [--apply] the re-split (decision AD91): for each workspace with
 *                          path_access on whose config volume serves it, move
 *                          every connector, trigger, app, environment, tool,
 *                          command and extension still declared outside its own
 *                          file into it, as one version, and copy the config
 *                          grants of each file an entry left to its new file
 *                          (projects/agent-split.ts `resplitResourceFiles`). A
 *                          dry run prints, per workspace, what would move and
 *                          how many grants would be copied. Idempotent: a
 *                          workspace in the layout answers unchanged. A refusal
 *                          is printed with its code; the others go on.
 * General access (Drive-style Access Plan A2.12): a workspace whose marker has
 * no `general` qualifies too (seeded before general access); the seed writes
 * its general access rows once and sets `general`. A dry run also prints, per
 * workspace, each person (by user id) whose stored general access would
 * differ from their live rule at a top folder: `live -> stored`.
 */
import { pathAccessFoldsIn, resolveFeatureFlag } from '../src/feature-flags/registry';
import { generalAccessOn, pathAccessGeneralOf, pathAccessListOf, pathAccessSeedOf } from '../src/iam/path-access';
import { loadAgentSplit, loadPathAccessSeed, loadProjectRow, seedPathAccess, servedConfigVolumeHead } from '../src/projects/surface';
import { db } from '../src/shared/db';
import { projectsView } from '../src/workspaces/rows';

const args = process.argv.slice(2);
for (const [i, a] of args.entries()) {
  if (a === '--apply' || a === '--all' || a === '--access-move' || a === '--switch' || a === '--list-access' || a === '--resplit' || a === '--project' || args[i - 1] === '--project') continue;
  throw new Error(`unknown arg ${a}`);
}
if (args.includes('--access-move') && args.includes('--apply')) throw new Error('--access-move is a dry run: it takes no --apply');
if (args.includes('--switch') && (args.includes('--access-move') || args.includes('--all'))) throw new Error('--switch takes --apply and --project only');
if (args.includes('--resplit') && (args.includes('--access-move') || args.includes('--all') || args.includes('--switch') || args.includes('--list-access'))) throw new Error('--resplit takes --apply and --project only');
const apply = args.includes('--apply');
const reseed = args.includes('--all');
const projectIndex = args.indexOf('--project');
const only = projectIndex >= 0 ? args[projectIndex + 1] : undefined;
if (projectIndex >= 0 && !/^[0-9a-f-]{36}$/i.test(only ?? '')) throw new Error('--project needs a project uuid');

const started = Date.now();
const rows = await db.select({ projectId: projectsView.projectId, metadata: projectsView.metadata }).from(projectsView);

if (args.includes('--resplit')) {
  const { resplitResourceFiles } = await loadAgentSplit();
  const ons = rows.filter((r) => (!only || r.projectId === only) && resolveFeatureFlag(r.metadata, 'path_access'));
  const total = { split: 0, unchanged: 0, refused: 0, noHead: 0, grants: 0 };
  for (const candidate of ons) {
    const project = await loadProjectRow(candidate.projectId);
    if (!project || !(await servedConfigVolumeHead(project))) {
      total.noHead++;
      process.stdout.write(`  ${candidate.projectId}: skipped, the config volume serves no head\n`);
      continue;
    }
    try {
      const r = await resplitResourceFiles(project, { apply });
      if (r.status === 'unchanged') {
        total.unchanged++;
        process.stdout.write(`  ${candidate.projectId}: unchanged, every resource is in its own file at ${r.versionId}\n`);
        continue;
      }
      total.split++;
      total.grants += r.grantCopies;
      const moved = Object.entries(r.moved).map(([key, n]) => `${key} ${n}`).join(', ');
      process.stdout.write(
        `  ${candidate.projectId}: ${apply ? `split in ${r.versionId}` : `would split ${r.versionId}`}; ${apply ? '' : 'would '}move ${moved}; ${r.files} file(s) written, ${r.removes} removed; ${r.grantCopies} config grant(s) ${apply ? '' : 'would be '}copied\n`,
      );
    } catch (err) {
      total.refused++;
      const code = err && typeof err === 'object' && 'code' in err && typeof (err as { code: unknown }).code === 'string' ? (err as { code: string }).code : null;
      process.stdout.write(`  ${candidate.projectId}: ${code ? `refused, ${code}` : `failed, ${err instanceof Error ? err.name : 'error'}`}; nothing changed\n`);
    }
  }
  process.stdout.write(
    `\n${apply ? 'RE-SPLIT' : 'RE-SPLIT DRY RUN (no writes; pass --apply)'} in ${((Date.now() - started) / 1000).toFixed(1)} s: ${ons.length} workspace(s) with path_access on; ${total.split} ${apply ? 'split' : 'would split'}, ${total.unchanged} unchanged, ${total.refused} refused or failed, ${total.noHead} with no head; ${total.grants} config grant(s) ${apply ? '' : 'would be '}copied\n`,
  );
  process.exit(total.refused ? 1 : 0);
}
if (args.includes('--switch')) {
  const { planAccessMoveDryRun } = await loadAgentSplit();
  const { writeProjectFeatureFlag } = await import('../src/feature-flags/write');
  const offs = rows.filter(
    (r) => (!only || r.projectId === only) && resolveFeatureFlag(r.metadata, 'config_volume') && !resolveFeatureFlag(r.metadata, 'path_access') && pathAccessFoldsIn(r.metadata),
  );
  const total = { switched: 0, refused: 0, noHead: 0 };
  for (const candidate of offs) {
    const project = await loadProjectRow(candidate.projectId);
    if (!project || !(await servedConfigVolumeHead(project))) {
      total.noHead++;
      process.stdout.write(`  ${candidate.projectId}: skipped, the config volume serves no head\n`);
      continue;
    }
    try {
      if (!apply) {
        const plan = await planAccessMoveDryRun(project);
        process.stdout.write(`  ${candidate.projectId}: would switch; ${plan ? `${plan.rows} access row(s), ${plan.refused ? `would refuse ${plan.refused}` : `would move ${plan.moved}`}` : 'no access rows'}\n`);
        continue;
      }
      await writeProjectFeatureFlag(candidate.projectId, 'path_access', true, { operatorChecked: true });
      total.switched++;
      process.stdout.write(`  ${candidate.projectId}: switched\n`);
    } catch (err) {
      total.refused++;
      // A refusal of the switch names its code (agent_split_*, a reserved folder name); anything else is a failure.
      const code = err && typeof err === 'object' && 'code' in err && typeof (err as { code: unknown }).code === 'string' ? (err as { code: string }).code : null;
      process.stdout.write(`  ${candidate.projectId}: ${code ? `refused, ${code}` : `failed, ${err instanceof Error ? err.name : 'error'}`}; it keeps today's rules\n`);
    }
  }
  process.stdout.write(
    `\n${apply ? 'SWITCHED' : 'SWITCH DRY RUN (no writes; pass --apply)'} in ${((Date.now() - started) / 1000).toFixed(1)} s: ${offs.length} workspace(s) on the config volume with path_access off; ${apply ? `${total.switched} switched, ` : ''}${total.refused} refused or failed, ${total.noHead} with no head\n`,
  );
  process.exit(total.refused ? 1 : 0);
}
if (args.includes('--list-access')) {
  if (args.includes('--all') || args.includes('--switch') || args.includes('--access-move') || args.includes('--resplit')) throw new Error('--list-access takes --apply and --project only');
  const { seedListAccess } = await loadPathAccessSeed();
  const marked = rows.filter((r) => (!only || r.projectId === only) && generalAccessOn(r.metadata) && !pathAccessListOf(r.metadata));
  const total = { workspaces: 0, config: 0, files: 0, failed: 0 };
  for (const candidate of marked) {
    const project = await loadProjectRow(candidate.projectId);
    if (!project) continue;
    try {
      const r = await seedListAccess(project, { apply });
      total.workspaces++;
      if (r.config === 'added') total.config++;
      total.files += r.filesAdded;
      process.stdout.write(`  ${candidate.projectId}: /Config ${r.config}; ${apply ? '' : 'would '}add "Can list" on ${r.filesAdded} top-level folder(s), ${r.filesKept} had it\n`);
    } catch (err) {
      total.failed++;
      process.stdout.write(`  ${candidate.projectId}: failed, ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
  process.stdout.write(
    `\n${apply ? 'APPLIED' : 'DRY RUN (no writes; pass --apply)'} "Can list" in ${((Date.now() - started) / 1000).toFixed(1)} s: ${total.workspaces} workspace(s); /Config rows ${apply ? '' : 'to '}add ${total.config}; folder rows ${apply ? '' : 'to '}add ${total.files}; ${total.failed} failed\n`,
  );
  process.exit(total.failed ? 1 : 0);
}

if (args.includes('--access-move')) {
  const { planAccessMoveDryRun } = await loadAgentSplit();
  const offs = rows.filter((r) => (!only || r.projectId === only) && resolveFeatureFlag(r.metadata, 'config_volume') && !resolveFeatureFlag(r.metadata, 'path_access'));
  const total = { workspaces: 0, rows: 0, moved: 0, skipped: 0, refused: 0, failed: 0 };
  for (const candidate of offs) {
    const project = await loadProjectRow(candidate.projectId);
    if (!project) continue;
    try {
      const r = await planAccessMoveDryRun(project);
      if (!r) {
        process.stdout.write(`  ${candidate.projectId}: skipped, the config volume serves no head\n`);
        continue;
      }
      total.workspaces++;
      total.rows += r.rows;
      total.moved += r.moved;
      total.skipped += r.skipped;
      if (r.refused) total.refused++;
      const reasons = Object.entries(r.reasons).map(([reason, n]) => `${reason} ${n}`).join(', ');
      process.stdout.write(
        `  ${candidate.projectId}: ${r.rows} access row(s); ${r.refused ? `would refuse ${r.refused}${reasons ? ` (${reasons})` : ''}` : `would move ${r.moved}, inline ${r.inlined} own set(s), skip ${r.skipped} of undeclared agents`}\n`,
      );
    } catch (err) {
      total.failed++;
      process.stdout.write(`  ${candidate.projectId}: failed, ${err instanceof Error ? err.name : 'error'}\n`);
    }
  }
  process.stdout.write(
    `\nACCESS MOVE DRY RUN (no writes) in ${((Date.now() - started) / 1000).toFixed(1)} s: ${total.workspaces} workspace(s) with path_access off; ${total.rows} access row(s), ${total.moved} would move, ${total.skipped} skipped; ${total.refused} workspace(s) would refuse; ${total.failed} failed\n`,
  );
  process.exit(total.failed ? 1 : 0);
}
const candidates = rows.filter(
  (r) => (!only || r.projectId === only) && resolveFeatureFlag(r.metadata, 'path_access') && (reseed || !pathAccessSeedOf(r.metadata) || !pathAccessGeneralOf(r.metadata)),
);
let seeded = 0;
let failed = 0;
for (const candidate of candidates) {
  const project = await loadProjectRow(candidate.projectId);
  if (!project || !(await servedConfigVolumeHead(project))) {
    process.stdout.write(`  ${candidate.projectId}: skipped, the config volume serves no head\n`);
    continue;
  }
  try {
    const r = await seedPathAccess(project, { apply });
    seeded++;
    process.stdout.write(
      `  ${candidate.projectId}: ${r.agents} agent(s) at ${r.version}; ${apply ? '' : 'would '}add ${r.inserted}, change ${r.updated}, remove ${r.deleted}; ${r.kept} kept as a person set them\n`,
    );
    const g = r.general;
    process.stdout.write(
      g.written
        ? `    general access: ${apply ? '' : 'would '}add ${g.inserted}, change ${g.updated}, remove ${g.deleted}; ${g.kept} kept as a person set them\n`
        : '    general access: stored before, left as it is\n',
    );
    for (const d of r.generalDiffs ?? []) process.stdout.write(`    person ${d.userId} at ${d.path}: ${d.live} -> ${d.stored}\n`);
    if (r.list) process.stdout.write(`    "Can list": /Config ${r.list.config}; ${apply ? '' : 'would '}add ${r.list.filesAdded} top-level folder(s), ${r.list.filesKept} had it\n`);
  } catch (err) {
    failed++;
    process.stdout.write(`  ${candidate.projectId}: failed, ${err instanceof Error ? err.message : String(err)}\n`);
  }
}
process.stdout.write(
  `\n${apply ? 'APPLIED' : 'DRY RUN (no writes; pass --apply)'} in ${((Date.now() - started) / 1000).toFixed(1)} s: ${candidates.length} workspace(s) with path_access on${reseed ? '' : ' and no seed marker or no general access'}, ${seeded} seeded, ${failed} failed\n`,
);
process.exit(failed ? 1 : 0);
