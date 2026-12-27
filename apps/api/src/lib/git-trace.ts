/**
 * `KORTIX_GIT_TRACE=<file>`: one line per git process the API starts, for
 * proving which requests read git (the config volume work counts them). Off
 * when unset: one config read per call, nothing written.
 *
 * A line is `<ISO time> git <subcommand> cwd=<dir or -> req=<method path or ->`.
 * The subcommand is the first argument that is not a `-c key=value` option.
 * Nothing after it is written: a fetch or ls-remote argument can carry a
 * remote URL. A project's mirror directory is `repoCachePath(project)`
 * (`mirror.ts`). `req` is the request that started the call (its request
 * context), `-` for a background job: it tells a config read from a box's
 * clone through the git proxy (`/v1/git/…`).
 */
import { appendFileSync } from 'node:fs';
import { config } from '../config';
import { recordConfigGitRead } from './config-git-reads';
import { getRequestContext } from './request-context';

/** Global options whose value is the next argument: that value is never the subcommand. */
const OPTIONS_WITH_VALUE = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--attr-source']);

function subcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    if (OPTIONS_WITH_VALUE.has(args[i]!)) {
      i++;
      continue;
    }
    if (!args[i]!.startsWith('-')) return args[i]!;
  }
  // No subcommand: `--version` is named; any other option could carry a value.
  return args[0] === '--version' ? '--version' : '-';
}

/**
 * Count one git process start per project (`config-git-reads.ts`, always on),
 * and record it when `KORTIX_GIT_TRACE` is set. Never throws.
 */
export function traceGitCall(args: readonly string[], cwd: string | undefined): void {
  recordConfigGitRead({ op: subcommand(args), args, ...(cwd === undefined ? {} : { cwd }) });
  const file = config.KORTIX_GIT_TRACE;
  if (!file) return;
  try {
    const request = getRequestContext();
    const req = request ? `${request.method} ${request.path}` : '-';
    appendFileSync(file, `${new Date().toISOString()} git ${subcommand(args)} cwd=${cwd ?? '-'} req=${req}\n`);
  } catch {
    // A trace that cannot be written changes nothing for the caller.
  }
}
