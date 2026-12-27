/**
 * Operator backfill (Drive-style Access Plan A2.15): give back the record of
 * whose folder it is, and the owner takeover, to the own Files folder of each
 * person who left while offboarding deleted that record. Without the record no
 * owner took the folder over, and the next person with the same email handle
 * got the folder and its files. The rules: src/drives/offboard-folder-backfill.ts.
 *
 *   dotenvx run -f apps/api/.env.<env> -- bun run apps/api/scripts/offboard-folder-backfill.ts            # dry run: no writes
 *   dotenvx run -f apps/api/.env.<env> -- bun run apps/api/scripts/offboard-folder-backfill.ts --apply    # write
 *   ... --account <uuid>   one account
 *
 * It reads the `iam.assignment.revoked` audit events of own folder grants
 * (`/Users/<name>`) whose person is no member of the account now. It never
 * writes a folder whose name another person was given since: it lists each as
 * "needs a person" with the account id, the folder and the dates only. It
 * prints the counts first, never a name, an email or a user id. Idempotent: a
 * second `--apply` writes nothing.
 */
import { planOffboardFolderBackfill, type ListedFolder } from '../src/drives/offboard-folder-backfill';
import { flushAuditEvents } from '../src/shared/audit';

const args = process.argv.slice(2);
for (const [i, a] of args.entries()) {
  if (a === '--apply' || a === '--dry-run' || a === '--account' || args[i - 1] === '--account') continue;
  throw new Error(`unknown arg ${a}`);
}
if (args.includes('--apply') && args.includes('--dry-run')) throw new Error('pass --apply or --dry-run, not both');
const apply = args.includes('--apply');
const accountIndex = args.indexOf('--account');
const accountId = accountIndex >= 0 ? (args[accountIndex + 1] ?? '') : null;
if (accountId !== null && !/^[0-9a-f-]{36}$/i.test(accountId)) throw new Error('--account needs an account uuid');

const started = Date.now();
const report = await planOffboardFolderBackfill({ apply, accountId });
await flushAuditEvents();
const { counts, written } = report;
const out = (line: string) => process.stdout.write(`${line}\n`);
out(`${apply ? 'APPLIED' : 'DRY RUN (no writes; pass --apply)'} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
out(`  own folder records revoked, person not a member now: ${counts.candidates} in ${counts.accounts} accounts`);
out(`  restore (record + owner takeover): ${counts.restore}`);
out(`  restore (record only, the account has no owner): ${counts.restoreNoOwner}`);
out(`  takeover missing (record already back): ${counts.takeover}`);
out(`  done (nothing missing): ${counts.done}`);
out(`  needs a person (the name went to someone else): ${counts.needsPerson}`);
out(`  user deleted (no record can name them): ${counts.userDeleted}`);
out(`  workspace or drive gone: ${counts.noDrive}`);
out(`  member again (skipped): ${counts.rejoined}`);
if (apply) out(`  written: ${written.records} records, ${written.takeovers} takeovers; ${written.raced} skipped (the name was taken meanwhile)`);
const list = (title: string, rows: ListedFolder[], taken: boolean) => {
  if (!rows.length) return;
  out(`${title}:`);
  for (const row of rows) out(`  ${row.accountId}  ${row.folder}  revoked ${row.revokedAt}${taken && row.takenAt ? `  taken ${row.takenAt}` : ''}`);
};
list('needs a person (account id, folder, revoked at, taken at)', report.needsPerson, true);
list('user deleted (account id, folder, revoked at)', report.userDeleted, false);
process.exit(0);
