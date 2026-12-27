/**
 * Import workspaces' config from git into their config volumes, in a batch
 * (Config Volume Plan P3.2). The same import as the operator route
 * `POST /v1/admin/api/projects/:id/config-volume/import`, without its bound
 * of 500 files and 25 MB. Safe to re-run: a workspace already imported writes
 * nothing.
 *
 * Run from `apps/api`, against ONE environment's database and Platinum:
 *
 *   dotenvx run -f .env.<env> -- bun run src/scripts/config-volume-import.ts [options] <project id>…
 *   dotenvx run -f .env.<env> -- bun run src/scripts/config-volume-import.ts [options] --file ids.txt
 *
 * To turn `config_volume` on, use `--switch`: it is the whole switch. The
 * default import and `--project-folder` are its parts, for a repair by hand.
 *
 * Options:
 *   --switch              turn `config_volume` on: the config to the config volume, every other file
 *                         to `/Project`, the agents into their own files, the access, then the flag
 *                         (and `path_access`, unless it is stored off). A refusal leaves the flag off
 *                         and the workspace as it was. The admin route does the same for at most 500
 *                         config files and its folder bounds. `--dry-run` writes nothing and names
 *                         every refusal at once; a run makes the same plan first and answers the same.
 *                         A manifest in an old format is converted in a version of its own first: a
 *                         record names `converted_from` (1 or 2) and `converted` (the paths it rewrites
 *                         and deletes, and what the current format has no place for).
 *                         On already: what is missing is copied (`healed`). A record names
 *                         `step: "switch"`, its state (`would_switch`, `would_heal`, `switched`,
 *                         `healed`, `already_switched`, `refused`, `failed`), its refusals with paths,
 *                         its counts, the left-out files, how many open change requests got a note, and
 *                         `github_sync`: `off` says that later pushes to the repository do not come in.
 *                         With `--one-tree` the workspace ends on one tree in the same run, and
 *                         `step` is `switch_one_tree`: nothing starts when either part refuses. State
 *                         `config_switched`: the second part did not end; the workspace works on
 *                         `/Project`, and another run goes on from there.
 *   --off                 turn `config_volume` off: the repository first gets every change made while it
 *                         was on. `config_off_not_in_git` when it cannot. No `--dry-run`. `step: "off"`.
 *   --leave-behind        with `--off`: turn it off although the repository lacks changes. They stay in the
 *                         config volume and in `/Project`, and the record names them.
 *   --file <path>         one project id per line (blank lines and `#` comments are skipped)
 *   --dry-run             classify and size the config at the tip, and answer what the import
 *                         would (`would_import` or the refusal code). No volume, no Platinum call,
 *                         no write. The census: totals per code and per class.
 *   --out <path>          append one JSON line per workspace: id, state, code, git sha, version id,
 *                         counts (per class, links, content links, executables, modes the volume
 *                         listing did not confirm), bytes, duration; a refusal's paths and parse
 *                         error; a failure's error class and code (a read-back that differs also
 *                         names its version and paths). No record holds file text, a repository
 *                         URL or an error message. A re-run with the same file skips the
 *                         workspaces it records as done (`imported` / `already_imported`; in a dry
 *                         run, `would_import`). A line that is not a whole record (a run stopped
 *                         while writing it) is skipped with a warning on standard error: that
 *                         workspace runs again.
 *   --max-failures <n>    stop starting workspaces once n were refused or failed
 *   --concurrency <n>     workspaces in flight (default 2)
 *   --project-folder      run the project folder import instead (Config Volume Plan P6.1, the
 *                         route `POST /v1/admin/api/projects/:id/project-folder/import`): every
 *                         non-config path of the tip goes to `/Project` on the project drive. Run it
 *                         after the config import: it refuses `config_volume_missing` and
 *                         `config_import_stale` otherwise. Its bound per workspace is
 *                         `PROJECT_FOLDER_IMPORT_SCRIPT_LIMITS` (100,000 files, 2 GiB), not the
 *                         route's. `--dry-run` writes nothing and answers the census. A record
 *                         names `step: "project_folder"`, its state (`copied`, `already_copied`,
 *                         `would_copy`, `refused`, `failed`), its counts and its skipped and
 *                         uncopyable paths (at most 200 each); a re-run skips the workspaces it
 *                         records as done for this step.
 *   --one-tree            turn `config_one_tree` on (One Tree Plan P5): every file of `/Project`
 *                         moves to its repository path on the config volume, `/Project/Memory` to
 *                         `/Memory`, with the access on them. Run it after `--project-folder`. The
 *                         flag's operator route does the same for at most 500 files and 25 MB.
 *                         `--dry-run` writes nothing and names every refusal at once. A record
 *                         names `step: "one_tree"`, its state (`moved`, `already_moved`,
 *                         `would_move`, `refused`, `failed`), its counts, collisions and left-out
 *                         files. `/Project` stays in storage, hidden, as the backup.
 *   --accept-left-out     with `--switch` or `--one-tree`: switch although some files cannot move (over the
 *                         size limit, a symlink whose content does not move, a path the store refuses).
 *                         Git, or the backup, keeps them.
 *
 * Standard output: one line per workspace with only its id, state, code and
 * counts (no repository URL, no file path, no error text), then the totals
 * per state, per code and per class, and of content links and unconfirmed
 * modes. A failure's code is stable (`configImportFailure`): a git, Platinum
 * or database code, never a message. Log lines go to standard error
 * (`LOG_LEVEL` defaults to `warn` here). Exit code 0: every workspace done;
 * 1: any refusal or failure; 2: usage.
 */
import { appendFile, readFile } from 'node:fs/promises';

const USAGE =
  'usage: bun run src/scripts/config-volume-import.ts [--dry-run] [--switch [--one-tree] [--accept-left-out] | --off [--leave-behind] | --project-folder | --one-tree [--accept-left-out]] [--out <file.jsonl>] [--max-failures <n>] [--concurrency <n>] (<project id>… | --file <ids.txt>)';

type State = 'imported' | 'already_imported' | 'would_import' | 'copied' | 'already_copied' | 'would_copy' | 'refused' | 'failed' | 'skipped';

interface Args {
  ids: string[];
  dryRun: boolean;
  projectFolder: boolean;
  whole: boolean;
  off: boolean;
  leaveBehind: boolean;
  oneTree: boolean;
  acceptLeftOut: boolean;
  out: string | null;
  maxFailures: number;
  concurrency: number;
}

/** The arguments, or null for a usage error. */
async function parseArgs(argv: string[]): Promise<Args | null> {
  const args: Args = { ids: [], dryRun: false, projectFolder: false, whole: false, off: false, leaveBehind: false, oneTree: false, acceptLeftOut: false, out: null, maxFailures: Infinity, concurrency: 2 };
  const count = (value: string | undefined) => (value && /^\d+$/.test(value) && Number(value) > 0 ? Number(value) : null);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--project-folder') args.projectFolder = true;
    else if (arg === '--switch') args.whole = true;
    else if (arg === '--off') args.off = true;
    else if (arg === '--leave-behind') args.leaveBehind = true;
    else if (arg === '--one-tree') args.oneTree = true;
    else if (arg === '--accept-left-out') args.acceptLeftOut = true;
    else if (arg === '--out') {
      args.out = argv[++i] ?? null;
      if (!args.out) return null;
    } else if (arg === '--max-failures' || arg === '--concurrency') {
      const n = count(argv[++i]);
      if (n === null) return null;
      if (arg === '--max-failures') args.maxFailures = n;
      else args.concurrency = n;
    } else if (arg === '--file') {
      const path = argv[++i];
      if (!path) return null;
      const text = await readFile(path, 'utf8');
      args.ids.push(...text.split('\n').map((line) => line.replace(/#.*/, '').trim()).filter(Boolean));
    } else if (arg.startsWith('--')) return null;
    else args.ids.push(arg);
  }
  if (args.projectFolder && (args.oneTree || args.whole)) return null;
  if (args.off && (args.whole || args.oneTree || args.projectFolder || args.dryRun)) return null;
  if ((args.acceptLeftOut && !args.oneTree && !args.whole) || (args.leaveBehind && !args.off)) return null;
  args.ids = [...new Set(args.ids)];
  return args.ids.length ? args : null;
}

/** The states that end a step: of a dry run, then of a run. */
const DONE_STATES = {
  config: ['would_import', 'imported', 'already_imported'],
  project_folder: ['would_copy', 'copied', 'already_copied'],
  one_tree: ['would_move', 'moved', 'already_moved'],
  switch: ['would_switch', 'switched', 'healed', 'already_switched'],
  switch_one_tree: ['would_switch', 'switched', 'healed', 'already_switched'],
  off: ['', 'switched_off', 'already_off'],
} as const;

/**
 * The ids the result file records as done for this mode and step, and whether
 * the file ends inside a line (a run stopped while writing it). A line that is
 * not a whole JSON record is skipped with a warning on standard error. A
 * record without `step` is the config import's.
 */
async function doneIds(out: string | null, dryRun: boolean, step: keyof typeof DONE_STATES = 'config'): Promise<{ done: Set<string>; openLine: boolean }> {
  const done = new Set<string>();
  if (!out) return { done, openLine: false };
  let text = '';
  try {
    text = await readFile(out, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { done, openLine: false };
    throw err;
  }
  text.split('\n').forEach((line, index) => {
    if (!line.trim()) return;
    let record: { project_id?: string; state?: string; dry_run?: boolean; step?: string };
    try {
      record = JSON.parse(line);
    } catch {
      console.error(`${out}: line ${index + 1} is not a whole record (a run stopped while writing it); skipped, its workspace runs again`);
      return;
    }
    if ((record.step ?? 'config') !== step) return;
    const [would, ...real] = DONE_STATES[step];
    const finished = dryRun ? record.dry_run === true && (record.state === would || (step.startsWith('switch') && record.state === 'would_heal')) : record.dry_run !== true && (real as readonly string[]).includes(record.state ?? '');
    if (record.project_id && finished) done.add(record.project_id);
  });
  return { done, openLine: text.length > 0 && !text.endsWith('\n') };
}

async function main(): Promise<number> {
  const args = await parseArgs(process.argv.slice(2));
  if (!args) {
    console.error(USAGE);
    return 2;
  }
  // Before the API modules load: their info log lines would share standard output.
  process.env.LOG_LEVEL ??= 'warn';
  if (args.projectFolder) return projectFolderMain(args);
  if (args.whole || args.off) return switchMain(args);
  if (args.oneTree) return oneTreeMain(args);
  const { loadConfigImport } = await import('../projects/surface');
  const { mapWithConcurrency } = await import('../shared/map-with-concurrency');
  const m = await loadConfigImport();
  const { done, openLine } = await doneIds(args.out, args.dryRun);
  // The next record starts on a line of its own.
  if (args.out && openLine) await appendFile(args.out, '\n');

  const states = new Map<State, number>();
  const codes = new Map<string, number>();
  const classes = { manifest: 0, convention: 0, reference: 0, closure: 0, tree: 0 };
  const totals = { content_links: 0, modes_unconfirmed: 0 };
  let failures = 0;
  const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);

  await mapWithConcurrency(args.ids, args.concurrency, async (id) => {
    if (done.has(id) || failures >= args.maxFailures) {
      bump(states as Map<string, number>, 'skipped');
      console.log(`${id}  skipped`);
      return;
    }
    const start = performance.now();
    let record: Record<string, unknown>;
    try {
      const r = await m.importWorkspaceConfigFromGit(id, { dryRun: args.dryRun, actor: { via: 'script', userId: null } });
      for (const key of Object.keys(classes) as Array<keyof typeof classes>) classes[key] += r.classes[key];
      totals.content_links += r.content_links;
      totals.modes_unconfirmed += r.modes_unconfirmed;
      record = {
        state: r.status,
        code: null,
        git_sha: r.git_sha,
        version_id: r.version_id,
        files: r.files,
        bytes: r.bytes,
        changed_files: r.changed_files,
        classes: r.classes,
        links: r.links,
        content_links: r.content_links,
        executables: r.executables,
        modes_unconfirmed: r.modes_unconfirmed,
      };
    } catch (err) {
      failures++;
      if (err instanceof m.ConfigImportRefusedError) {
        const { git_sha, last_good_commit, paths, limit_bytes, parse_error } = err.detail;
        record = { state: 'refused', code: err.code, git_sha: git_sha ?? null, last_good_commit: last_good_commit ?? null, paths: paths ?? [], limit_bytes: limit_bytes ?? null, parse_error: parse_error ?? null };
      } else if (err instanceof m.ConfigFileTooLargeError) {
        record = { state: 'refused', code: 'config_import_file_too_large', paths: err.paths, limit_bytes: err.limitBytes };
      } else {
        // The class and a stable code; the verify failure also names its version and paths.
        record = { state: 'failed', ...m.configImportFailure(err), ...(err instanceof m.ConfigImportVerifyError ? { version_id: err.versionId, paths: err.paths.slice(0, 200) } : {}) };
      }
    }
    const state = record.state as State;
    const duration_ms = Math.round(performance.now() - start);
    bump(states as Map<string, number>, state);
    if (record.code) bump(codes, String(record.code));
    const counts =
      record.files === undefined
        ? ''
        : `  files ${record.files}  bytes ${record.bytes}  changed ${record.changed_files}  ${Object.entries(record.classes as object).map(([k, v]) => `${k} ${v}`).join('  ')}  content_links ${record.content_links}  modes_unconfirmed ${record.modes_unconfirmed}`;
    console.log(`${id}  ${state}${record.code ? `  ${record.code}` : ''}${counts}  ${duration_ms} ms`);
    if (args.out) await appendFile(args.out, `${JSON.stringify({ project_id: id, dry_run: args.dryRun, ...record, duration_ms, at: new Date().toISOString() })}\n`);
  });

  const line = (map: Map<string, number>) => [...map.entries()].sort().map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
  console.log(`total ${args.ids.length}${args.dryRun ? ' (dry run)' : ''}: ${line(states as Map<string, number>)}`);
  console.log(`codes: ${line(codes)}`);
  console.log(`classes: ${Object.entries(classes).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  console.log(`content links: ${totals.content_links}, modes unconfirmed: ${totals.modes_unconfirmed}`);
  if (!args.dryRun) {
    const { shutdownAuditEvents } = await import('../shared/audit');
    await shutdownAuditEvents();
  }
  return failures ? 1 : 0;
}

/** `--project-folder`: the project folder import of each workspace (the route's step, with the script's bound). */
async function projectFolderMain(args: Args): Promise<number> {
  const { loadProjectFolderImport } = await import('../projects/surface');
  const { mapWithConcurrency } = await import('../shared/map-with-concurrency');
  const m = await loadProjectFolderImport();
  const { done, openLine } = await doneIds(args.out, args.dryRun, 'project_folder');
  if (args.out && openLine) await appendFile(args.out, '\n');

  const states = new Map<string, number>();
  const codes = new Map<string, number>();
  const totals = { copied: 0, copied_bytes: 0, unchanged: 0, skipped: 0, uncopyable: 0 };
  let failures = 0;
  const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);

  await mapWithConcurrency(args.ids, args.concurrency, async (id) => {
    if (done.has(id) || failures >= args.maxFailures) {
      bump(states, 'skipped');
      console.log(`${id}  skipped`);
      return;
    }
    const start = performance.now();
    let record: Record<string, unknown>;
    try {
      const r = await m.importProjectFolderFromGit(id, { limits: m.PROJECT_FOLDER_IMPORT_SCRIPT_LIMITS, dryRun: args.dryRun, actor: { via: 'script', userId: null } });
      totals.copied += r.copied.files;
      totals.copied_bytes += r.copied.bytes;
      totals.unchanged += r.unchanged.files;
      totals.skipped += r.skipped.files;
      totals.uncopyable += r.uncopyable.files;
      record = {
        state: r.status,
        code: null,
        git_sha: r.git_sha,
        drive_id: r.drive_id,
        config_version_id: r.config_version_id,
        census: r.census,
        copied: r.copied.files,
        copied_bytes: r.copied.bytes,
        unchanged: r.unchanged.files,
        skipped: r.skipped.files,
        skipped_paths: r.skipped.paths,
        uncopyable: r.uncopyable.files,
        uncopyable_reasons: r.uncopyable.reasons,
        uncopyable_paths: r.uncopyable.paths,
        executables: r.executables,
        proof: r.proof,
      };
    } catch (err) {
      failures++;
      if (err instanceof m.ProjectFolderImportRefusedError || err instanceof m.ConfigImportRefusedError) {
        const detail = err.detail as { git_sha?: string; paths?: string[]; limit_bytes?: number };
        record = { state: 'refused', code: err.code, git_sha: detail.git_sha ?? null, paths: detail.paths ?? [], limit_bytes: detail.limit_bytes ?? null };
      } else {
        record = { state: 'failed', ...m.projectFolderImportFailure(err), ...(err instanceof m.ProjectFolderVerifyError ? { paths: err.paths.slice(0, m.PROJECT_FOLDER_ANSWER_PATHS) } : {}) };
      }
    }
    const state = String(record.state);
    const duration_ms = Math.round(performance.now() - start);
    bump(states, state);
    if (record.code) bump(codes, String(record.code));
    const census = record.census as Record<string, { files: number }> | undefined;
    const counts =
      record.copied === undefined
        ? ''
        : `  copied ${record.copied}  unchanged ${record.unchanged}  skipped ${record.skipped}  uncopyable ${record.uncopyable}  volume ${census!.volume!.files}  memory ${census!.drive_memory!.files}  apps ${census!.drive_apps!.files}  other ${census!.drive_other!.files}`;
    console.log(`${id}  ${state}${record.code ? `  ${record.code}` : ''}${counts}  ${duration_ms} ms`);
    if (args.out) {
      await appendFile(args.out, `${JSON.stringify({ project_id: id, step: 'project_folder', dry_run: args.dryRun, ...record, duration_ms, at: new Date().toISOString() })}\n`);
    }
  });

  const line = (map: Map<string, number>) => [...map.entries()].sort().map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
  console.log(`total ${args.ids.length}${args.dryRun ? ' (dry run)' : ''}: ${line(states)}`);
  console.log(`codes: ${line(codes)}`);
  console.log(`files: copied ${totals.copied} (${totals.copied_bytes} bytes), unchanged ${totals.unchanged}, skipped ${totals.skipped}, uncopyable ${totals.uncopyable}`);
  if (!args.dryRun) {
    const { shutdownAuditEvents } = await import('../shared/audit');
    await shutdownAuditEvents();
  }
  return failures ? 1 : 0;
}

/** `--one-tree`: the switch to one tree of each workspace, without the route's bound. */
async function oneTreeMain(args: Args): Promise<number> {
  const { runOneTreeBatch } = await import('./one-tree-batch');
  const { out, dryRun, acceptLeftOut, maxFailures, concurrency } = args;
  const { done, openLine } = await doneIds(out, dryRun, 'one_tree');
  if (out && openLine) await appendFile(out, '\n');
  const failures = await runOneTreeBatch(args.ids, {
    dryRun, acceptLeftOut, maxFailures, concurrency, done,
    print: (line) => console.log(line),
    record: async (entry) => {
      if (out) await appendFile(out, `${JSON.stringify(entry)}\n`);
    },
  });
  if (!dryRun) {
    const { shutdownAuditEvents } = await import('../shared/audit');
    await shutdownAuditEvents();
  }
  return failures ? 1 : 0;
}

/** `--switch` and `--off`: the whole switch of each workspace, without the route's bounds. */
async function switchMain(args: Args): Promise<number> {
  const { runConfigOffBatch, runConfigSwitchBatch } = await import('./config-switch-batch');
  const { out, dryRun, oneTree, acceptLeftOut, leaveBehind, maxFailures, concurrency } = args;
  const { done, openLine } = await doneIds(out, dryRun, args.off ? 'off' : oneTree ? 'switch_one_tree' : 'switch');
  if (out && openLine) await appendFile(out, '\n');
  const each = {
    maxFailures, concurrency, done,
    print: (line: string) => console.log(line),
    record: async (entry: Record<string, unknown>) => {
      if (out) await appendFile(out, `${JSON.stringify(entry)}\n`);
    },
  };
  const failures = args.off ? await runConfigOffBatch(args.ids, { ...each, leaveBehind }) : await runConfigSwitchBatch(args.ids, { ...each, dryRun, oneTree, acceptLeftOut });
  if (!dryRun) {
    const { shutdownAuditEvents } = await import('../shared/audit');
    await shutdownAuditEvents();
  }
  return failures ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
