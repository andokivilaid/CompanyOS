/**
 * One pass of GitHub sync: read both sides, decide every path, send Kortix's
 * changes to the default branch, then bring GitHub's changes in.
 *
 * Nothing is overwritten that the pass did not read: the push holds a lease
 * on the commit it read, the config version is saved on the version it read,
 * and each `/Project` file is replaced only while it is the one the listing
 * named. Whatever moved meanwhile is left for the next pass. A pass may stop
 * at any point: the next one compares both sides again, and what already
 * landed is equal on both.
 */
import type { ConfigChangeRefused } from '@kortix/api-contract';
import { ensureProjectDrive, findProjectDrive, listFolderGrants } from '../../drives/service';
import { noteDriveWrite } from '../../drives/conflicts';
import { drivePathOverLimit, normalizeDrivePath } from '../../drives/access';
import { pathWithinFolder } from '../../drives/folders';
import { markProjectFolderMade, PROJECT_FOLDER_DIR, PROJECT_FOLDER_STRUCTURE, projectFolderMade, workspaceFolderOf } from '../../drives/project-folder';
import { driveLimitsFor, forgetDriveUsage } from '../../drives/limits';
import { logger } from '../../lib/logger';
import { noteConfigInGit } from '../config-git-export/export';
import { ConfigExportError, openExportTarget, pushExport, type ExportTarget } from '../config-git-export/writer';
import { configOneTreeFlag, configVolumeFlag } from '../config-source';
import { gitManifestValidator } from '../config-source/git';
import { checkSyncedConfig, type CheckedSyncedChange, type SyncedConfigChange } from '../config-source/synced-change';
import { SYNCED_ACCESS_CHANGE_CODE } from '../config-source/synced-rights';
import { servableVolumeHead } from '../config-source/types';
import { CONFIG_FILE_MAX_BYTES, findConfigVolume, reconcileConfigHead, type ConfigVolume } from '../config-volume';
import { listVersionsOfPath } from '../config-volume/paths';
import { normalizeTreePath } from '../git/mirror';
import { withProjectGitAuth } from '../lib/git';
import type { ProjectRow } from '../lib/serializers';
import { GITHUB_AUTHOR, landingAuthors } from './authors';
import { RepoSyncError, SyncAgainError, type RepoSyncErrorCode } from './errors';
import { fileStamp, listProjectFolder, removeFolderFiles, writeFolderFiles } from './folder-side';
import { Blobs, commitLanding, landingsBetween, mergeLines, type Landing } from './git';
import { attribution, buildCommits, changesGit, changesKortix, declaresValidator, sendRefusal, type Change } from './outbound';
import { blobOid, type Copy, decide, digestOf, foldersAbove, largeDelete, quiet, QUIET_MAX_MS, QUIET_MS, repositoryPath, sameCopy, type SyncSide } from './plan';
import { type HeldPath, type HoldReason, staysOut, takeSnapshot, type AuthedProject, type Snapshot, type SyncItem } from './snapshot';
import {
  type ConflictRecord,
  type FileRecord,
  moveConfigStamps,
  readSyncFiles,
  recordConflicts,
  removeSyncFiles,
  renewSyncLease,
  type SyncLink,
  type SyncLinkWrite,
  writeSyncFiles,
  writeSyncLink,
} from './store';

/** How long one pass writes `/Project` files; the rest goes with the next one. */
const WRITE_BUDGET_MS = 90_000;
/** Paths a status names at most. */
export const STATUS_PATHS = 50;

/** What stopped a part of the pass. */
export interface SyncProblem {
  code: RepoSyncErrorCode;
  message: string;
  paths: string[];
}

export interface PassOptions {
  now?: () => Date;
  /** Tests shorten it. */
  quiet?: { quietMs: number; maxMs: number };
  /**
   * One direction only (./once.ts), at once: no wait for a quiet folder, and no delete waits for a person.
   * `inbound`: GitHub's changes, nothing is pushed. `outbound`: Kortix's changes, the config is not saved.
   */
  only?: 'inbound' | 'outbound';
  onReport?: (report: PassReport) => void;
}

/** What a pass in one direction left undone. */
export interface PassReport {
  /** The branch's commit after the pass. */
  commit: string;
  /** The config version it read. */
  version: string;
  folderToken: string | null;
  /** Kortix's changes git does not have: repository paths, or Files paths that name no repository path. `key`: `<mode>:<oid>` of git's copy, then `|` and the file's stamp. */
  unsent: HeldPath[];
  /** Kortix files the repository ignores. */
  ignored: string[];
  /** GitHub's changes Kortix did not take. */
  unread: string[];
  /** Files both sides changed where one copy won. */
  conflicts: ConflictRecord[];
  problems: SyncProblem[];
  /** Another pass may finish what is open. */
  again: boolean;
}

/** The repository as a person sees it: no credential, no `.git`. */
export function repositoryUrl(project: Pick<ProjectRow, 'repoUrl'>): string | null {
  return project.repoUrl ? project.repoUrl.replace(/^(https?:\/\/)[^@/]*@/, '$1').replace(/\.git$/, '').replace(/\/+$/, '') : null;
}

/** The repository and branch a link follows: a link never carries its state over to another one. */
export function remoteKeyOf(project: Pick<ProjectRow, 'repoUrl' | 'defaultBranch'>): string {
  return `${(repositoryUrl(project) ?? '').toLowerCase()}#${project.defaultBranch}`;
}

/** Run one pass over `link`, which the caller holds. Answers what to write to the link; throws what stopped it. */
export async function runPass(link: SyncLink, project: ProjectRow, opts: PassOptions = {}): Promise<SyncLinkWrite> {
  const now = opts.now ?? (() => new Date());
  const alive = () => renewSyncLease(link);
  if (!project.repoUrl) throw new RepoSyncError('repository_missing', 'The workspace has no repository.');
  if (link.remoteKey !== remoteKeyOf(project)) {
    throw new RepoSyncError('repository_changed', 'The workspace has another repository or default branch than when the sync was turned on. Turn the sync off and on again to follow it.');
  }
  if (!(await configVolumeFlag(project))) throw new RepoSyncError('unexpected', 'The workspace is not served from its config volume.');
  const cv = await findConfigVolume(project.projectId);
  const head = cv ? servableVolumeHead(await reconcileConfigHead(cv)) : null;
  if (!cv || !head) throw new RepoSyncError('unexpected', 'The workspace has no config volume version yet.');
  const authed = await withProjectGitAuth(project);
  const target = await openTarget(authed, project.defaultBranch);
  if (!target.tip) throw new RepoSyncError('branch_missing', `The repository has no branch ${project.defaultBranch}.`);

  const drive = await findProjectDrive(project.projectId);
  // One tree: the folder side is `/Memory`, and nothing makes `/Project`.
  const oneTree = await configOneTreeFlag(project);
  const folder = await listProjectFolder(drive, workspaceFolderOf({ oneTree }).dir);
  if (!oneTree && !projectFolderMade(project.metadata)) await claimProjectFolder(project, drive, folder, target.tip);
  const records = await readSyncFiles(link.linkId);
  await alive();
  const blobs = new Blobs(target.repoPath);
  const snapshot = await takeSnapshot({
    project: authed,
    link,
    target,
    blobs,
    cv,
    head,
    drive,
    folder,
    records,
    alive,
    agreed: (same) => writeSyncFiles(link.linkId, same),
  });
  return new Pass(link, project, authed, target, blobs, cv, snapshot, records, folder.token, now, opts.quiet ?? { quietMs: QUIET_MS, maxMs: QUIET_MAX_MS }, opts.only ?? null, opts.onReport).run();
}

async function openTarget(authed: AuthedProject, branch: string): Promise<ExportTarget> {
  try {
    return await openExportTarget(authed, branch);
  } catch (err) {
    throw new RepoSyncError('repository_unavailable', 'Reading the repository failed; the sync tries again.', [], { cause: err });
  }
}

/** A `/Project` Kortix never made becomes the sync's when it holds nothing; a person's files there are never taken over. */
async function claimProjectFolder(project: ProjectRow, drive: Awaited<ReturnType<typeof findProjectDrive>>, folder: Awaited<ReturnType<typeof listProjectFolder>>, commit: string): Promise<void> {
  const grants = drive ? (await listFolderGrants(drive)).filter((grant) => pathWithinFolder(grant.path, PROJECT_FOLDER_DIR)).map((grant) => grant.path) : [];
  const taken = [...folder.files.keys(), ...folder.links, ...[...folder.folders].filter((path) => !PROJECT_FOLDER_STRUCTURE.includes(path)), ...grants].sort();
  if (taken.length) {
    throw new RepoSyncError('project_folder_taken', `Files already has a ${PROJECT_FOLDER_DIR} folder that people made. Move what is in it elsewhere, then run the sync again.`, taken.slice(0, STATUS_PATHS));
  }
  await markProjectFolderMade(project.projectId, commit);
}

/** Why a path did not reach the same state on both sides in this pass. */
type Waiting =
  /** Goes with a later pass on its own. */
  | 'later'
  /** A person has to act first; the link's problems say on what. */
  | 'person';

class Pass {
  private readonly held: HeldPath[];
  private readonly waiting = new Map<string, Waiting>();
  private readonly problems: SyncProblem[] = [];
  private readonly writes = new Map<string, FileRecord>();
  private readonly removed = new Set<string>();
  private readonly items = new Map<string, SyncItem>();
  private changes: Change[] = [];
  /** The paths a pass in one direction set out to bring over. */
  private readonly oneWayPaths = new Set<string>();
  private landings: Promise<Map<string, Landing>> | null = null;
  private tipLanding: Promise<Landing> | null = null;
  /** The config change that passed the checks, and the files it holds. */
  private checked: { id: string; change: CheckedSyncedChange } | null = null;
  private deletes: SyncLink['deletes'] = null;
  private quietNext: Pick<SyncLinkWrite, 'folderDigest' | 'folderSince' | 'folderChangedAt'> = { folderDigest: null, folderSince: null, folderChangedAt: null };
  /** The branch's commit after the pass. */
  private commit: string;
  private folderCommit: string | null = null;
  /** The config version after the pass. */
  private version: string;

  constructor(
    private readonly link: SyncLink,
    private readonly project: ProjectRow,
    private readonly authed: AuthedProject,
    private readonly target: ExportTarget,
    private readonly blobs: Blobs,
    private readonly cv: ConfigVolume,
    private readonly snapshot: Snapshot,
    private readonly records: Map<string, FileRecord>,
    private readonly folderToken: string | null,
    private readonly now: () => Date,
    private readonly window: { quietMs: number; maxMs: number },
    private readonly only: PassOptions['only'] | null,
    private readonly onReport: PassOptions['onReport'],
  ) {
    this.held = [...snapshot.held];
    this.commit = snapshot.commit;
    this.version = snapshot.head;
    for (const item of snapshot.items) this.items.set(item.path, item);
  }

  async run(): Promise<SyncLinkWrite> {
    const { link } = this;
    const open = this.openItems();
    await this.settle(this.only ? this.oneWay(open) : this.withoutLargeDeletes(this.withoutBusyFolder(open)));
    await this.dropUnsendable();
    await this.dropUnwritable();
    await this.dropValidator();
    await this.checkConfig();
    // Settling a conflict the other way may have added a config file to the push.
    await this.dropValidator();
    await this.rememberStart();
    if (this.only !== 'inbound') await this.push();
    if (this.only !== 'outbound') await this.saveConfig();
    await this.writeFolder();
    await this.writeRecords();
    const conflicts = await this.conflicts();
    await recordConflicts(link.linkId, conflicts);
    const report = this.only ? this.report(conflicts) : null;
    if (report) this.onReport?.(report);

    const unresolved = (side?: SyncSide) => [...this.waiting.keys()].some((path) => !side || this.items.get(path)?.side === side);
    const inGit = this.only === 'outbound' ? !report!.unsent.some(({ side }) => side === 'config') : !unresolved('config');
    if (inGit) await noteConfigInGit(this.project.projectId, this.version, this.commit);
    const person = this.problems.length > 0;
    return {
      status: person ? 'blocked' : 'ok',
      lastErrorCode: this.problems[0]?.code ?? null,
      lastErrorMessage: this.problems[0]?.message ?? null,
      lastErrorPaths: this.problems[0]?.paths.slice(0, STATUS_PATHS) ?? null,
      deletes: this.deletes,
      deletesConfirmed: unresolved() ? link.deletesConfirmed : null,
      ...this.quietNext,
      pending: [...this.waiting.values()].includes('later'),
      attempts: 0,
      retryInMs: null,
      seenCommitSha: this.commit,
      seenVersionId: this.version,
      // The listing's, not the one after its own writes: a person may have written in between, so the next tick looks again.
      seenFolderToken: this.folderToken,
      ...(inGit ? { configVersionId: this.version } : {}),
      ...(unresolved() ? {} : { commitSha: this.commit, lastSyncedAt: this.now() }),
    };
  }

  // ─── Deciding ─────────────────────────────────────────────────────────────

  /** The items that differ, with their decision; equal ones are recorded, and files left out before stay out while their reason holds. */
  private openItems(): Array<{ item: SyncItem; kind: 'to_git' | 'to_kortix' | 'conflict'; editKept: boolean }> {
    const open = [];
    for (const item of this.snapshot.items) {
      const record = this.records.get(item.path);
      if (record?.hold && staysOut(record.hold, item)) {
        this.held.push({ path: item.path, side: item.side, reason: record.hold.reason as HoldReason, key: record.hold.key });
        continue;
      }
      if (item.unread) {
        this.waiting.set(item.path, 'later');
        continue;
      }
      const decision = decide(item);
      if (decision.kind === 'same') this.agree(item, item.git);
      else open.push({ item, kind: decision.kind, editKept: 'editKept' in decision });
    }
    return open;
  }

  /** The changes of the one direction; the others stay as they are, for a pass in both. */
  private oneWay(open: ReturnType<Pass['openItems']>): ReturnType<Pass['openItems']> {
    const away = this.only === 'inbound' ? 'to_git' : 'to_kortix';
    for (const { item, kind } of open) {
      if (kind === away) this.waiting.set(item.path, 'later');
      else this.oneWayPaths.add(item.path);
    }
    return open.filter(({ kind }) => kind !== away);
  }

  private report(conflicts: ConflictRecord[]): PassReport {
    const held = new Map(this.held.map((h) => [h.path, h]));
    const outbound = this.only === 'outbound';
    const open = [...this.oneWayPaths].filter((path) => this.waiting.has(path) || held.has(path));
    const own = outbound ? [...held.values()].filter(({ path, reason }) => !this.oneWayPaths.has(path) && this.onlyInKortix(path, reason)) : [];
    const asHeld = (path: string): HeldPath => held.get(path) ?? { path, side: this.items.get(path)!.side, reason: 'path_rejected', key: this.items.get(path)!.key };
    return {
      commit: this.commit,
      version: this.snapshot.head,
      folderToken: this.folderToken,
      unsent: outbound ? [...open.map(asHeld), ...own] : [],
      ignored: this.snapshot.ignored,
      unread: outbound ? [] : open,
      conflicts,
      problems: this.problems,
      again: this.snapshot.items.some((item) => item.unread) || [...this.oneWayPaths].some((path) => this.waiting.get(path) === 'later'),
    };
  }

  /** A file left out that Kortix changed: git lacks that change. */
  private onlyInKortix(path: string, reason: HoldReason): boolean {
    const item = this.items.get(path);
    if (item) return !['same', 'to_kortix'].includes(decide(item).kind);
    // Not compared: the reason says on which side the file is.
    return reason === 'no_repo_path' || reason === 'config_path' || reason === 'path_rejected' || reason === 'too_large';
  }

  /** `/Project` changes wait until nothing changed for a minute: an agent's half-written work is no commit. */
  private withoutBusyFolder(open: ReturnType<Pass['openItems']>): ReturnType<Pass['openItems']> {
    const outbound = open.filter(({ item, kind }) => item.side === 'folder' && kind !== 'to_kortix');
    // The first pass compares a folder that was there before the sync: nothing to wait for.
    if (!outbound.length || this.link.seenCommitSha === null) return open;
    const digest = digestOf(outbound.map(({ item }) => `${item.path}\0${item.key}`));
    const { folderDigest, folderSince, folderChangedAt } = this.link;
    const { ready, next } = quiet({ digest: folderDigest, since: folderSince, changedAt: folderChangedAt }, digest, this.now(), this.window);
    if (ready) return open;
    this.quietNext = { folderDigest: next.digest, folderSince: next.since, folderChangedAt: next.changedAt };
    for (const { item } of outbound) this.waiting.set(item.path, 'later');
    return open.filter(({ item }) => !this.waiting.has(item.path));
  }

  /** A delete of many files at once waits for a person: it is more often a broken checkout than a wish. */
  private withoutLargeDeletes(open: ReturnType<Pass['openItems']>): ReturnType<Pass['openItems']> {
    const stopped = new Set<SyncItem>();
    for (const from of ['github', 'kortix'] as const) {
      for (const side of ['config', 'folder'] as const) {
        const kind = from === 'github' ? 'to_kortix' : 'to_git';
        const gone = open.filter(({ item, kind: k }) => item.side === side && k === kind && (from === 'github' ? item.git : item.kortix) === null);
        const total = this.snapshot.items.filter((item) => item.side === side && item.base).length;
        const large = largeDelete(
          gone.map(({ item }) => ({ path: item.path, oid: (from === 'github' ? item.kortix : item.git)!.oid })),
          from === 'github' ? this.snapshot.gitContents : this.snapshot.kortixContents,
          total,
        );
        if (!large || large.digest === this.link.deletesConfirmed) continue;
        // The config files of one push belong together: none of them comes in without the rest.
        const waits = side === 'config' ? open.filter(({ item, kind: k }) => item.side === side && (k === kind || k === 'conflict')) : gone;
        for (const { item } of waits) {
          stopped.add(item);
          this.waiting.set(item.path, 'person');
        }
        this.deletes ??= { from, count: large.paths.length, total, paths: large.paths.slice(0, STATUS_PATHS), digest: large.digest };
        const where = from === 'github' ? ['GitHub', 'Kortix'] : ['Kortix', 'GitHub'];
        this.problem('large_delete', `${large.paths.length} of ${total} files were deleted in ${where[0]}. Confirm before they are deleted in ${where[1]} too.`, large.paths);
      }
    }
    return open.filter(({ item }) => !stopped.has(item));
  }

  /** Every open item as a change with one final copy. */
  private async settle(open: ReturnType<Pass['openItems']>): Promise<void> {
    for (const { item, kind, editKept } of open) {
      if (kind === 'conflict') this.changes.push(await this.resolve(item, true));
      else {
        const winner = kind === 'to_git' ? ('kortix' as const) : ('github' as const);
        this.changes.push({
          item,
          final: kind === 'to_git' ? item.kortix : item.git,
          bytes: kind === 'to_git' ? item.bytes : null,
          conflict: editKept ? { winner, reason: 'edit_kept' } : null,
          keepsCopy: false,
        });
      }
    }
  }

  /** Both sides changed the file: their lines as one file, or else the newer copy. */
  private async resolve(item: SyncItem, merge: boolean): Promise<Change> {
    const { blobs } = this;
    const git = item.git!;
    const kortix = item.kortix!;
    const mode = git.mode !== item.base?.mode ? git.mode : kortix.mode;
    if (git.oid === kortix.oid) return { item, final: { oid: git.oid, mode }, bytes: item.bytes, conflict: null, keepsCopy: false };
    if (merge && item.base && item.bytes) {
      const [base, theirs] = [await blobs.read(item.base.oid), await blobs.read(git.oid)];
      const merged = base && theirs ? await mergeLines(base, item.bytes, theirs) : null;
      if (merged) {
        const bytes = new Uint8Array(merged);
        return { item, final: { oid: blobOid(bytes), mode }, bytes, conflict: null, keepsCopy: false };
      }
    }
    if (await this.kortixIsNewer(item)) return { item, final: kortix, bytes: item.bytes, conflict: { winner: 'kortix', reason: 'newer' }, keepsCopy: false };
    // `/Project` keeps old versions for days only, so its losing copy goes into the repository's history. The config volume keeps every version.
    return { item, final: git, bytes: null, conflict: { winner: 'github', reason: 'newer' }, keepsCopy: item.side === 'folder' };
  }

  private async kortixIsNewer(item: SyncItem): Promise<boolean> {
    const at =
      item.side === 'folder'
        ? item.file?.mtime
        : Date.parse((await listVersionsOfPath(this.project.projectId, item.path, { limit: 1 }))[0]?.createdAt ?? '');
    const landing = await this.landingOf(item.path);
    return at !== undefined && Number.isFinite(at) && at > landing.at.getTime();
  }

  /** The commit that brought the path's newest change to the branch; null when the read history does not name it. */
  private async knownLanding(path: string): Promise<Landing | null> {
    this.landings ??= landingsBetween(this.target.repoPath, this.link.commitSha ?? this.snapshot.hint?.commit ?? null, this.snapshot.commit);
    return (await this.landings).get(path) ?? null;
  }

  /** {@link knownLanding}, else the branch's newest commit. */
  private async landingOf(path: string): Promise<Landing> {
    return (await this.knownLanding(path)) ?? (this.tipLanding ??= commitLanding(this.target.repoPath, this.snapshot.commit));
  }

  // ─── What stays out ───────────────────────────────────────────────────────

  private async dropUnsendable(): Promise<void> {
    if (!this.changes.some(changesGit)) return;
    const kept: Change[] = [];
    // The branch's paths after the pass, as far as its own removals go.
    const removed = new Set(this.changes.filter((change) => changesGit(change) && !change.final).map(({ item }) => item.path));
    const files = new Set([...this.snapshot.gitPaths].filter((path) => !removed.has(path)));
    const folders = new Set([...files].flatMap(foldersAbove));
    for (const change of this.changes) {
      const adds = changesGit(change) && change.final && !change.item.git;
      const blocked = adds && inTheWay(change.item.path, files, folders);
      const reason = blocked ? 'path_blocked' : changesGit(change) ? await sendRefusal(this.blobs, change) : null;
      if (reason) this.hold(change.item, reason);
      else kept.push(change);
    }
    this.changes = kept;
  }

  private async dropUnwritable(): Promise<void> {
    const inbound = this.changes.filter((change) => changesKortix(change) && change.final);
    if (!inbound.length) return;
    const sizes = await this.blobs.load(inbound.flatMap((change) => (change.bytes ? [] : [change.final!.oid])));
    const { fileBytes } = inbound.some(({ item }) => item.side === 'folder') ? await driveLimitsFor(this.project.accountId) : { fileBytes: 0 };
    const removes = new Set(this.changes.filter((change) => !change.final).map(({ item }) => item.path));
    const config = new Set([...this.snapshot.configPaths, ...inbound.filter(({ item }) => item.side === 'config').map(({ item }) => item.path)].filter((path) => !removes.has(path)));
    const folders = new Set([...config].flatMap(foldersAbove));
    // `/Project` as this pass leaves it. A folder it takes files out of may go with them: storage decides that one.
    const { folder } = this.snapshot;
    const driveRemoves = new Set(this.changes.filter((change) => !change.final && changesKortix(change)).flatMap(({ item }) => item.drivePath ?? []));
    const emptied = new Set([...driveRemoves].flatMap(foldersAbove));
    const driveFiles = new Set([...folder.files.keys(), ...folder.links].filter((path) => !driveRemoves.has(path)));
    const driveFolders = new Set([...folder.folders, ...folder.links, ...[...driveFiles].flatMap(foldersAbove)].filter((path) => !emptied.has(path)));
    const refusal = ({ item, final, bytes }: Change): HoldReason | null => {
      const size = bytes?.byteLength ?? sizes.get(final!.oid) ?? Infinity;
      if (item.side === 'config') {
        if (size > CONFIG_FILE_MAX_BYTES) return 'too_large';
        if (!storePathOk(item.path)) return 'path_rejected';
        return inTheWay(item.path, config, folders) ? 'path_blocked' : null;
      }
      if (size > fileBytes) return 'too_large';
      if (normalizeDrivePath(item.drivePath) !== item.drivePath || drivePathOverLimit(item.drivePath!)) return 'path_rejected';
      return !item.file && inTheWay(item.drivePath!, driveFiles, driveFolders) ? 'path_blocked' : null;
    };
    const out = new Set<Change>();
    for (const change of inbound) {
      const reason = refusal(change);
      if (!reason) continue;
      this.hold(change.item, reason);
      out.add(change);
    }
    this.changes = this.changes.filter((change) => !out.has(change));
  }

  /**
   * Check the config files GitHub brings in as one version. When they do not
   * pass, the conflicts are settled another way (the newer copy instead of
   * merged lines, then Kortix's copy); when that does not pass either, the
   * GitHub config changes stay out and the status says why. A newer Kortix
   * copy still goes out: that is how a broken manifest gets fixed in Kortix.
   */
  private async checkConfig(): Promise<void> {
    const tried = new Set<string>();
    let refused: SyncProblem | null = null;
    const { tipRefusal } = this.snapshot;
    if (tipRefusal) refused = { code: 'config_invalid', message: tipRefusal.message, paths: tipRefusal.detail.paths ?? [] };
    for (const attempt of tipRefusal ? [] : (['merged', 'newer', 'kortix'] as const)) {
      if (attempt !== 'merged') await this.resolveConfigConflicts(attempt);
      const change = await this.configChange();
      const id = changeId(change);
      if (!change.files.length && !change.removes.length) return;
      if (tried.has(id)) continue;
      tried.add(id);
      const checked = await checkSyncedConfig(this.project, this.cv, this.snapshot.head, change);
      if (!checked.refusal) {
        this.checked = { id, change: checked };
        return;
      }
      refused ??= refusalProblem(checked.refusal);
    }
    await this.resolveConfigConflicts('newer');
    this.blockInboundConfig(refused!);
  }

  private blockInboundConfig(problem: SyncProblem): void {
    const blocked = this.changes.filter((change) => change.item.side === 'config' && changesKortix(change));
    if (!blocked.length) return;
    const paths = problem.paths.length ? problem.paths : blocked.map(({ item }) => item.path);
    for (const { item } of blocked) this.waiting.set(item.path, 'person');
    this.changes = this.changes.filter((change) => !blocked.includes(change));
    this.problem(problem.code, problem.message, paths);
  }

  private async resolveConfigConflicts(by: 'newer' | 'kortix'): Promise<void> {
    this.changes = await Promise.all(
      this.changes.map(async (change) => {
        const { item } = change;
        if (item.side !== 'config' || decide(item).kind !== 'conflict') return change;
        if (by === 'newer') return this.resolve(item, false);
        return { item, final: item.kortix, bytes: item.bytes, conflict: { winner: 'kortix' as const, reason: 'invalid' as const }, keepsCopy: false };
      }),
    );
  }

  private async configChange(): Promise<SyncedConfigChange> {
    const change: SyncedConfigChange = { files: [], removes: [] };
    for (const c of this.changes) {
      if (c.item.side !== 'config' || !changesKortix(c)) continue;
      if (!c.final) change.removes.push(c.item.path);
      else {
        const bytes = c.bytes ?? (await this.blobs.read(c.final.oid));
        if (!bytes) throw new RepoSyncError('repository_unavailable', 'The repository did not serve a file; the sync tries again.', [c.item.path]);
        change.files.push({ path: c.item.path, bytes, mode: c.final.mode === '100755' ? 0o755 : 0o644 });
      }
    }
    return change;
  }

  /** A default branch that declares its own validator takes config only through a reviewed change there. */
  private async dropValidator(): Promise<void> {
    const outbound = this.changes.filter((change) => change.item.side === 'config' && changesGit(change));
    if (!outbound.length) return;
    const declared = outbound.some((change) => declaresValidator(change, this.project.manifestPath));
    if (!declared && !(await gitManifestValidator(this.authed, this.project.manifestPath, this.snapshot.commit))) return;
    for (const { item } of outbound) this.waiting.set(item.path, 'person');
    this.changes = this.changes.filter((change) => !outbound.includes(change));
    this.problem('validator_present', 'The manifest declares config_validator, so config changes reach the repository only through a reviewed change there.', outbound.map(({ item }) => item.path));
  }

  // ─── Writing ──────────────────────────────────────────────────────────────

  /** Before the first write: where both sides started, so no later pass reads its own commits as that start. */
  private async rememberStart(): Promise<void> {
    const { link, snapshot } = this;
    if (link.seenCommitSha !== null) return;
    const bases = snapshot.items.filter((item) => item.base && !this.records.get(item.path)?.copy && !this.writes.has(item.path)).map((item): FileRecord => ({ path: item.path, side: item.side, copy: item.base, stamp: null, hold: null }));
    await writeSyncFiles(link.linkId, bases);
    for (const base of bases) this.records.set(base.path, base);
    await writeSyncLink(link, { seenCommitSha: snapshot.commit, ...(snapshot.hint ? { configVersionId: snapshot.hint.version } : {}) });
  }

  private async push(): Promise<void> {
    const outbound = this.changes.filter(changesGit);
    if (!outbound.length) return;
    const { target, snapshot } = this;
    const built = await buildCommits({
      projectId: this.project.projectId,
      target,
      blobs: this.blobs,
      cv: this.cv,
      from: this.link.configVersionId ?? snapshot.hint?.version ?? null,
      head: snapshot.head,
      changes: outbound,
      now: this.now(),
    });
    for (const change of outbound) if (built.refused.has(change.item.path)) this.hold(change.item, 'path_rejected');
    this.changes = this.changes.filter((change) => !built.refused.has(change.item.path));
    if (!built.head) return;
    await renewSyncLease(this.link);
    try {
      await pushExport(target, built.head);
    } catch (err) {
      if (!(err instanceof ConfigExportError)) throw err;
      // Somebody pushed meanwhile: the next pass starts from their commit.
      if (err.code === 'tip_moved') throw new SyncAgainError();
      if (err.code !== 'push_rejected') throw new RepoSyncError('repository_unavailable', 'The repository did not take the push; the sync tries again.', [], { cause: err });
      this.problem('push_rejected', `The repository refused the push to ${target.branch}. Let the Kortix GitHub App push to that branch, then run the sync again.`, outbound.map(({ item }) => item.path));
      for (const { item } of outbound) this.waiting.set(item.path, 'person');
      this.changes = this.changes.filter((change) => !changesGit(change));
      return;
    }
    this.commit = built.head;
    this.folderCommit = built.folderCommit;
    const settled = this.changes.filter((change) => changesGit(change) && !changesKortix(change));
    for (const { item, final } of settled) this.agree(item, final);
    await this.writeRecords();
  }

  private async saveConfig(): Promise<void> {
    const change = await this.configChange();
    if (!change.files.length && !change.removes.length) return;
    if (this.checked?.id !== changeId(change)) {
      // A refused push took files out of the change: what is left is checked again.
      const checked = await checkSyncedConfig(this.project, this.cv, this.snapshot.head, change);
      if (checked.refusal) return this.blockInboundConfig(refusalProblem(checked.refusal));
      this.checked = { id: changeId(change), change: checked };
    }
    const inbound = this.changes.filter((c) => c.item.side === 'config' && changesKortix(c));
    const brought = await Promise.all(inbound.map(async ({ item }) => ({ path: item.path, landing: await this.knownLanding(item.path) })));
    const authors = await landingAuthors(this.project.accountId, this.project.projectId, brought.flatMap(({ landing }) => landing ?? []));
    await renewSyncLease(this.link);
    const saved = await this.checked.change.save(attribution(brought, authors, GITHUB_AUTHOR));
    if (saved.status === 'head_moved') {
      // Somebody saved meanwhile: the next pass compares with their version.
      for (const { item } of inbound) this.waiting.set(item.path, 'later');
      return;
    }
    this.version = saved.versionId;
    for (const { item, final } of inbound) this.agree(item, final);
    await this.writeRecords();
  }

  private async writeFolder(): Promise<void> {
    const inbound = this.changes.filter((change) => change.item.side === 'folder' && changesKortix(change));
    // A file that became config leaves `/Project` once the volume holds it.
    const leftovers = this.snapshot.leftovers.filter((file) => {
      const record = this.records.get(repositoryPath(file.drivePath) ?? '');
      return record?.side === 'config' && record.copy !== null;
    });
    if (!inbound.length && !leftovers.length) return;
    const drive = await ensureProjectDrive(this.project.accountId, this.project.projectId);
    const alive = () => renewSyncLease(this.link);
    const deletes = inbound.filter((change) => !change.final && change.item.file);
    const writes = inbound.filter((change) => change.final);
    const gone = await removeFolderFiles(drive, [...deletes.map((change) => change.item.file!), ...leftovers], alive);
    const landed = await writeFolderFiles(
      drive,
      writes.map(({ item, final, bytes }) => ({
        drivePath: item.drivePath!,
        mode: final!.mode === '100755' ? 0o755 : 0o644,
        replaces: item.file,
        bytes: async () => bytes ?? this.blobs.read(final!.oid),
      })),
      alive,
      Date.now() + WRITE_BUDGET_MS,
    );
    let full = false;
    for (const { item, final } of inbound) {
      const write = landed.get(item.drivePath!);
      const result = final ? write?.result : gone.get(item.drivePath!);
      if (result === 'done') this.agree(item, final, write?.version ? fileStamp(write.version, final?.mode === '100755') : null);
      else if (result === 'blocked') this.hold(item, 'path_blocked');
      else if (result === 'refused') this.hold(item, 'storage_refused');
      else {
        if (result === 'full') full = true;
        this.waiting.set(item.path, result === 'full' ? 'person' : 'later');
      }
    }
    if (full) this.problem('storage_full', 'Files is full, so some GitHub files were not copied. Free up space, then run the sync again.', inbound.filter(({ item }) => this.waiting.get(item.path) === 'person').map(({ item }) => item.path));
    noteDriveWrite(drive.driveId);
    forgetDriveUsage(drive.platinumVolumeName);
  }

  // ─── Records ──────────────────────────────────────────────────────────────

  /** Both sides hold `copy` now. `stamp`: the `/Project` file's after a write (null: the next pass reads it once). */
  private agree(item: SyncItem, copy: Copy | null, stamp: string | null = item.side === 'folder' ? (item.file?.stamp ?? null) : this.version): void {
    this.waiting.delete(item.path);
    if (!copy) {
      if (this.records.has(item.path)) this.removed.add(item.path);
      return;
    }
    const record = this.records.get(item.path);
    const known = record && record.side === item.side && !record.hold && sameCopy(record.copy, copy);
    // A config record checked at the last seen version moves on with every other one (`moveConfigStamps`).
    if (known && (record.stamp === stamp || (item.side === 'config' && record.stamp !== null && record.stamp === this.link.seenVersionId))) return;
    this.writes.set(item.path, { path: item.path, side: item.side, copy, stamp, hold: null });
  }

  private hold(item: SyncItem, reason: HoldReason): void {
    this.held.push({ path: item.path, side: item.side, reason, key: item.key });
  }

  private async writeRecords(): Promise<void> {
    const { link } = this;
    const held = new Map(this.held.map((h) => [h.path, h]));
    for (const { path, side, reason, key } of held.values()) {
      const record = this.records.get(path);
      if (record?.hold?.key === key && record.hold.reason === reason) continue;
      this.writes.set(path, { path, side, copy: record?.side === side ? record.copy : null, stamp: null, hold: { reason, key } });
    }
    for (const record of this.records.values()) {
      const item = this.items.get(record.path);
      // A file left out that is gone, or that waits for something else now.
      if (record.hold && !held.has(record.path) && !this.writes.has(record.path) && (!item || !record.copy)) this.removed.add(record.path);
      // Kortix's copy moved on and did not go out: its stamp no longer says what the volume holds.
      else if (item?.side === 'config' && record.side === 'config' && record.stamp && this.waiting.has(record.path) && !sameCopy(item.kortix, record.copy)) {
        this.writes.set(record.path, { ...record, stamp: null });
      }
      // Tried again and it waits now: no longer left out.
      else if (record.hold && item && !held.has(record.path) && !this.writes.has(record.path)) this.writes.set(record.path, { ...record, hold: null });
    }
    await removeSyncFiles(link.linkId, [...this.removed]);
    await writeSyncFiles(link.linkId, [...this.writes.values()]);
    for (const path of this.removed) this.records.delete(path);
    for (const record of this.writes.values()) this.records.set(record.path, record);
    this.removed.clear();
    this.writes.clear();
    await moveConfigStamps(link.linkId, [link.seenVersionId, this.snapshot.head], this.version);
  }

  private async conflicts(): Promise<ConflictRecord[]> {
    const held = new Set(this.held.map((h) => h.path));
    const out: ConflictRecord[] = [];
    for (const { item, conflict } of this.changes) {
      if (!conflict || this.waiting.has(item.path) || held.has(item.path)) continue;
      // The one place that holds the losing copy: GitHub's commit, the config version Kortix had, or the commit that holds Kortix's `/Project` file.
      const lost =
        conflict.winner === 'kortix' ? { commitSha: (await this.landingOf(item.path)).sha, versionId: null }
        : item.side === 'config' ? { commitSha: null, versionId: this.snapshot.head }
        : { commitSha: this.folderCommit, versionId: null };
      out.push({ path: item.path, side: item.side, ...conflict, ...lost });
    }
    return out;
  }

  private problem(code: RepoSyncErrorCode, message: string, paths: readonly string[]): void {
    this.problems.push({ code, message, paths: [...paths].sort() });
    logger.info(`[repo-sync] project ${this.project.projectId}: ${code}`, { paths: paths.length });
  }
}

/** A folder is at `path`, or a file above it. */
const inTheWay = (path: string, files: ReadonlySet<string>, folders: ReadonlySet<string>): boolean =>
  folders.has(path) || foldersAbove(path).some((above) => files.has(above));

/** A path the config volume takes as it is. */
function storePathOk(path: string): boolean {
  try {
    return normalizeTreePath(path) === path;
  } catch {
    return false;
  }
}

/** A digest of what the change writes and removes. */
function changeId(change: SyncedConfigChange): string {
  return digestOf([...change.files.map((file) => `+${file.path}\0${file.mode}\0${blobOid(file.bytes)}`), ...change.removes.map((path) => `-${path}`)]);
}

/** The refusal as one problem, with the first issues of a manifest that does not validate. */
function refusalProblem(refusal: ConfigChangeRefused): SyncProblem {
  const issues = (refusal.issues ?? []).slice(0, 3).map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message));
  const code = refusal.code === SYNCED_ACCESS_CHANGE_CODE ? 'access_change' : 'config_invalid';
  return { code, message: [refusal.error, ...issues].join(' '), paths: refusal.paths ?? [] };
}
