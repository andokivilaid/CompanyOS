/**
 * Operator job for a master-key rotation: re-encrypt every stored value that
 * only the previous master key opens.
 *
 *   API_KEY_SECRET=<new> API_KEY_SECRET_PREVIOUS=<old> DATABASE_URL=<env db> \
 *     bun run apps/api/scripts/rotate-master-key.ts            # dry run: counts only
 *   ... bun run apps/api/scripts/rotate-master-key.ts --apply  # rewrite
 *
 * Run it with the environment's own values (never print them). It prints one
 * line per column: current / rewritten / changed / undecryptable. Idempotent:
 * a second run reports 0 rewritten. Remove API_KEY_SECRET_PREVIOUS only after a
 * dry run reports 0 rewritten everywhere (and token hashes had time to move;
 * see .agents/skills/compliance/references/key-management.md).
 */
import { rewriteMasterKeyValues } from '../src/secrets/master-key-rewrite';

const args = process.argv.slice(2);
for (const arg of args) if (arg !== '--apply') throw new Error(`unknown arg ${arg}`);
const apply = args.includes('--apply');

const started = Date.now();
const { report, unused } = await rewriteMasterKeyValues({ apply });
let total = 0;
for (const [column, counts] of Object.entries(report)) {
  total += counts.rewritten;
  console.log(
    `${column.padEnd(52)} current=${counts.current} ${apply ? 'rewritten' : 'would_rewrite'}=${counts.rewritten} changed=${counts.changed} undecryptable=${counts.undecryptable}`,
  );
}
for (const [column, n] of Object.entries(unused)) console.log(`${column.padEnd(52)} unused column, rows=${n} (not rewritten)`);
console.log(`${apply ? 'rewritten' : 'would_rewrite'} total=${total} in ${Date.now() - started} ms`);
process.exit(0);
