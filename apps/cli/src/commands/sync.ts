/**
 * `kortix sync`: GitHub sync of a workspace served from its config volume.
 * While it is on, the repository's default branch, the config and the
 * `/Project` folder of Files stay in step, both ways.
 */
import type { GitSyncState } from '@kortix/sdk';
import type { ApiClient } from '../api/client.ts';
import { splitHelp } from '../command-argv.ts';
import { emitJson, fail, resolveProjectContext, surfaceApiError, takeFlagBool, takeFlagValue } from '../command-helpers.ts';
import { confirm } from '../prompts.ts';
import { terminalText } from '../terminal-text.ts';
import { C, help, status } from '../style.ts';

const HELP = help`Usage: kortix sync <subcommand> [options]

GitHub sync: a push to the repository's default branch updates the workspace
(config files as a config version, every other file in /Project), and a change
in Kortix becomes a commit on that branch. Off until an owner or admin turns
it on. For a workspace served from its config volume.

Subcommands:
  status             What the sync does now: on or off, the last common commit,
                     what waits, the files both sides changed, and the files it
                     leaves where they are.
  on [--yes]         Turn it on. While it is on, anyone who can push to the
                     repository can change agents, prompts and permissions in
                     this workspace, without access in Kortix, and anyone who
                     can edit the Project folder changes the repository. Asks
                     first; pass --yes where nobody can answer.
  off                Turn it off. Both sides keep what they have, and turning
                     it on again goes on from the last common state.
  run                Sync now (within about 20 s).
  confirm-deletes    Let the large delete that \`status\` names through: those
                     files are deleted on the other side too.

When both sides changed the same lines of a file, the newer change wins. The
other copy stays in history: \`status\` names its commit or config version.

Options:
  --json             Print the API answer.
  --workspace <id>   Act on this workspace (default: linked/default).
  --host <name>      Use this logged-in host.
`;

const PUSH_WARNING =
  'While GitHub sync is on, anyone who can push to the repository can change agents, prompts and permissions in this workspace, without access in Kortix. Anyone who can edit the Project folder changes the repository.';

const STATUS_TEXT: Record<GitSyncState['status'], string> = {
  off: 'off',
  starting: 'on: the first sync runs now',
  in_sync: 'on: in sync',
  syncing: 'on: changes are on their way',
  retrying: 'on: the last try failed; it tries again by itself',
  needs_attention: 'on: something waits for you',
};
const LEFT_OUT_TEXT: Record<string, string> = {
  secret: 'looks like it holds a secret',
  too_large: 'too large',
  workflow: 'a GitHub Actions file changes only in GitHub',
  config_path: 'at a path of the config; save it as config instead',
  no_repo_path: 'its name has no path in the repository',
  symlink: 'a symlink',
  submodule: 'a submodule',
  path_rejected: 'its name does not work on both sides',
  path_blocked: 'a file or folder with the same name is in the way',
  storage_refused: 'Files does not take this file',
  collision: 'two files end up at the same path',
};
const REASON_TEXT: Record<GitSyncState['conflicts'][number]['reason'], string> = {
  newer: 'the newer change won',
  edit_kept: 'deleted on one side and edited on the other: the edit stayed',
  invalid: "GitHub's copy did not validate",
};
const SIDE = { github: 'GitHub', kortix: 'Kortix' } as const;
const PATHS_SHOWN = 20;

const line = (text = '') => process.stdout.write(`${text}\n`);
const dim = (text: string) => `${C.dim}${text}${C.reset}`;

function paths(list: readonly string[], total = list.length): void {
  for (const path of list.slice(0, PATHS_SHOWN)) line(`    ${terminalText(path)}`);
  const more = total - Math.min(list.length, PATHS_SHOWN);
  if (more > 0) line(dim(`    and ${more} more`));
}

function printState(state: GitSyncState): void {
  line(`GitHub sync is ${STATUS_TEXT[state.status]}`);
  if (state.repository) line(dim(`  ${terminalText(state.repository)}, branch ${terminalText(state.branch ?? '')}`));
  if (state.commit_sha) line(dim(`  last common state: commit ${state.commit_sha.slice(0, 7)}${state.last_synced_at ? `, ${state.last_synced_at}` : ''}`));
  if (state.problem) {
    line(`\n${status.warn(terminalText(state.problem.message || state.problem.code))}`);
    if (!state.deletes) paths(state.problem.paths);
  }
  if (state.deletes) {
    const { from, count, total } = state.deletes;
    line(`\n  ${count} of ${total} files were deleted in ${SIDE[from]}. They stay in ${SIDE[from === 'github' ? 'kortix' : 'github']} until you run: kortix sync confirm-deletes`);
    paths(state.deletes.paths, count);
  }
  if (state.conflicts.length) {
    line('\n  Both sides changed:');
    for (const c of state.conflicts.slice(0, PATHS_SHOWN)) {
      const other = c.version_id ? `config version ${c.version_id}` : c.commit_sha ? `commit ${c.commit_sha.slice(0, 7)}` : null;
      line(`    ${terminalText(c.path)}  ${dim(`${SIDE[c.winner]}'s copy stayed (${REASON_TEXT[c.reason]})${other ? `; the other copy: ${other}` : ''}`)}`);
    }
  }
  if (state.left_out.total) {
    line(`\n  Not synced (${state.left_out.total}):`);
    for (const file of state.left_out.files.slice(0, PATHS_SHOWN)) line(`    ${terminalText(file.path)}  ${dim(LEFT_OUT_TEXT[file.reason] ?? file.reason)}`);
    const more = state.left_out.total - Math.min(state.left_out.files.length, PATHS_SHOWN);
    if (more > 0) line(dim(`    and ${more} more`));
  }
  if (state.enabled && !state.can_manage && state.status === 'needs_attention') line(dim('\n  An owner or admin sees the files and can act on them.'));
}

async function turnOn(client: ApiClient, base: string, yes: boolean): Promise<GitSyncState | number> {
  if (!yes) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) return fail(`${PUSH_WARNING} Pass --yes to turn it on.`);
    if (!(await confirm(`${PUSH_WARNING}\nTurn it on?`, false))) return 1;
  }
  return client.put<GitSyncState>(base, { enabled: true });
}

async function confirmDeletes(client: ApiClient, base: string): Promise<GitSyncState | number> {
  const { deletes, can_manage } = await client.get<GitSyncState>(base);
  if (!deletes) return fail('No delete waits for you: run kortix sync status.');
  if (!can_manage) return fail('An owner or admin of the workspace confirms a delete.');
  return client.post<GitSyncState>(`${base}/deletes/confirm`, { digest: deletes.digest });
}

export async function runSync(argv: string[]): Promise<number> {
  const helpCode = splitHelp(argv, HELP);
  if (helpCode !== null) return helpCode;
  const [sub, ...rest] = argv;
  let projectArg: string | undefined;
  let hostArg: string | undefined;
  try {
    projectArg = takeFlagValue(rest, ['--workspace', '--project']);
    hostArg = takeFlagValue(rest, ['--host']);
  } catch (err) {
    return fail((err as Error).message);
  }
  const json = takeFlagBool(rest, ['--json']);
  const yes = takeFlagBool(rest, ['--yes', '-y']);
  if (rest.length) return fail(`Unknown argument ${terminalText(rest[0]!)}. Run kortix sync --help.`);
  if (!['status', 'on', 'off', 'run', 'confirm-deletes'].includes(sub ?? '')) {
    process.stderr.write(`${status.err(`unknown subcommand "${terminalText(sub ?? '')}"`)}\n\n${HELP}`);
    return 2;
  }
  const ctx = await resolveProjectContext({ projectArg, hostArg });
  if (!ctx) return 1;
  const base = `/workspaces/${ctx.projectId}/git/sync`;
  try {
    if (sub === 'run') {
      const result = await ctx.client.post<{ status: 'due' }>(`${base}/run`);
      if (json) emitJson(result);
      else line(status.ok('The sync runs within about 20 seconds. See it with: kortix sync status'));
      return 0;
    }
    const state =
      sub === 'on'
        ? await turnOn(ctx.client, base, yes)
        : sub === 'off'
          ? await ctx.client.put<GitSyncState>(base, { enabled: false })
          : sub === 'confirm-deletes'
            ? await confirmDeletes(ctx.client, base)
            : await ctx.client.get<GitSyncState>(base);
    if (typeof state === 'number') return state;
    if (json) emitJson(state);
    else printState(state);
    return 0;
  } catch (err) {
    return surfaceApiError(err);
  }
}
