/**
 * Operator cleanup (Drive-style Access Plan A2.8, decision AD16): delete the
 * Drive shares with a person or a team made before 2026-11-03. From that day
 * Drive was agent-first, and those rows reach nobody. With `path_access` on,
 * a share with a person counts again, so the old ones must go first. The
 * `path_access` switch deletes a workspace's own before it turns the flag on
 * (feature-flags/write.ts); this script does it for every workspace.
 *
 *   dotenvx run -f apps/api/.env.<env> -- bun run apps/api/scripts/delete-old-people-folder-grants.ts             # dry run: counts only
 *   dotenvx run -f apps/api/.env.<env> -- bun run apps/api/scripts/delete-old-people-folder-grants.ts --apply     # delete
 *   ... --project <uuid>   one project
 *
 * A row is deleted only when ALL hold: a `folder` grant, to a `user` or a
 * `group`, `source = 'manual'`, created before 2026-11-03 00:00 UTC
 * (drives/service.ts `oldPeopleGrants`). Never a row Kortix made (`system`:
 * people's own folders, private channels'), never a grant to an agent. Each
 * delete is one audited revoke (`iam.assignment.revoked`). Idempotent: a
 * re-run finds nothing. It prints counts, never a name, an id or a path.
 */
import { deleteOldPeopleGrants, oldPeopleGrants } from '../src/drives/service';

const args = process.argv.slice(2);
for (const [i, a] of args.entries()) {
  if (a === '--apply' || a === '--dry-run' || a === '--project' || args[i - 1] === '--project') continue;
  throw new Error(`unknown arg ${a}`);
}
if (args.includes('--apply') && args.includes('--dry-run')) throw new Error('pass --apply or --dry-run, not both');
const apply = args.includes('--apply');
const projectIndex = args.indexOf('--project');
const projectId = projectIndex >= 0 ? (args[projectIndex + 1] ?? '') : null;
if (projectId !== null && !/^[0-9a-f-]{36}$/i.test(projectId)) throw new Error('--project needs a project uuid');

const started = Date.now();
const rows = await oldPeopleGrants(projectId);
const projects = new Set(rows.map((r) => r.projectId)).size;
const byType = { user: rows.filter((r) => r.principalType === 'user').length, group: rows.filter((r) => r.principalType === 'group').length };
const deleted = apply ? await deleteOldPeopleGrants(projectId) : 0;
process.stdout.write(`${apply ? 'APPLIED' : 'DRY RUN (no writes; pass --apply)'} in ${((Date.now() - started) / 1000).toFixed(1)} s\n`);
process.stdout.write(`  ${apply ? 'found' : 'would delete'} ${rows.length} rows (user ${byType.user}, group ${byType.group}) in ${projects} projects\n`);
if (apply) process.stdout.write(`  deleted ${deleted}\n`);
process.exit(0);
