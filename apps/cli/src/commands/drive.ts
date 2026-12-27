import { openAsBlob } from 'node:fs';
import { PROJECT_FOLDER_DIR } from '@kortix/shared';
import {
  deleteDriveFile,
  type Drive,
  driveAccessRefusal,
  driveListOnlyRefusal,
  driveWriteHeld,
  type FolderAccessView,
  type FolderGrant,
  getFolderAccess,
  getProjectDrive,
  listDriveFileVersions,
  listDriveFolder,
  makeDriveFolder,
  moveDriveFile,
  readDriveFile,
  shareFolder,
  unshareFolder,
  uploadDriveFile,
} from '@kortix/sdk';
import { withKortixScope } from '../api/sdk.ts';
import { splitHelp } from '../command-argv.ts';
import {
  emitJson,
  fail,
  missing,
  resolveProjectContext,
  surfaceApiError,
  takeFlagBool,
  takeFlagValue,
} from '../command-helpers.ts';
import { HeldChangeError } from '../held-change.ts';
import { C, help, pad, status } from '../style.ts';
import { terminalName, terminalText } from '../terminal-text.ts';
import { machineErrors, writeMachineError } from '../token-denial.ts';
import { type DriveVerb, driveRefusalLine, resolveSharePrincipal, type SharePrincipal, shareRequest, sharedWith } from './drive-share.ts';

const HELP = help`Usage: kortix drive <subcommand> [options]

The workspace's Files: one drive of folders. You reach your own folder
(/Users/<name>) and the Drive of each agent you may use (/Agents/<agent>).
Where Drive-style access is on, Files also holds the workspace's config in
one folder, /Config, path for path as in the repository: /Config/kortix.yaml,
/Config/agents/<name>.yaml (one file per agent), /Config/skills/<name>.
Every command acts as you, with your access. Inside a session it acts as the
person who started the session, and works only in their own private session.

Subcommands:
  ls [<path>]                       List a folder (default: the top of Files).
  cat <path> [--at <id>] [--show-etag]
                                    Print a file's bytes: now, or as a version of
                                    \`history\` had them. --show-etag names the
                                    version read, on stderr, for \`put --etag\`.
  history <path> [--before <id>] [--limit <n>]
                                    List the versions of a file in a live folder,
                                    newest first, for about 7 days: every write
                                    counts, a shell command's in a session too. To
                                    bring one back: \`kortix drive cat <path> --at
                                    <id> > old.md\`, then put what you need.
  put <local> <path> [--etag <v>]   Upload a local file to <path>. Any size: a file
                                    over 64 MiB goes up in 1 MiB blocks, read from
                                    disk as they are sent. With --etag, a file
                                    someone changed since you read it is left as
                                    it is, and the command fails.
                                    \`~\` is your own folder: \`kortix drive put
                                    report.md "~/From sessions/<title>/report.md"\`.
  mkdir <path>                      Create a folder.
  mv <from> <to>                    Move or rename a file or folder.
  rm <path> [-r]                    Delete a file, or a folder with -r.
  access <path>                     Show who has access to a path: each share
                                    with its id, and on a config path its
                                    general access. Access Kortix gives has no
                                    id and no share to stop: Workspace (/Project) follows
                                    the repository.
  share <path> --agent <name> | --user <email|id> | --team <name|id>
        [--level read|write|manage] Give an agent, a person or a team access
                                    (default: read). An agent's sessions mount
                                    a Files folder shared with it.
  share <path> --everyone | --role <key|id> [--level list|read|write|manage]
                                    Set a config path's general access: what
                                    everyone in the workspace gets there, or
                                    what everyone with a role gets on /Config
                                    or on a file or folder directly in it.
                                    On a Files folder: --everyone --level list
                                    only. "No access" is unshare of the row.
  unshare <path> <grantId>          Stop one share or general access row (the
                                    id from \`access\`).

Options:
  -r, --recursive    rm: delete a folder and everything in it.
  --agent <name>     share: one of the workspace's agents.
  --user <email|id>  share: a person of the workspace.
  --team <name|id>   share: a team of the account.
  --role <key|id>    share: a workspace role (manager, or a custom role's key).
  --everyone         share: everyone in the workspace (general access).
  --level <level>    share: read (default), write or manage; list (names
                     only) for --everyone or --role.
  --write            share: the same as --level write.
  --json             Emit the API payload as JSON.
  --workspace <id>   Operate on this workspace id (default: linked).
  --host <name>      Operate against a non-default Kortix host.
  -h, --help         Show this help.

Sharing needs manage on the path. A Files folder is shared with agents only: a
person reaches it through an agent they may use. Where Drive-style access is
on, a config path is also shared with a person or a team, and its general
access says what everyone in the workspace, or everyone with a role, gets
there. Workspace owners and admins manage every config path. A config change
on a path you may only read is not saved: it becomes a suggestion that a
person with write accepts (kortix cr ls --suggestions), and the command
prints its change request and exits 3. Where Drive-style access is on,
everyone in the workspace can list each ordinary folder and /Config by
default ("Can list", \`list\` in \`ls\`): they see names and open nothing.
Opening such an item fails with the \`kortix access ask\` command to send. A
Files folder is not otherwise shared with the whole workspace. Sharing from
inside a session works only in your own private session, and never on a
config path.
`;

/** Paths in Files are absolute: `Agents/sales/x` means `/Agents/sales/x`. */
const abs = (p: string) => (p.startsWith('/') ? p : `/${p}`);

/**
 * A path in Files: absolute, and `~` (alone or as `~/…`) is the caller's own
 * folder, `/Users/<name>` (My files). Throws when the caller has none.
 */
export function drivePath(p: string, personalFolder: string | null): string {
  if (p !== '~' && !p.startsWith('~/')) return abs(p);
  if (!personalFolder) throw new Error('You have no folder of your own in Files, so ~ names no folder. Pass a full path.');
  return `${abs(personalFolder).replace(/\/+$/, '')}${p.slice(1)}`;
}

export async function runDrive(argv: string[]): Promise<number> {
  const helpCode = splitHelp(argv, HELP);
  if (helpCode !== null) return helpCode;

  const sub = argv[0];
  const rest = argv.slice(1);
  let projectFlag: string | undefined;
  let hostFlag: string | undefined;
  let user: string | undefined;
  let team: string | undefined;
  let agent: string | undefined;
  let role: string | undefined;
  let level: string | undefined;
  let everyone = false;
  let write = false;
  let recursive = false;
  let json = false;
  let at: string | undefined;
  let before: string | undefined;
  let limit: string | undefined;
  let etag: string | undefined;
  let showEtag = false;
  try {
    projectFlag = takeFlagValue(rest, ['--project', '--workspace']);
    hostFlag = takeFlagValue(rest, ['--host']);
    user = takeFlagValue(rest, ['--user']);
    team = takeFlagValue(rest, ['--team']);
    agent = takeFlagValue(rest, ['--agent']);
    role = takeFlagValue(rest, ['--role']);
    level = takeFlagValue(rest, ['--level']);
    everyone = takeFlagBool(rest, ['--everyone']);
    write = takeFlagBool(rest, ['--write']);
    recursive = takeFlagBool(rest, ['-r', '--recursive']);
    json = takeFlagBool(rest, ['--json']);
    at = takeFlagValue(rest, ['--at']);
    before = takeFlagValue(rest, ['--before']);
    limit = takeFlagValue(rest, ['--limit']);
    etag = takeFlagValue(rest, ['--etag']);
    showEtag = takeFlagBool(rest, ['--show-etag']);
  } catch (err) {
    return fail((err as Error).message);
  }
  const [a, b] = rest.filter((x) => !x.startsWith('-'));
  // A share's usage errors exit 2 before any call.
  const share = sub === 'share' ? shareRequest({ agent, user, team, role, everyone, write, level }) : null;
  if (share && !a) return missing('a folder path');
  if (share && 'error' in share) return fail(share.error);
  const ctx = await resolveProjectContext({ projectArg: projectFlag, hostArg: hostFlag });
  if (!ctx) return 1;

  // What a refusal names: the path the person gave, the call, and the principal of a share.
  // A read (ls, cat, access) prints its error as before: the refusals below are of sharing and writes.
  const verb: DriveVerb | null = sub === 'share' ? 'share' : sub === 'unshare' ? 'unshare' : WRITES.has(sub ?? '') ? 'write' : null;
  let refused: { path: string; verb: DriveVerb; principal?: SharePrincipal } = { path: (sub === 'put' ? b : a) ?? '/', verb: verb ?? 'write' };
  try {
    return await withKortixScope(ctx.auth, async () => {
      const drive = await getProjectDrive(ctx.projectId);
      const id = drive.driveId;
      const abs = (p: string) => drivePath(p, drive.personalFolder);
      // `put <local> <path>` names its Files path second.
      const named = sub === 'put' ? b : a;
      if (named) refused = { ...refused, path: abs(named) };
      const done = (payload: unknown, line: string) => {
        if (json) emitJson(payload);
        else process.stdout.write(`${status.ok(line)}\n`);
        return 0;
      };
      switch (sub) {
        case 'ls':
          return driveLs(drive, abs(a ?? '/'), json);
        case 'cat': {
          if (!a) return missing('a file path');
          const { blob, version } = await readDriveFile(id, abs(a), undefined, at ? { at } : undefined);
          if (showEtag) process.stderr.write(`etag: ${version ?? 'none'}\n`);
          process.stdout.write(new Uint8Array(await blob.arrayBuffer()));
          return 0;
        }
        case 'history':
          if (!a) return missing('a file path');
          return driveHistory(id, abs(a), { ...(before ? { before } : {}), ...(limit ? { limit: Number(limit) } : {}) }, json);
        case 'put': {
          if (!a || !b) return missing('a local file and a path in Files');
          // A file-backed Blob: the SDK reads it one block at a time, never whole.
          const file = await openAsBlob(a);
          const result = await uploadDriveFile(id, abs(b), file, { ifMatch: etag, onProgress: json ? undefined : uploadProgress(a) });
          return done(result, `Uploaded ${a} to ${abs(b)} (${megabytes(file.size)})`);
        }
        case 'mkdir':
          if (!a) return missing('a folder path');
          return done(await makeDriveFolder(id, abs(a)), `Created ${abs(a)}`);
        case 'mv':
          if (!a || !b) return missing('a source and a destination path');
          return done(await moveDriveFile(id, abs(a), abs(b)), `Moved ${abs(a)} to ${abs(b)}`);
        case 'rm':
          if (!a) return missing('a path');
          await deleteDriveFile(id, abs(a), { recursive });
          return done({ path: abs(a), deleted: true }, `Deleted ${abs(a)}`);
        case 'access':
          if (!a) return missing('a folder path');
          return driveAccess(id, abs(a), json);
        case 'share': {
          if (!share || 'error' in share || !a) return 2;
          const principal = await resolveSharePrincipal(id, share.kind, share.value);
          refused = { ...refused, principal };
          // The workspace's general access names no principal id.
          const who = principal.type === 'workspace' ? { principalType: principal.type } : { principalType: principal.type, principalId: principal.id };
          const result = await shareFolder(id, { path: abs(a), ...who, level: share.level });
          return done(result, `Shared ${terminalName(abs(a))} with ${sharedWith(principal)} (${share.level})`);
        }
        case 'unshare':
          if (!a || !b) return missing('a folder path and a grant id (from `kortix drive access`)');
          return done(await unshareFolder(id, b), `Stopped share ${b} on ${abs(a)}`);
        default:
          process.stderr.write(`${status.err(`unknown subcommand "${sub}"`)}\n\n${HELP}`);
          return 2;
      }
    });
  } catch (err) {
    // A config write the API held as a suggestion: nothing saved, the change request, exit 3.
    const held = driveWriteHeld(err);
    if (held) return surfaceApiError(new HeldChangeError(held));
    // "Can list" (AD82): the item shows by name only; the API's sentence names the `kortix access ask` command.
    // One line: the path in it is another member's choice, so each break and escape sequence prints as '?'.
    const listOnly = driveListOnlyRefusal(err);
    if (listOnly) return refuse(403, 'list_only', terminalName(listOnly.message || `Ask for access: ${listOnly.ask}`));
    const refusal = verb ? driveAccessRefusal(err) : null;
    if (refusal) return refuse(refusal.status, refusal.code, driveRefusalLine(refusal, refused));
    return surfaceApiError(err);
  }
}

/** The subcommands that write Files: their refusals print as one sentence ({@link driveRefusalLine}). */
const WRITES: ReadonlySet<string> = new Set(['put', 'mkdir', 'mv', 'rm']);

/** A refusal: one plain sentence on stderr (one JSON line when a program reads errors), exit 1. */
function refuse(httpStatus: number | undefined, code: string, line: string): number {
  if (machineErrors()) {
    writeMachineError({ kind: httpStatus === 403 ? 'denied' : 'failed', ...(httpStatus ? { status: httpStatus } : {}), code, message: line });
  } else {
    process.stderr.write(`${status.err(line)}\n`);
  }
  return 1;
}

const megabytes = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;

/** Progress on stderr, one line redrawn at most every 200 ms; nothing when stderr is not a terminal. */
function uploadProgress(local: string): ((sent: number, total: number) => void) | undefined {
  if (!process.stderr.isTTY) return undefined;
  const started = Date.now();
  let drawn = 0;
  return (sent, total) => {
    const now = Date.now();
    if (sent < total && now - drawn < 200) return;
    drawn = now;
    const rate = sent / Math.max(1, (now - started) / 1000);
    const line = `  ${local}: ${megabytes(sent)} / ${megabytes(total)} (${Math.floor((sent / total) * 100)}%) ${megabytes(rate)}/s`;
    process.stderr.write(`\r${line}\x1b[K${sent >= total ? '\n' : ''}`);
  };
}

async function driveLs(drive: Drive, path: string, json: boolean): Promise<number> {
  const folder = await listDriveFolder(drive.driveId, path);
  if (json) {
    emitJson(folder);
    return 0;
  }
  if (folder.entries.length === 0) {
    process.stdout.write(`  ${C.dim}${path} is empty.${C.reset}\n`);
    return 0;
  }
  // An entry name is another member's choice: each escape sequence and line break prints as '?'.
  for (const e of folder.entries) {
    const name = terminalName(e.type === 'dir' ? `${e.name}/` : e.name);
    process.stdout.write(`  ${pad(name, 40)} ${C.faded}${terminalName(String(e.access))}${e.shared ? ' · shared' : ''}${C.reset}\n`);
  }
  return 0;
}

async function driveHistory(driveId: string, path: string, opts: { before?: string; limit?: number }, json: boolean): Promise<number> {
  const history = await listDriveFileVersions(driveId, path, opts);
  if (json) {
    emitJson(history);
    return 0;
  }
  for (const v of history.versions) {
    const what = v.deleted ? 'deleted' : `${pad(new Date(v.mtime).toISOString(), 26)} ${v.size} bytes`;
    process.stdout.write(`  ${v.id}  ${what}\n`);
  }
  const last = history.versions.at(-1);
  if (!history.complete && last) process.stdout.write(`  ${C.dim}Older versions: kortix drive history ${terminalName(path)} --before ${last.id}${C.reset}\n`);
  return 0;
}

async function driveAccess(driveId: string, path: string, json: boolean): Promise<number> {
  const view = await getFolderAccess(driveId, path);
  if (json) {
    emitJson(view);
    return 0;
  }
  process.stdout.write(`  ${C.dim}${terminalName(view.path)} · your access: ${terminalName(String(view.access))}${C.reset}\n`);
  // A config path of a workspace that stores general access (A2.12): its rows, then each grant.
  if (view.general) {
    process.stdout.write(`  General access (workspace owners and admins manage every config path):\n`);
    for (const r of view.general) {
      const from = r.inherited ? ` ${C.faded}(from ${terminalName(r.path)})${C.reset}` : '';
      process.stdout.write(`  ${pad(GENERAL_KIND[r.principalType] ?? 'role', 8)} ${pad(terminalName(r.label), 32)} ${pad(r.level, 7)} ${C.faded}${r.grantId}${C.reset}${from}\n`);
    }
  }
  // A config path (`path_access` on) before general access is stored: the role rule.
  else if (view.generalAccess) process.stdout.write(`  ${generalAccessLine(view.generalAccess)}\n`);
  const configPath = !!view.general || !!view.generalAccess;
  const width = view.general ? 8 : 7;
  for (const g of view.grants) {
    const from = g.inherited ? ` ${C.faded}(from ${terminalName(g.path)})${C.reset}` : '';
    const kind = configPath ? `${pad(GRANT_KIND[g.principalType], width)} ` : '';
    process.stdout.write(`  ${kind}${pad(terminalName(g.label), 32)} ${pad(g.level, 7)} ${C.faded}${g.grantId ?? derivedFrom(g)}${C.reset}${from}\n`);
  }
  return 0;
}

/** The word `drive access` prints for a general access row's audience. */
const GENERAL_KIND: Record<string, string> = { workspace: 'everyone', role: 'role' };

/**
 * Why a grant Kortix derives (`grantId: null`) exists, printed in place of its
 * id: no stored row, so `drive unshare` cannot take it.
 */
function derivedFrom(g: FolderGrant): string {
  const inProjectFolder = g.path === PROJECT_FOLDER_DIR || g.path.startsWith(`${PROJECT_FOLDER_DIR}/`);
  return inProjectFolder ? 'follows the repository' : 'given by Kortix';
}

/** The word `drive access` prints for a grant's principal on a config path. */
const GRANT_KIND: Record<FolderGrant['principalType'], string> = { user: 'person', group: 'team', agent: 'agent', project: 'workspace' };

/** What a level lets its holder do, as a verb. */
const LEVEL_VERB = { read: 'reads', write: 'writes', manage: 'manages' } as const;

/** The role rule of a config path (`path_access` on). */
type FolderGeneralAccess = NonNullable<FolderAccessView['generalAccess']>;

/** What the role rule gives everyone else in the workspace (a plain member): `others`. */
const OTHERS_CLAUSE: Record<FolderGeneralAccess['others'], string> = {
  read: 'everyone else in the workspace reads it',
  none: "nobody else in the workspace can open it without a grant or a role that reads the workspace's files",
};

/** The role rule of a config path, as one sentence. */
function generalAccessLine(general: FolderGeneralAccess): string {
  const action = terminalText(general.action);
  const others = OTHERS_CLAUSE[general.others] ?? `everyone else in the workspace: ${terminalText(String(general.others))}`;
  return `General access: who holds ${action} ${LEVEL_VERB[general.level] ?? terminalText(general.level)} it; ${others}.`;
}
