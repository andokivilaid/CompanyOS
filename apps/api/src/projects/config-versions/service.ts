/**
 * The config version routes (Config Volume Plan P4.3), `routes/config-versions.ts`:
 * save a change, list the versions, read one with its files and diff, restore
 * files of an older version, revert one version. Workspaces served from their
 * config volume only: the route answers 409 `config_volume_off`
 * ({@link configVolumeOff}) for a workspace whose config is in git. No new
 * write path into git.
 *
 * Every refusal has the write path's shape (`status: "refused"`,
 * `http_status`, `code`, `error`, detail); a refusal of the write path is sent
 * unchanged.
 *
 * Every write goes through `applyConfigChange` (the one write path): its
 * checks, its refusals and its retry. A restore and a revert build ONE change
 * against the head they read (`base`), so a write that moved the head in
 * between answers as any change does: saved on the new head when no path of
 * the change moved, else 409 `config_conflict`. A restore also passes its
 * scope as the change's `guard`: its given paths, or every config path the
 * caller's scope shows. On `head_moved` the write path asks Platinum's diff
 * between `base` and the new head once and reads no guarded file: a file of
 * the scope that another write added, removed or changed answers 409 too.
 * The diff compares entries, not bytes: a guarded file that another write
 * rewrote with the same bytes, or whose mode alone it changed, answers 409
 * `config_conflict`, although a restore does not restore modes. Every write
 * passes the request's deadline to the write path: once it answered, no save
 * is sent and the guard's diff stops.
 *
 * No request reads, holds or sorts more because a version changed more or the
 * config holds more: every request has a fixed ceiling of Platinum pages,
 * paths held and paths sorted, below.
 * - The changed paths of a version: from the path index, at most `max + 1`
 *   rows per version ({@link versionPathLists}), else from ONE page of
 *   Platinum's diff against its parent of `max` changes (at most `2 × max`
 *   paths, a path and the old path of a rename each). `max` is
 *   {@link LIST_PATHS_PER_VERSION} (100) in the list and
 *   {@link VERSION_PATHS_MAX} (1,000) in the detail and a revert. A version
 *   that changed more shows the first `max` with `paths_truncated`; a revert
 *   of it answers 400 `config_change_too_large` before any other diff (a
 *   version never changes: a retry gets the same answer).
 * - The detail reads the sides of its changed files from ONE page of 10,000
 *   changes; past it the version shows `paths_truncated`, and its diff names
 *   the files that page holds.
 * - A restore's and a revert's diffs are read in at most 10 pages of 10,000
 *   changes, folders and workspace content included, and their count of
 *   changed files stops the paging past `CONFIG_CHANGE_MAX_PATHS` (500); past
 *   the pages: 400 `config_change_too_large` ({@link storageRefusal}: the
 *   changes on the head decide it). The guard of a restore stops at the 501st
 *   file another write moved and names the first 500 (the write path); a
 *   guard diff past its 10 pages answers 503 `config_busy`, retryable: other
 *   writes decide its size, and a retry reads the head again.
 * - The loads in flight of the list and the detail hold their paths against
 *   ONE per-process budget, {@link CONFIG_VERSION_PATHS_IN_FLIGHT_MAX}
 *   (100,000), each workspace at most a quarter of it
 *   ({@link CONFIG_VERSION_PATHS_PER_WORKSPACE_MAX}, 25,000, waits included):
 *   a load that does not fit waits, first come first served, until another
 *   gives its paths back or the request's deadline passes. A workspace waits
 *   for another's paths only while 4 or more others hold paths.
 * - A sort here orders at most 2,000 paths (the detail's and a revert's diff
 *   sample; 200 per version in the list) with {@link sortUtf8}: at most
 *   3.6 ms for 2,000 paths of 1,024 bytes. The write path's compile sorts
 *   each listing it reads, at most 50,000 files (10 pages): at most 232 ms
 *   (the measurements are in `shared/utf8-order.ts`).
 *
 * Who saves directly, and whose change waits for a person, is the one hold
 * rule of every config writer (`configHoldRule`, lib/config-save.ts, Config
 * Volume Plan P4.4), asked once per request (`ConfigWriter.hold`):
 * - a person: saves directly and needs `project.gitops.push`, the right
 *   `applyConfigChange` leaves to its caller for a direct write
 *   ({@link directApplyRefusal}); every other right is its checks';
 * - an agent session (any session principal, My Kortix included): saved only
 *   where the project flag `change_request_automerge` is on, the agent holds
 *   `project.config.automerge` (its kortix.yaml grant names it and its IAM
 *   ceiling holds it, as the change request auto-merge decides; for My
 *   Kortix, its grant and the person who starts its session), and checks 2
 *   to 5 of the write path pass. Otherwise the change is held for a person
 *   (`projects/held-changes.ts`): 202 `ConfigChangeHeldResult` (the change
 *   request and one sentence), nothing saved. Checks 1 and 6 still refuse. A
 *   restore and a revert are held as the change they build: its writes and
 *   removes on the head they read. A person's merge applies them later as
 *   any held change, and answers 409 when another write moved one of those
 *   paths; the restore's scope guard holds for a direct save only.
 *
 * The agent and skill scope: a path is hidden from a caller when the head
 * config, or the config at a version the request reads, makes it the file of
 * an agent or a skill outside the caller's scope. A version whose config (or
 * its parent's) cannot be read hides every path for such a caller (fail
 * closed).
 * - The detail hides paths by the head and by the version and its parent.
 * - The list hides each version's paths by the head and by that version and
 *   its parent. When the scope applies, a page holds at most
 *   `CONFIG_VERSIONS_SCOPED_PAGE_MAX` versions (one config read each).
 * - A write that touches a hidden path (a change by the head and its `base`,
 *   a restore by the head and the version, a revert by the head and the
 *   version and its parent) answers 404 `config_file_not_found`, which names
 *   no path, and saves nothing. A restore of every path leaves hidden paths
 *   out. No refusal names a hidden path, and a restore's message names how
 *   many paths it restores, never which.
 *
 * Restore and revert decide from Platinum's diff between two versions
 * (`configFileChanges`: from the versions' indexes, no file data): a path it
 * does not name holds the same entry at both, so it is equal and never read.
 * Files only: a folder Platinum names is no path to restore, and a rename is
 * its old path and its new one. Two limits, both of the write path: a file is
 * written as UTF-8 text (bytes that are not valid UTF-8 answer 422
 * `config_file_not_text`), and a written file keeps the mode it has at the
 * head (a mode change alone is not restored).
 * - Restore (version V, the head H; the given paths, or every config path the
 *   caller's scope shows): per file of the scope the diff between V and H
 *   names, V lacks it: removed; H lacks it, or the sizes differ: V's bytes
 *   written; one size at both: both sides read and compared, written when
 *   they differ. A given path the diff does not name is checked by one stat
 *   at H, never a listing (at most `CONFIG_CHANGE_MAX_PATHS` stats,
 *   {@link READ_CONCURRENCY} at once): a file there is equal; no entry, a
 *   folder or any other entry is 400 `config_path_not_found`.
 * - Revert (version V, its parent P, the head H): the files V changed, by the
 *   diff between P and V among the paths of V. H still holds what V wrote at
 *   a path the diff between V and H does not name, and that path is never
 *   read to tell. A named path at another size, or held on one side only:
 *   409 `config_conflict`; at one size: V's and H's sides are read and
 *   compared, other bytes are a conflict. With no conflict, each file goes
 *   back to P: P's bytes written, or removed when P lacks it.
 * Before any file is read, ChangeTally counts what the diffs name: past
 * `CONFIG_CHANGE_MAX_PATHS` changed files (counted as the diff pages, so the
 * paging stops there), `CONFIG_CHANGE_MAX_BYTES` bytes to write (each write
 * by its size in the diff), or `CONFIG_CHANGE_MAX_BYTES` bytes to compare
 * (both sides of each file of one size): 400 `config_change_too_large`,
 * nothing read, nothing saved. A write's bytes are counted again as read; a
 * compare that finds other bytes adds its write. Past a bound then, the reads
 * in flight abort and no read starts. The reads stop too when the request's
 * deadline answers. At most {@link READ_CONCURRENCY} paths are read at once,
 * each at most two files. A revert answers `config_change_too_large` before a
 * conflict: it counts every path that is not a conflict by its sizes, and a
 * compare's write as if the head still held what V wrote.
 *
 * Detail and list cost: versions never change, so what Platinum says about
 * one is kept per process, per (volume, version), in LRUs bounded by entries
 * and by bytes ({@link VersionMemo}), a load in flight weighed by the most it
 * may keep: the sample of the paths a version changed (when the path index
 * lacks them; per `max`) and the detail's files and diff. Requests share a
 * read in flight; it stops when the last request that waits on it passes its
 * deadline. Every Platinum call of the list and the detail stops with the
 * request's deadline: the versions, the version list, the listings, the diffs
 * and the file reads. Paths are sorted with {@link sortUtf8}, which
 * allocates nothing per comparison.
 * - Files: the detail lists the version in Platinum's path order, in pages of
 *   `CONFIG_VERSION_FILES_MAX` + 1 entries, and stops at
 *   `CONFIG_VERSION_FILES_MAX` + 1 files or after 10 pages
 *   (`firstConfigFiles`): it shows the first `CONFIG_VERSION_FILES_MAX`, and
 *   `files_truncated` when the listing held more or stopped early. It never
 *   lists the parent. It hashes each file as it reads it and keeps only the
 *   hash ({@link READ_CONCURRENCY} files at once), at most
 *   `CONFIG_VERSION_HASH_MAX_BYTES` of files by their listed sizes, in byte
 *   order: a file that does not fit in what is left, or whose size the
 *   listing does not name, is not read and is listed with `sha256: null`, its
 *   listed size and its mode; a later file that fits is still hashed. The
 *   diff's reads are not counted in that budget.
 * - Diff: each changed file's two sides (size and mode) come from one page of
 *   Platinum's diff between the parent and the version, the first version's
 *   from its listing ({@link changedSides}). The diff reads at most
 *   `CONFIG_VERSION_FILES_MAX` paths and `CONFIG_VERSION_DIFF_READ_MAX_BYTES`
 *   by those sizes, in byte order: a path whose two sizes together pass
 *   `CONFIG_VERSION_DIFF_TEXT_MAX_BYTES`, or that does not fit in what is
 *   left, is not read and is `too_large` with its status from the sides; a
 *   later path that fits is still read, until `CONFIG_VERSION_FILES_MAX`
 *   paths are read ({@link diffReads}). It reads the two sides of each path it takes,
 *   {@link READ_CONCURRENCY} paths ahead of the one it diffs (at most
 *   2 × (`READ_CONCURRENCY` + 1) files at once). Its text diffs are bounded in
 *   event-loop time, diff CPU and patch bytes (`detail-diff.ts`); a detail in
 *   which a file hit a time bound is never kept.
 * The list and the detail read author and message from the path index each
 * time. No error carries file content.
 */
import {
  CONFIG_CHANGE_MAX_BYTES,
  CONFIG_CHANGE_MAX_PATHS,
  CONFIG_CONFLICT_CODE,
  CONFIG_FILE_HIDDEN_CODE,
  CONFIG_FILE_NOT_TEXT_CODE,
  CONFIG_PATH_NOT_FOUND_CODE,
  CONFIG_VERSION_DIFF_MAX_BYTES,
  CONFIG_VERSION_DIFF_READ_MAX_BYTES,
  CONFIG_VERSION_DIFF_TEXT_MAX_BYTES,
  CONFIG_VERSION_FILES_MAX,
  CONFIG_VERSION_INVALID_CODE,
  CONFIG_VERSION_NO_PARENT_CODE,
  CONFIG_VERSION_NOT_FOUND_CODE,
  CONFIG_VOLUME_OFF_CODE,
  type ConfigChangeHeldResult,
  type ConfigChangeRefused,
  type ConfigChangeResult,
  type ConfigRestoreRequest,
  type ConfigRouteRefused,
  type ConfigVersionDetail,
  type ConfigVersionDiffFile,
  type ConfigVersionEntry,
  type ConfigVersionFile,
  type ConfigVersionFilesPage,
  type ConfigVersionList,
} from '@kortix/api-contract';
import type { AgentGrant } from '@kortix/db';
import { DriveStorageError, VOLUME_DIFF_PAGE_LIMIT, getVolumeCommit, listVolumeCommits, volumeCommitFirstChangedPaths, type VolumeCommit } from '../../drives/volumes';
import { PROJECT_ACTIONS } from '../../iam/actions';
import type { Actor } from '../../iam/actor';
import { authorize } from '../../iam/authorize';
import { buildDenialError } from '../../iam/denial-message';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { sortUtf8 } from '../../shared/utf8-order';
import {
  applyConfigChange,
  applyOrHoldConfigChange,
  changeBoundsRefusal,
  type ApplyConfigChangeOptions,
  type ConfigChange,
  type ConfigChangeGuard,
  type ConfigChangeHoldRule,
  type ConfigChangeOutcome,
} from '../config-source/apply-change';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { isContentPath, type ConfigPathRules } from '../config-source/config-paths';
import { configOneTreeFlag } from '../config-source/one-tree';
import { ConfigVersionInvalidError, VOLUME_VERSION_ID, type ConfigTreeEntry } from '../config-source/types';
import {
  CONFIG_SAVE_MAY_HAVE_LANDED,
  ConfigBaseUnsupportedError,
  ConfigRemovesUnsupportedError,
  authorKindOf,
  CONFIG_LIST_PAGE_ENTRIES,
  CONFIG_LISTING_TOO_LARGE_CODE,
  configFileChanges,
  configFileExistsAt,
  configFilesAfter,
  firstConfigFiles,
  readConfigFileBytes,
  type ConfigFileChange,
  type ConfigVolume,
} from '../config-volume';
import { CONFIG_PATH_MAX_BYTES, versionPathLists, versionRecords, type ConfigPathChange } from '../config-volume/paths';
import { normalizeTreePath } from '../git/mirror';
import { heldChangeHolds, personSuggests, writerHeldKey } from '../held-changes';
import { joiningHold, storeHeldChange, type ConfigSaveFailure, type ConfigSaveHeld } from '../lib/config-save';
import { triggerSaveCheck } from '../lib/config-trigger-check';
import type { ProjectRow } from '../lib/serializers';
import { diffVersionFiles } from './detail-diff';
import { hashVersionFiles } from './file-hashes';
import { VersionMemo } from './memo';
import { SharedPathBudget } from './path-budget';

/** The code of every bound of one change, as the write path answers it: 400. */
const CHANGE_TOO_LARGE_CODE = 'config_change_too_large';

/** A refusal a route sends as is: its status and its JSON body, in the write path's shape. */
export interface ConfigRouteRefusal {
  status: ConfigRouteRefused['http_status'];
  body: ConfigRouteRefused;
}

/** A route's answer: its body with status 200 (or `status`), or a refusal. */
export type ConfigRouteAnswer<T> = { ok: true; status?: 200 | 202; body: T } | ({ ok: false } & ConfigRouteRefusal);

/** A write's answer: 200 with the version, 202 when an agent's change waits for a person, or the refusal. */
export type ConfigWriteAnswer = ConfigRouteAnswer<ConfigChangeResult | ConfigChangeHeldResult>;

const refusal = (status: ConfigRouteRefusal['status'], code: string, error: string, detail: Partial<ConfigRouteRefused> = {}): { ok: false } & ConfigRouteRefusal => ({
  ok: false,
  status,
  body: { status: 'refused', http_status: status, code, error, ...detail },
});

/** A refusal of the write path, sent unchanged: its status is `http_status`, its body the whole refusal. */
const writeRefusal = (refused: ConfigChangeRefused): { ok: false } & ConfigRouteRefusal => ({ ok: false, status: refused.http_status, body: refused });

/** The answer of every route on a workspace whose config is in git. */
export function configVolumeOff(): ConfigRouteRefusal {
  return refusal(409, CONFIG_VOLUME_OFF_CODE, 'This workspace keeps its config in git: push a branch and open a change request.');
}

/** 404 for a version the config volume does not hold. */
const versionNotFound = (id: string) => refusal(404, CONFIG_VERSION_NOT_FOUND_CODE, `The config has no version "${id}".`, { version: id });

/** 400 for a version id that is not one; null for a well-formed id. */
export function versionIdRefusal(id: string): ConfigRouteRefusal | null {
  return VOLUME_VERSION_ID.test(id) ? null : refusal(400, CONFIG_VERSION_INVALID_CODE, `"${id.slice(0, 64)}" is not a config version id.`);
}

/** 404 for a write that touches a path the caller's scope hides: as `PUT /files/content` answers it, naming no path. */
const hiddenPathRefusal = () => refusal(404, CONFIG_FILE_HIDDEN_CODE, 'File not found. Nothing was saved.');

/** A write whose agent and skill scope the config cannot decide, because a version it needs does not compile: 409 (A4.9). */
export const CONFIG_INVALID_CODE = 'config_invalid';

/**
 * 409 {@link CONFIG_INVALID_CODE}: the config at `version` does not compile, so the writer's agent and skill scope there
 * cannot be decided (the route's scope fails closed). `files`: the files that break it that the writer reads; none
 * named otherwise. Nothing saved, never held.
 */
export function configInvalidRefusal(version: string, files: readonly string[]): ConfigRouteRefusal {
  const named = files.length ? ` (${files.join(', ')})` : '';
  return refusal(
    409,
    CONFIG_INVALID_CODE,
    `The config at version ${version} does not compile${named}, so which agent and skill files this write touches cannot be decided. Nothing was saved. A person who manages the workspace fixes the config; then write again.`,
    { version, ...(files.length ? { files: [...files] } : {}) },
  );
}

/**
 * The {@link HiddenPaths} of a scope that failed closed because the config at `versions` could not be read: it hides
 * every path, and names the versions so a writer's {@link ConfigWriter.undecidedRefusal} can say why.
 */
export type UndecidedPaths = ((path: string) => boolean) & { readonly undecidedAt: readonly string[] };

/** The scope of {@link UndecidedPaths}: every path hidden, for `versions`. */
export function undecidedPaths(versions: readonly string[]): UndecidedPaths {
  return Object.assign((_path: string) => true, { undecidedAt: [...versions] });
}

/** The answer of a write that touches a path `hidden` hides: 409 when the scope is undecided and the writer says why, else 404. */
async function hiddenWriteRefusal(writer: ConfigWriter, hidden: HiddenPaths): Promise<ConfigWriteAnswer> {
  const at = (hidden as Partial<UndecidedPaths> | null)?.undecidedAt;
  const undecided = at?.length && writer.undecidedRefusal ? await writer.undecidedRefusal(at) : null;
  return undecided ? { ok: false, ...undecided } : hiddenPathRefusal();
}

// ─── the caller's scope ──────────────────────────────────────────────────────

/** A test for paths the caller's scope hides; null when it hides none. */
export type HiddenPaths = ((path: string) => boolean) | null;

/** The caller's agent and skill scope at the head and at each of `refs` (at most 2), as one test; every path when a ref's config cannot be read. */
export type ScopeAt = (refs: string[]) => Promise<HiddenPaths>;

/**
 * The caller's scope for a list: null when it does not apply. `at(ref)`: the
 * test at the head and `ref`, or undefined when that ref's config could not
 * be read (every path of it is then hidden).
 */
export type ListScope = (refs: string[]) => Promise<{ at: (ref: string) => HiddenPaths | undefined } | null>;

// ─── who may save directly ───────────────────────────────────────────────────

/** The caller of a write route, as the route reads it from the request. */
export interface ConfigWriter {
  actor: Actor;
  /** `c.get('authType')`. */
  authType: string;
  /** `isProjectSessionPrincipal(c)`: the request acts for a session, never as the person. */
  sessionPrincipal: boolean;
  /** `getAgentGrant(c)`: the session's kortix.yaml grant, when it has one. */
  agentGrant: AgentGrant | null;
  /** `callerKortixSessionId(c)`: the session whose one open held change an agent's held change joins. */
  sessionId: string | null;
  /** `c.get('onBehalfOfUserId')`: the person an agent session acts for, whom the trigger checks ask. Undefined: read from the credential. */
  onBehalfOfUserId?: string | null;
  /** Whether the request may still answer a hold (`claimRequestAnswer`): asked last, before a hold commits. */
  claimAnswer?: () => boolean;
  /** `configHoldRule` of this writer: set for an agent session (My Kortix included), whose change may be held; undefined for a person. */
  hold: ConfigChangeHoldRule | undefined;
  /** The caller's agent and skill scope, as a write asks it (`need: 'write'`). */
  hiddenAt: ScopeAt;
  /**
   * `path_access` on: the caller's read scope. A path it hides is one no
   * version holds: a restore that names it answers as for a missing path,
   * before any read of the file; a whole restore leaves it; no conflict names
   * it. Unset while the flag is off.
   */
  readHiddenAt?: ScopeAt;
  /**
   * `path_access` on (A4.9): the answer of a write whose scope failed closed because the config at `versions` does not
   * compile ({@link UndecidedPaths}), or null when none of them is a version that does not compile (a read failed):
   * the write then answers 404 as a hidden path. Unset while the flag is off.
   */
  undecidedRefusal?: (versions: readonly string[]) => Promise<ConfigRouteRefusal | null>;
  /**
   * A check before the write path refused this agent session's change (the
   * agent boundary in view mode, middleware/agent-operation-gate.ts
   * `configBoundaryHold`): the change is held for a person with this reason,
   * never saved. A writer that cannot hold it answers this refusal.
   */
  needsPerson?: ConfigChangeRefused | null;
}

/** The write path's options for `writer`: the restore's `guard`, and the request's deadline (no save once it answered). */
const writeOptions = (writer: ConfigWriter, guard: ConfigChangeGuard | undefined, deadline: AbortSignal | undefined): ApplyConfigChangeOptions => ({
  authType: writer.authType,
  sessionPrincipal: writer.sessionPrincipal,
  ...(guard ? { guard } : {}),
  ...(deadline ? { signal: deadline } : {}),
});

/**
 * Null when `writer` may write a config change of `project` through these
 * routes; else the refusal. A person (no hold rule) needs
 * `project.gitops.push`: they save directly. An agent session, My Kortix
 * included (a hold rule), passes here: the hold rule decides whether its
 * change is saved or held (see the header). With `path_access` on a person
 * has a hold rule too (`when_access_needed`): their level on each changed
 * path decides between a save and a suggestion (Drive-style Access Plan
 * A3.1), and `project.gitops.push` is not asked.
 */
export async function directApplyRefusal(writer: ConfigWriter, project: ProjectRow): Promise<ConfigRouteRefusal | null> {
  if (writer.hold) return null;
  const action = PROJECT_ACTIONS.PROJECT_GITOPS_PUSH;
  const verdict = await authorize(writer.actor, action, { type: 'project', id: project.projectId });
  return verdict.allowed ? null : refusal(403, verdict.reason ?? 'forbidden', buildDenialError(action, verdict.reason).message, { action });
}

// ─── outcomes ────────────────────────────────────────────────────────────────

/** The answer of a write: 200 with the version (`noop` as the write path says), or the refusal unchanged. */
function answerOutcome(outcome: ConfigChangeOutcome): ConfigWriteAnswer {
  if (outcome.status === 'applied') return { ok: true, body: { status: 'applied', version: outcome.version, noop: outcome.noop === true } };
  if (outcome.status === 'refused') return writeRefusal(outcome);
  // `head_moved` comes from the git store only, which these routes never write.
  return refusal(409, CONFIG_CONFLICT_CODE, 'Another write moved the config; nothing was saved. Read the config again and redo the change.');
}

/** A held change as these routes answer it: 202 with `status: "held"` and the change request, or why it could not be held (nothing saved). */
function heldAnswer(stored: ConfigSaveHeld | ConfigSaveFailure): ConfigWriteAnswer {
  if (stored.held) return { ok: true, status: 202, body: { status: 'held', ...stored.body } };
  if (stored.conflict) return refusal(409, CONFIG_CONFLICT_CODE, `${stored.error}. Nothing was saved. Read the config again and redo the change.`);
  const { error: _error, code: _code, ...detail } = stored.body;
  // Every other failure to hold names its code (`storeHeldChange`).
  return refusal(stored.status, stored.code!, stored.error, detail as Partial<ConfigRouteRefused>);
}

/**
 * Write `change` as `writer`, through the one write path: a person's change
 * is saved or refused (`applyConfigChange`); an agent session's (My Kortix
 * too) is saved, refused or held by its hold rule (`applyOrHoldConfigChange`),
 * and a held change is stored as the open held change of its session
 * (`storeHeldChange`): 202. A change of a path that held change holds joins
 * it, even when the agent may save it. `guard` is a restore's scope, for a
 * save; a held change is merged later on its own paths (see the header).
 * Nothing is saved once `deadline` aborted, and a hold commits only while the
 * request may still answer it (`writer.claimAnswer`). `callerText`: the caller
 * sent the files' text itself (a restore and a revert read it from a version).
 */
async function writeChange(
  writer: ConfigWriter,
  project: ProjectRow,
  change: ConfigChange,
  guard: ConfigChangeGuard | undefined,
  deadline: AbortSignal | undefined,
  callerText = false,
): Promise<ConfigWriteAnswer> {
  // The agent and pinned-session checks of the triggers the change adds or changes, asked of the writer itself
  // (config-trigger-check.ts): a person's refused write answers 403; an agent's is held for a person, even when it
  // may automerge. A restore and a revert write through here too, so a trigger they bring back is asked as well.
  const check = triggerSaveCheck(writer.actor, { binding: writer.sessionId, onBehalfOfUserId: writer.onBehalfOfUserId }, async () => project, new Set(change.files.map((f) => f.path)));
  const options: ApplyConfigChangeOptions = { ...writeOptions(writer, guard, deadline), check, ...(callerText ? { callerText } : {}) };
  const refusedBefore = writer.needsPerson ?? null;
  if (!writer.hold) return refusedBefore ? writeRefusal(refusedBefore) : answerOutcome(await applyConfigChange(writer.actor, project, change, options));
  const joins = await heldChangeHolds(project.projectId, writerHeldKey(writer, personSuggests(project)) ?? writer.sessionId, [...change.files.map((f) => f.path), ...change.removes]);
  // A change a check before the write path refused is held whole (`joiningHold`), as `saveConfigChange` holds it.
  let outcome = await applyOrHoldConfigChange(writer.actor, project, change, { ...options, hold: joins || refusedBefore ? joiningHold(writer.hold) : writer.hold, ...(joins ? { joinsHeld: true } : {}) });
  if (outcome.status === 'held' && refusedBefore && !outcome.needs_person) outcome = { ...outcome, needs_person: refusedBefore };
  // A change equal to its base holds nothing: the refused check answers, as it did before.
  if (outcome.status === 'applied' && refusedBefore) return writeRefusal(refusedBefore);
  if (outcome.status !== 'held') return answerOutcome(outcome);
  return heldAnswer(await storeHeldChange(writer, project, outcome, change.message));
}

/**
 * `answer` of a restore or a revert on `base` without a path `unreadable`
 * hides (the caller's read scope, `path_access` on): a 409 `config_conflict`
 * whose `files` name one lists the others only, and its message names those
 * only. Every other answer, and every answer while the flag is off, as given.
 */
function withoutUnreadable(answer: ConfigWriteAnswer, unreadable: HiddenPaths, base: string): ConfigWriteAnswer {
  if (!unreadable || answer.ok || answer.body.code !== CONFIG_CONFLICT_CODE || !Array.isArray(answer.body.files)) return answer;
  const files = answer.body.files.filter((path) => !unreadable(path));
  if (files.length === answer.body.files.length) return answer;
  const named = files.length ? files.join(', ') : 'the config';
  return { ...answer, body: { ...answer.body, files, error: `Another write changed ${named} since ${base}; nothing was saved. Read the config again and redo the change.` } };
}

/**
 * A storage answer the caller can act on: a save that may have landed
 * (`CONFIG_SAVE_MAY_HAVE_LANDED`: read the versions before sending it again),
 * a storage service without the save contract, or changes between a version
 * and the head that fill more pages of Platinum's diff than one write reads
 * (`diff_too_large`: 400 `config_change_too_large`, as the other bounds of a
 * change; no outage; the changes on the head decide it; a restore's guard
 * diff answers its own 503 `config_busy` in the write path). The list and the
 * detail never get one: they read one diff page at most and answer
 * `paths_truncated` past it. Null for anything else (an outage is the global
 * handler's 503).
 */
export function storageRefusal(err: unknown): ConfigRouteRefusal | null {
  if (err instanceof ConfigBaseUnsupportedError || err instanceof ConfigRemovesUnsupportedError) return refusal(503, err.code, `${err.message}.`);
  if (err instanceof DriveStorageError && err.code === 'diff_too_large') {
    return refusal(
      400,
      CHANGE_TOO_LARGE_CODE,
      `${err.message}: more than one request reads. Nothing was saved. The changes on the head decide it: a retry gets the same answer until the head changes.`,
    );
  }
  const landed: string[] = Object.values(CONFIG_SAVE_MAY_HAVE_LANDED);
  if (err instanceof DriveStorageError && err.code && landed.includes(err.code)) {
    return refusal(err.status === 409 ? 409 : 503, err.code, 'The save may have landed. Read the config versions before you send it again.');
  }
  return null;
}

// ─── per-process memo of immutable version reads ─────────────────────────────

/** What a detail reads from Platinum for one version, every path included: kept per (volume, version). */
interface VersionContent {
  files: ConfigVersionFile[];
  filesTruncated: boolean;
  diff: ConfigVersionDiffFile[];
  /** The sides of the changed files filled more than the one diff page the detail reads: the diff names the files of that page. */
  sidesTruncated: boolean;
  /** False when a file hit a time bound of the diff: the content is then never kept. */
  complete: boolean;
}

/**
 * The paths the list names of one version at most. A list page of
 * `CONFIG_VERSIONS_PAGE_MAX` (100) versions then answers at most 10,000
 * paths, and for each version reads at most 101 rows of the path index or
 * ONE diff page of 100 changes, and sorts at most 200 paths. A list row shows
 * a few paths of a version; the detail names up to {@link VERSION_PATHS_MAX}.
 */
export const LIST_PATHS_PER_VERSION = 100;
/**
 * The paths the detail and a revert name of one version at most
 * (`CONFIG_VERSION_FILES_MAX`, 1,000): the detail's diff reads at most that
 * many paths, and a revert of a version that changed more answers 400.
 */
const VERSION_PATHS_MAX = CONFIG_VERSION_FILES_MAX;
/**
 * The paths one detail's read of files and diff holds at most: the changed
 * paths it diffs (1,000), its listing (the files it keeps and the page it
 * parses: 2 × 1,001) and one page of Platinum's diff for the sides of the
 * changed files (10,000 changes, a path and an old path each: 20,000).
 * 23,002 in all.
 */
export const DETAIL_CONTENT_PATHS = VERSION_PATHS_MAX + 2 * (CONFIG_VERSION_FILES_MAX + 1) + 2 * VOLUME_DIFF_PAGE_LIMIT;
/**
 * The paths that the loads in flight of the list and the detail hold in one
 * process at most, together: 100,000. A list's sample of one version holds
 * 200 (one diff page of 100 changes, a path and an old path each), a
 * detail's or a revert's changed paths 2,000, a detail's files and diff
 * {@link DETAIL_CONTENT_PATHS} (23,002).
 */
export const CONFIG_VERSION_PATHS_IN_FLIGHT_MAX = 100_000;
/**
 * The paths one workspace's loads hold in one process at most, waits
 * included: 25,000, a quarter of {@link CONFIG_VERSION_PATHS_IN_FLIGHT_MAX}.
 * One detail's files and diff (23,002) fit; a second waits in the
 * workspace's own queue, never in the shared one. The guarantee: 3
 * workspaces at their most hold 75,000 together, so the ask of any other
 * workspace (a list sample of 200, a detail's or a revert's 2,000, a
 * detail's 23,002) fits in the 25,000 left at once. A workspace waits for
 * another's paths only while 4 or more other workspaces hold paths in the
 * same process; past its own share, its loads wait for each other.
 */
export const CONFIG_VERSION_PATHS_PER_WORKSPACE_MAX = CONFIG_VERSION_PATHS_IN_FLIGHT_MAX / 4;
// replica-local: each replica bounds the paths its own loads in flight hold; a wait never spans replicas.
export const configVersionPathsInFlight = new SharedPathBudget(CONFIG_VERSION_PATHS_IN_FLIGHT_MAX, CONFIG_VERSION_PATHS_PER_WORKSPACE_MAX);

/** Samples of changed paths (from Platinum's diff) one process keeps, and the characters of their paths in all. */
const CHANGED_PATHS_MEMO_MAX = 2_000;
const CHANGED_PATHS_MEMO_MAX_BYTES = 8 * 1024 * 1024;
/** Version details (files and diff) one process keeps, and the characters of their paths, hashes and patches in all. */
const CONTENT_MEMO_MAX = 32;
const CONTENT_MEMO_MAX_BYTES = 32 * 1024 * 1024;

/** At most `max` of the paths a version changed, in byte order; `truncated` when it changed more. */
interface PathSample {
  paths: string[];
  truncated: boolean;
}

/** The weight of a memo entry: the characters it holds, plus a fixed 32 per path for the object around each. */
const weighPaths = (read: PathSample) => read.paths.reduce((n, path) => n + path.length + 32, 32);
const weighContent = (content: VersionContent) =>
  content.files.reduce((n, f) => n + f.path.length + (f.sha256?.length ?? 0) + 32, 0) + content.diff.reduce((n, d) => n + d.path.length + (d.patch?.length ?? 0) + 32, 0);
/** What a sample of `max` paths may weigh, while it loads: each path at the longest a config path is (1,024 bytes). */
const sampleLoading = (max: number) => 32 + max * (CONFIG_PATH_MAX_BYTES + 32);
/** What a detail's files and diff may weigh, while they load: 1,000 files with a hash, 1,000 diff entries and every patch byte. 4,273,152. */
const CONTENT_LOADING = VERSION_PATHS_MAX * (CONFIG_PATH_MAX_BYTES + 64 + 32) + VERSION_PATHS_MAX * (CONFIG_PATH_MAX_BYTES + 32) + CONFIG_VERSION_DIFF_MAX_BYTES;

// replica-local: versions never change; each replica keeps what it read of one, bounded by entries and bytes, and a miss reads Platinum again.
const changedPathsMemo = new VersionMemo<PathSample>({ entries: CHANGED_PATHS_MEMO_MAX, bytes: CHANGED_PATHS_MEMO_MAX_BYTES }, weighPaths);
// replica-local: versions never change; each replica keeps what it read of one, bounded by entries and bytes, and a miss reads Platinum again.
const contentMemo = new VersionMemo<VersionContent>({ entries: CONTENT_MEMO_MAX, bytes: CONTENT_MEMO_MAX_BYTES }, weighContent);

/** Run `load` while it holds `paths` of the per-process budget, in workspace `projectId`'s share; the wait for them stops with `signal`. */
async function holdingPaths<T>(projectId: string, paths: number, signal: AbortSignal, load: () => Promise<T>): Promise<T> {
  const giveBack = await configVersionPathsInFlight.hold(projectId, paths, signal);
  try {
    return await load();
  } finally {
    giveBack();
  }
}

/** What the two memos weigh now, the loads in flight included (tests and diagnostics). */
export function configVersionMemoBytes(): { samples: number; details: number } {
  return { samples: changedPathsMemo.bytes, details: contentMemo.bytes };
}

/** Drop every memoized version read (tests). */
export function resetConfigVersionMemo(): void {
  changedPathsMemo.clear();
  contentMemo.clear();
}

const memoKey = (cv: ConfigVolume, id: string) => `${cv.volume.name}|${id}`;

// ─── reads ───────────────────────────────────────────────────────────────────

/** Platinum's version `id`, or null when the volume does not hold it. The call stops with `signal`. */
async function readVersion(cv: ConfigVolume, id: string, signal?: AbortSignal): Promise<VolumeCommit | null> {
  try {
    return await getVolumeCommit(cv.volume, id, signal ? { signal } : {});
  } catch (err) {
    if (err instanceof DriveStorageError && (err.code === 'commit_not_found' || err.code === 'read_point_gone' || (err.status === 404 && err.code !== 'volume_not_found'))) return null;
    throw err;
  }
}

/** The version before `commit`: Platinum's `parent_id`, else the next older version it lists (one call that stops with `signal`). */
async function parentOf(cv: ConfigVolume, commit: VolumeCommit, signal?: AbortSignal): Promise<string | null> {
  if (commit.parent_id !== undefined) return commit.parent_id;
  const [older] = await listVolumeCommits(cv.volume, 1, { before: commit.id, ...(signal ? { signal } : {}) });
  return older?.id ?? null;
}

/** Platinum diffs one version list asks at once, for versions the path index lacks. */
const DIFF_CONCURRENCY = 8;

/**
 * At most `max` of the paths version `id` changed against its parent, from
 * ONE page of Platinum's diff of `max` changes (memoized per volume, version
 * and `max`): each change's path and a rename's old path, at most `2 × max`,
 * sorted, the first `max` kept; `truncated` when the diff holds more. The
 * read holds `2 × max` paths of the per-process budget, in workspace
 * `projectId`'s share, while it runs; the wait for them and the read stop
 * with `deadline` (a read that other requests share stops when the last of
 * them stops waiting).
 */
function changedPathSample(cv: ConfigVolume, projectId: string, id: string, max: number, deadline?: AbortSignal): Promise<PathSample> {
  return changedPathsMemo.get(
    `${memoKey(cv, id)}|${max}`,
    (signal) =>
      holdingPaths(projectId, 2 * max, signal, async () => {
        const page = await volumeCommitFirstChangedPaths(cv.volume, id, { limit: max, signal });
        const paths = sortUtf8(page.paths);
        return { paths: paths.slice(0, max), truncated: page.more || paths.length > max };
      }),
    undefined,
    deadline,
    sampleLoading(max),
  );
}

/** Who made `commit` and why, and when: from the path index (`record`), else from Platinum. */
function headerOf(commit: VolumeCommit, record: ConfigPathChange | undefined): Pick<ConfigVersionEntry, 'author' | 'message' | 'created_at'> {
  const said = commit.on_behalf_of;
  return {
    author: record?.author ?? (said ? { kind: authorKindOf(said.kind), id: said.id, label: said.label } : { kind: 'system' as const, id: null, label: 'Kortix' }),
    message: record?.message ?? commit.message ?? '',
    created_at: record?.createdAt ?? commit.created_at,
  };
}

/**
 * Each version as a request names it: author and message from the path
 * index, else Platinum's; at most `max` of its paths, from the index (at
 * most `max + 1` rows per version), else from ONE page of `max` changes of
 * Platinum's diff against its parent ({@link changedPathSample}; none for a
 * version with no parent), which stops with `deadline`. A version that
 * changed more has `paths_truncated`. At most {@link DIFF_CONCURRENCY} diff
 * pages at once.
 */
async function entriesOf(
  cv: ConfigVolume,
  projectId: string,
  versions: Array<{ commit: VolumeCommit; parent: string | null }>,
  max: number,
  deadline?: AbortSignal,
): Promise<ConfigVersionEntry[]> {
  const ids = versions.map((v) => v.commit.id);
  const [records, indexed] = await Promise.all([versionRecords(projectId, ids), versionPathLists(projectId, ids, max)]);
  return mapWithConcurrency(versions, DIFF_CONCURRENCY, async ({ commit, parent }) => {
    const sample: PathSample = indexed.get(commit.id) ?? (parent ? await changedPathSample(cv, projectId, commit.id, max, deadline) : { paths: [], truncated: false });
    return {
      id: commit.id,
      parent_id: parent,
      ...headerOf(commit, records.get(commit.id)),
      paths: sample.paths,
      ...(sample.truncated ? { paths_truncated: true } : {}),
    };
  });
}

/** The test that hides a path of a version in a scoped list: hidden at the head, at the version, or at its parent; everything when a config could not be read. */
function listHidden(scope: { at: (ref: string) => HiddenPaths | undefined }, id: string, parent: string | null): (path: string) => boolean {
  const tests = [scope.at(id), ...(parent ? [scope.at(parent)] : [])];
  if (tests.some((t) => t === undefined)) return () => true;
  const deny = tests.filter((t): t is (path: string) => boolean => typeof t === 'function');
  return (path) => deny.some((t) => t(path));
}

/**
 * `GET /config/versions`: newest first, `limit` per page, older than the
 * version `cursor` names, each with at most {@link LIST_PATHS_PER_VERSION}
 * of its paths. `scope` (when the caller's scope applies; the route caps
 * `limit` then) hides each version's paths at that version. Every Platinum
 * call (the cursor's version, the version list, one diff page per version
 * the path index lacks) stops with `deadline`.
 */
export async function listConfigVersionPage(
  cv: ConfigVolume,
  projectId: string,
  page: { limit: number; cursor?: string },
  scope: ListScope | null,
  deadline?: AbortSignal,
): Promise<ConfigRouteAnswer<ConfigVersionList>> {
  if (page.cursor !== undefined) {
    if (!VOLUME_VERSION_ID.test(page.cursor)) return refusal(400, CONFIG_VERSION_INVALID_CODE, 'The cursor is not a config version id.');
    if (!(await readVersion(cv, page.cursor, deadline))) return versionNotFound(page.cursor);
  }
  // One more than asked: it says whether more follow, and it is the last one's parent.
  const commits = await listVolumeCommits(cv.volume, page.limit + 1, { ...(page.cursor ? { before: page.cursor } : {}), ...(deadline ? { signal: deadline } : {}) });
  const shown = commits.slice(0, page.limit).map((commit, i) => ({ commit, parent: commit.parent_id !== undefined ? commit.parent_id : (commits[i + 1]?.id ?? null) }));
  const entries = await entriesOf(cv, projectId, shown, LIST_PATHS_PER_VERSION, deadline);
  const refs = [...new Set(shown.flatMap((v) => [v.commit.id, ...(v.parent ? [v.parent] : [])]))];
  const scoped = scope ? await scope(refs) : null;
  return {
    ok: true,
    body: {
      versions: entries.map((e) => {
        if (!scoped) return e;
        const hidden = listHidden(scoped, e.id, e.parent_id);
        return { ...e, paths: e.paths.filter((path) => !hidden(path)) };
      }),
      next_cursor: commits.length > page.limit ? (shown.at(-1)?.commit.id ?? null) : null,
      head: cv.head!,
    },
  };
}

/** Files one version read fetches at once; the paths a restore or a revert compares at once. */
const READ_CONCURRENCY = 8;

/** A listed size, or null when the listing names none. */
const listedSize = (entry: ConfigTreeEntry) => (entry.size !== null && Number.isFinite(entry.size) ? entry.size : null);

/** Keep the caller's cancellation reason: the volume transport wraps aborts as storage outages. */
async function fileAt(cv: ConfigVolume, at: string, path: string, signal: AbortSignal): Promise<Uint8Array> {
  try {
    return await readConfigFileBytes(cv, path, { at, signal });
  } catch (err) {
    signal.throwIfAborted();
    throw err;
  }
}

/** One side of a changed file as the detail's diff reads it: its size (null when nobody names it) and mode; null where the version holds no file there. */
type DiffSide = { size: number | null; mode?: number } | null;

/** A changed file's side at the parent (`from`) and at the version (`to`). */
interface DiffSides {
  from: DiffSide;
  to: DiffSide;
}

/**
 * The two sides of each path of `changed` that version `id` changed as a
 * file, from ONE page of Platinum's diff between `parent` and `id` (10,000
 * changes; sizes and modes from the two versions' indexes; no file read): a
 * path the diff does not name holds the same entry at both and has no
 * sides, as a folder has none. `truncated`: the diff holds more than that
 * page, so a changed file past it has no sides either. A version with no
 * parent adds every file it holds: its sides come from the version's listing
 * (`listing`), and a changed path an incomplete listing does not name has a
 * size nobody knows. The diff stops with `signal`.
 */
async function changedSides(
  cv: ConfigVolume,
  id: string,
  parent: string | null,
  changed: readonly string[],
  listing: { files: ConfigTreeEntry[]; complete: boolean },
  signal: AbortSignal,
): Promise<{ sides: Map<string, DiffSides>; truncated: boolean }> {
  const sides = new Map<string, DiffSides>();
  if (changed.length === 0) return { sides, truncated: false };
  if (parent) {
    const wanted = new Set(changed);
    try {
      for await (const file of configFileChanges(cv, parent, id, { signal, maxPages: 1 })) if (wanted.has(file.path)) sides.set(file.path, file);
    } catch (err) {
      // Past the one page: the sides it named stand; the version shows `paths_truncated`.
      if (err instanceof DriveStorageError && err.code === 'diff_too_large') return { sides, truncated: true };
      throw err;
    }
    return { sides, truncated: false };
  }
  const listed = new Map(listing.files.map((entry) => [entry.path, entry]));
  for (const path of changed) {
    const entry = listed.get(path);
    if (entry) sides.set(path, { from: null, to: { size: listedSize(entry), ...(entry.mode !== undefined ? { mode: entry.mode } : {}) } });
    else if (!listing.complete) sides.set(path, { from: null, to: { size: null } });
  }
  return { sides, truncated: false };
}

/**
 * The paths of `changed` (in byte order) the diff reads, by the sizes of both
 * sides (an absent side is 0 bytes), taken in order while they fit in
 * `CONFIG_VERSION_DIFF_READ_MAX_BYTES`, at most `CONFIG_VERSION_FILES_MAX` of
 * them (empty files cost no bytes, so the count bounds the reads too). A path
 * whose two sizes together pass `CONFIG_VERSION_DIFF_TEXT_MAX_BYTES` (its
 * entry would be `too_large` once read), that does not fit in what is left,
 * that comes after the count is reached, or whose size nobody names (its read
 * could not be counted) is not read: its entry is `too_large`, its status
 * from the sides. A later path that fits is still read while the count
 * allows. A path with no sides has no entry.
 */
function diffReads(changed: readonly string[], sides: Map<string, DiffSides>) {
  const read: string[] = [];
  const unread = new Map<string, ConfigVersionDiffFile>();
  let left = CONFIG_VERSION_DIFF_READ_MAX_BYTES;
  for (const path of changed) {
    const side = sides.get(path);
    if (!side) continue;
    const [b, a] = [side.from ? side.from.size : 0, side.to ? side.to.size : 0];
    const bytes = b === null || a === null ? Number.POSITIVE_INFINITY : b + a;
    if (read.length < CONFIG_VERSION_FILES_MAX && bytes <= CONFIG_VERSION_DIFF_TEXT_MAX_BYTES && bytes <= left) {
      left -= bytes;
      read.push(path);
      continue;
    }
    unread.set(path, { path, status: !side.from ? 'added' : !side.to ? 'removed' : 'changed', patch: null, patch_omitted: 'too_large' });
  }
  return { read, unread };
}

/**
 * The files of version `id` and its diff against `parent` for `changed` (see
 * the header). Files: the first {@link CONFIG_VERSION_FILES_MAX} of its
 * listing, which stops one file past them ({@link firstConfigFiles}); the
 * ones {@link filesToHash} takes are hashed as they are read and their bytes
 * dropped, the others are not read (`sha256` null, the listed size and
 * mode). Diff: the sides of {@link changedSides}; the paths {@link diffReads}
 * takes are read in pairs, diffed and dropped, within the bounds of
 * `detail-diff.ts`; the others are `too_large` unread. Every listing, diff
 * and read stops with `signal`.
 */
async function readVersionContent(cv: ConfigVolume, id: string, parent: string | null, changed: string[], signal: AbortSignal): Promise<VersionContent> {
  const listing = await firstConfigFiles(cv, { at: id, maxFiles: CONFIG_VERSION_FILES_MAX + 1, signal });
  const listed = listing.files.slice(0, CONFIG_VERSION_FILES_MAX);
  const files = await hashVersionFiles(listed, (path, readSignal) => fileAt(cv, id, path, readSignal), signal);
  const { sides, truncated: sidesTruncated } = await changedSides(cv, id, parent, changed, listing, signal);
  const plan = diffReads(changed, sides);
  const { diff, timeBound } = await diffVersionFiles(plan.read, READ_CONCURRENCY, async (path) => {
    const { from, to } = sides.get(path)!;
    const [before, after] = await Promise.all([from && parent ? fileAt(cv, parent, path, signal) : null, to ? fileAt(cv, id, path, signal) : null]);
    return { path, before, after, modes: [from?.mode, to?.mode] };
  });
  const entries = new Map([...plan.unread, ...diff.map((d) => [d.path, d] as const)]);
  return {
    files,
    filesTruncated: listing.files.length > CONFIG_VERSION_FILES_MAX || !listing.complete,
    diff: changed.flatMap((path) => entries.get(path) ?? []),
    sidesTruncated,
    complete: !timeBound,
  };
}

/**
 * `GET /config/versions/:id`: the version, its files (sha256, size, mode),
 * and its diff against its parent for the paths it changed, without the
 * paths the caller's scope hides at the head, the version or its parent (all
 * of them when the config at the version or its parent cannot be read). It
 * names at most {@link VERSION_PATHS_MAX} of the paths the version changed,
 * and diffs those whose sides one diff page names: `paths_truncated` when the
 * version changed more, or the sides filled more than that page. Its files
 * and diff hold {@link DETAIL_CONTENT_PATHS} paths of the per-process budget
 * while they load. Every Platinum call, and the wait for the budget, stops
 * with `deadline`; a read that other requests share stops when the last of
 * them stops waiting.
 */
export async function readConfigVersionDetail(
  cv: ConfigVolume,
  projectId: string,
  id: string,
  hiddenAt: ScopeAt,
  deadline?: AbortSignal,
): Promise<ConfigRouteAnswer<ConfigVersionDetail>> {
  const commit = await readVersion(cv, id, deadline);
  if (!commit) return versionNotFound(id);
  const parent = await parentOf(cv, commit, deadline);
  const [entry] = await entriesOf(cv, projectId, [{ commit, parent }], VERSION_PATHS_MAX, deadline);
  const [hidden, content] = await Promise.all([
    hiddenAt(parent ? [id, parent] : [id]),
    contentMemo.get(
      memoKey(cv, id),
      (signal) => holdingPaths(projectId, DETAIL_CONTENT_PATHS, signal, () => readVersionContent(cv, id, parent, entry!.paths, signal)),
      (read) => read.complete,
      deadline,
      CONTENT_LOADING,
    ),
  ]);
  const show = (path: string) => !hidden?.(path);
  const truncated = entry!.paths_truncated === true || content.sidesTruncated;
  return {
    ok: true,
    body: {
      version: { ...entry!, paths: entry!.paths.filter(show), ...(truncated ? { paths_truncated: true } : {}) },
      files: content.files.filter((f) => show(f.path)),
      files_truncated: content.filesTruncated,
      diff: content.diff.filter((d) => show(d.path)),
    },
  };
}

/** The paths one page of {@link readConfigVersionFiles} holds while it loads: one listing page and the files it keeps. */
const FILES_PAGE_PATHS = (limit: number) => CONFIG_LIST_PAGE_ENTRIES + limit + 1;

/**
 * `GET /config/versions/:id/files`: one page of the files version `id` holds
 * (sha256, size, mode, as the detail names them), at most `limit`, in byte
 * order after the path `cursor`, without the paths the caller's scope hides
 * at the head or at the version (all of them when the config at the version
 * cannot be read). `next_cursor` is the page's last path while the version
 * holds more files the caller may read: never a path the scope hides. The
 * page reads the whole listing (at most 10 pages of 5,000 entries, else 400
 * `listing_too_large`) and holds {@link FILES_PAGE_PATHS} paths of the
 * per-process budget while it loads. Every Platinum call, and the wait for
 * the budget, stops with `deadline`.
 */
export async function readConfigVersionFiles(
  cv: ConfigVolume,
  projectId: string,
  id: string,
  hiddenAt: ScopeAt,
  page: { cursor: string | null; limit: number },
  deadline?: AbortSignal,
): Promise<ConfigRouteAnswer<ConfigVersionFilesPage>> {
  const commit = await readVersion(cv, id, deadline);
  if (!commit) return versionNotFound(id);
  const hidden = await hiddenAt([id]);
  const signal = deadline ?? AbortSignal.timeout(5 * 60_000);
  try {
    return await holdingPaths(projectId, FILES_PAGE_PATHS(page.limit), signal, async () => {
      const listed = await configFilesAfter(cv, { at: id, after: page.cursor, limit: page.limit, keep: (path) => !hidden?.(path), signal });
      const files = await hashVersionFiles(listed.files, (path, readSignal) => fileAt(cv, id, path, readSignal), signal);
      return { ok: true, body: { files, next_cursor: listed.more ? files.at(-1)!.path : null } };
    });
  } catch (err) {
    if (err instanceof DriveStorageError && err.code === CONFIG_LISTING_TOO_LARGE_CODE) return refusal(400, CONFIG_LISTING_TOO_LARGE_CODE, `${err.message}: more than one request lists.`);
    throw err;
  }
}

/** The head version as a write answers it when nothing changed (`noop`): its version and its record in the path index, no path; the read stops with `deadline`. */
async function headAnswer(cv: ConfigVolume, projectId: string, head: string, deadline?: AbortSignal): Promise<ConfigRouteAnswer<ConfigChangeResult>> {
  const commit = await readVersion(cv, head, deadline);
  if (!commit) return versionNotFound(head);
  const record = (await versionRecords(projectId, [head])).get(head);
  return { ok: true, body: { status: 'applied', version: { id: commit.id, ...headerOf(commit, record) }, noop: true } };
}

// ─── writes ──────────────────────────────────────────────────────────────────

/**
 * `POST /config/changes`: 400 `config_change_too_large` past one of its 3
 * bounds (500 paths, a 4,096-byte message, 25 MiB of files), before any other
 * check (the route's body schema leaves them to this refusal); 404 when it
 * touches a path hidden at the head or `base`; else the write path's
 * outcome, as it answers, or 202 when an agent's change is held
 * ({@link writeChange}). Nothing is saved or held once `deadline` aborted.
 */
export async function submitConfigChange(writer: ConfigWriter, project: ProjectRow, change: ConfigChange, deadline?: AbortSignal): Promise<ConfigWriteAnswer> {
  const tooLarge = changeBoundsRefusal(change);
  if (tooLarge) return writeRefusal(tooLarge);
  const bytesRefused = await plainFilesOnly(project, change);
  if ('ok' in bytesRefused) return bytesRefused;
  change = bytesRefused;
  const hidden = await writer.hiddenAt(VOLUME_VERSION_ID.test(change.base) ? [change.base] : []);
  if (hidden && [...change.files.map((f) => f.path), ...change.removes].some(hidden)) return hiddenWriteRefusal(writer, hidden);
  // A session's removal of a file it may not read answers as one of a missing file: never whether the config holds it.
  // A person's path at level none is the write path's (apply-change.ts `closedPathRefusal`): 403, held or not.
  const unreadable = change.removes.length && writer.sessionPrincipal && writer.readHiddenAt ? await writer.readHiddenAt([]) : null;
  if (unreadable && change.removes.some(unreadable)) return hiddenWriteRefusal(writer, unreadable);
  return writeChange(writer, project, change, undefined, deadline, true);
}

/**
 * `change` as `project` takes it: bytes and modes with `config_one_tree` on;
 * else text only (422 `config_file_not_text` naming the others), each file
 * with the mode it has.
 */
async function plainFilesOnly(project: ProjectRow, change: ConfigChange): Promise<ConfigChange | ({ ok: false } & ConfigRouteRefusal)> {
  if (!change.files.some((f) => f.bytes || f.mode !== undefined) || (await configOneTreeFlag(project))) return change;
  const binary = change.files.filter((f) => f.bytes && textOf(f.bytes) === null).map((f) => f.path);
  if (binary.length) return refusal(422, CONFIG_FILE_NOT_TEXT_CODE, 'These files are not UTF-8 text; a config change writes text only. Nothing was saved.', { paths: binary });
  return { ...change, files: change.files.map(({ path, content }) => ({ path, content })) };
}

/** UTF-8 text of `bytes`, or null when they are not valid UTF-8. A leading byte order mark stays. */
function textOf(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

const withCallerMessage = (first: string, message: string | undefined) => (message?.trim() ? `${first}\n\n${message.trim()}` : first);

/** The change that writes `writes` (path → bytes) and removes `removes`, in byte order, or 422 naming each file that is not text. */
function textChange(writes: Map<string, Uint8Array>, removes: string[], base: string, message: string): ConfigChange | ({ ok: false } & ConfigRouteRefusal) {
  const files: ConfigChange['files'] = [];
  const binary: string[] = [];
  for (const path of sortUtf8([...writes.keys()])) {
    const content = textOf(writes.get(path)!);
    if (content === null) binary.push(path);
    else files.push({ path, content });
  }
  if (binary.length) return refusal(422, CONFIG_FILE_NOT_TEXT_CODE, 'These files are not UTF-8 text; a config change writes text only. Nothing was saved.', { paths: binary });
  return { files, removes: sortUtf8([...removes]), base, message };
}

/** A restore or a revert found more to write, remove or compare than one change holds; the reads stop at once. */
class ChangeTooLargeError extends Error {}

/**
 * What a restore or a revert finds, counted against the bounds of one change
 * as it is found, from the sizes Platinum's diff names, before any file read:
 * - the files the diff names that it must decide (`consider`): at most
 *   `CONFIG_CHANGE_MAX_PATHS`; the writes and removes are among them;
 * - the bytes to write: a write's listed size (`reserve`), then its bytes as
 *   read (`write`): at most `CONFIG_CHANGE_MAX_BYTES`;
 * - the bytes read to compare two copies of the same size (`compare`): at
 *   most `CONFIG_CHANGE_MAX_BYTES`.
 * Past a bound: the reads in flight abort, and {@link ChangeTooLargeError}.
 * `signal` also aborts with the request's deadline.
 */
class ChangeTally {
  readonly writes = new Map<string, Uint8Array>();
  readonly removes: string[] = [];
  /** Aborts the reads in flight once a bound passed or the request's deadline answered. */
  readonly signal: AbortSignal;
  private readonly reserved = new Map<string, number>();
  private candidates = 0;
  private bytes = 0;
  private compared = 0;
  private readonly stop = new AbortController();

  constructor(
    private readonly what: 'restore' | 'revert',
    deadline?: AbortSignal,
  ) {
    this.signal = deadline ? AbortSignal.any([this.stop.signal, deadline]) : this.stop.signal;
  }

  /** One file the diff names that this restore or revert decides. */
  consider(): void {
    this.candidates++;
    this.check();
  }

  /** Two copies of one size to compare: `bytes` of both, read later. */
  compare(bytes: number): void {
    this.compared += bytes;
    this.check();
  }

  /** A write of `path` whose bytes are not read yet: `listed` of them, by the diff. */
  reserve(path: string, listed: number): void {
    this.reserved.set(path, listed);
    this.bytes += listed;
    this.check();
  }

  write(path: string, bytes: Uint8Array): void {
    this.bytes += bytes.byteLength - (this.reserved.get(path) ?? 0);
    this.reserved.delete(path);
    this.writes.set(path, bytes);
    this.check();
  }

  remove(path: string): void {
    this.removes.push(path);
    this.check();
  }

  private check(): void {
    if (this.candidates <= CONFIG_CHANGE_MAX_PATHS && this.bytes <= CONFIG_CHANGE_MAX_BYTES && this.compared <= CONFIG_CHANGE_MAX_BYTES) return;
    this.stop.abort();
    throw new ChangeTooLargeError(
      `A change writes or removes at most ${CONFIG_CHANGE_MAX_PATHS} paths and ${CONFIG_CHANGE_MAX_BYTES} bytes of files, and a ${this.what} compares at most ` +
        `${CONFIG_CHANGE_MAX_BYTES} bytes of files to find them; this ${this.what} needs more (${this.candidates} changed paths, ${this.bytes} bytes to write ` +
        `and ${this.compared} bytes to compare when it stopped counting). Nothing was saved.`,
    );
  }
}

/** Run `count`; the 400 a passed bound answers, else null. */
async function withinChangeBounds(count: () => Promise<void>): Promise<({ ok: false } & ConfigRouteRefusal) | null> {
  try {
    await count();
    return null;
  } catch (err) {
    if (err instanceof ChangeTooLargeError) return refusal(400, CHANGE_TOO_LARGE_CODE, err.message);
    throw err;
  }
}

/** The request's restore paths, normalized; a refusal naming the ones that name no file or name workspace content (`memory/`, `apps/<slug>/`). */
function restoreScope(paths: string[], tree: Pick<ConfigPathRules, 'oneTree'>): string[] | ({ ok: false } & ConfigRouteRefusal) {
  const normalized = paths.map((path) => {
    try {
      const p = normalizeTreePath(path);
      return p && !isContentPath(p, tree) ? p : null;
    } catch {
      return null;
    }
  });
  const bad = paths.filter((_, i) => !normalized[i]);
  if (bad.length) return refusal(400, 'config_path_invalid', `A restore path names one config file, relative to the config root; ${tree.oneTree ? 'memory/ is' : 'memory/ and apps/<slug>/ are'} workspace content.`, { paths: bad });
  return [...new Set(normalized as string[])];
}

/** The first line of a restore's message: how many paths, never which (a path may be hidden from a reader of the message), and the version. */
const restoreMessage = (paths: string[] | null, version: string) => `Restore ${paths ? `${paths.length} ${paths.length === 1 ? 'path' : 'paths'}` : 'all'} to ${version}`;

/**
 * `POST /config/restore`: make the head equal to `version` for `paths` (every
 * config path the caller's scope shows, when omitted) as ONE new version,
 * `base` = the head this read. A path hidden at the head or the version: 404,
 * nothing saved. It decides from Platinum's diff between the version and the
 * head (see the header): a path the diff does not name is equal and never
 * read; for a given path, one stat at the head says whether it is a file.
 * A given path at neither side: 400 `config_path_not_found`. More to
 * decide, write or compare than one change holds: 400
 * `config_change_too_large`, counted before any file read (a compare that
 * finds other bytes adds its write then). Every path already equal: 200
 * `noop`, nothing saved. Its scope guards the save (`guard`): a file of it
 * that another write moves before the save answers 409. An agent's restore
 * that is held (202) is the change it built; its merge guards that change's
 * own paths (see the header).
 */
export async function restoreConfig(
  writer: ConfigWriter,
  project: ProjectRow,
  cv: ConfigVolume,
  request: ConfigRestoreRequest,
  deadline?: AbortSignal,
): Promise<ConfigWriteAnswer> {
  const invalid = versionIdRefusal(request.version);
  if (invalid) return { ok: false, ...invalid };
  const head = cv.head!;
  if (!(await readVersion(cv, request.version, deadline))) return versionNotFound(request.version);
  const tree = { oneTree: resolveFeatureFlag(project.metadata, 'config_one_tree') };
  const scope = request.paths ? restoreScope(request.paths, tree) : null;
  if (scope && 'ok' in scope) return scope;
  const hidden = await writer.hiddenAt([request.version]);
  if (scope && hidden && scope.some(hidden)) return hiddenWriteRefusal(writer, hidden);
  // `path_access` on: a path the caller may not read is one neither side holds (`readHiddenAt`).
  const unreadable = writer.readHiddenAt ? await writer.readHiddenAt([request.version]) : null;
  const left: HiddenPaths = unreadable ? (path) => !!hidden?.(path) || unreadable(path) : hidden;
  const given = scope ? new Set(unreadable ? scope.filter((path) => !unreadable(path)) : scope) : null;
  const inScope = (path: string) => (given ? given.has(path) : !isContentPath(path, tree) && !left?.(path));
  const tally = new ChangeTally('restore', deadline);
  /** Each file of the scope the version and the head hold differently: its side at the version (`from`) and at the head (`to`). */
  const differ = new Map<string, ConfigFileChange>();
  const tooMany = await withinChangeBounds(async () => {
    for await (const file of configFileChanges(cv, request.version, head, { signal: tally.signal })) {
      if (!inScope(file.path)) continue;
      tally.consider();
      differ.set(file.path, file);
    }
  });
  if (tooMany) return tooMany;
  if (scope) {
    // A given path the diff does not name holds the same entry at both: one stat at the head says whether that is a file (never a listing of the tree).
    const unnamed = scope.filter((path) => !differ.has(path));
    // A path the caller may not read is never looked up: it answers as missing.
    const asked = unreadable ? unnamed.filter((path) => !unreadable(path)) : unnamed;
    const atHead = await mapWithConcurrency(asked, READ_CONCURRENCY, (path) => configFileExistsAt(cv, path, head, tally.signal));
    const held = new Set(asked.filter((_, i) => atHead[i]));
    const missing = unnamed.filter((path) => !held.has(path));
    if (missing.length) return refusal(400, CONFIG_PATH_NOT_FOUND_CODE, `Neither ${request.version} nor the head holds a file at these paths.`, { paths: missing });
  }
  const tooLarge = await withinChangeBounds(async () => {
    // Every remove, write and compare is counted from the diff's sizes before the first read.
    const toWrite: string[] = [];
    const toCompare: string[] = [];
    for (const [path, { from: then, to: now }] of differ) {
      if (!then) tally.remove(path);
      else if (!now || then.size !== now.size) {
        tally.reserve(path, then.size);
        toWrite.push(path);
      } else {
        tally.compare(then.size + now.size);
        toCompare.push(path);
      }
    }
    const read = (at: string, path: string) => fileAt(cv, at, path, tally.signal);
    const compare = new Set(toCompare);
    await mapWithConcurrency([...toWrite, ...toCompare], READ_CONCURRENCY, async (path) => {
      // A write for certain reads the version's side only; two copies of one size are both read and compared.
      if (!compare.has(path)) return tally.write(path, await read(request.version, path));
      const [then, now] = await Promise.all([read(request.version, path), read(head, path)]);
      if (Buffer.compare(then, now) !== 0) tally.write(path, then);
    });
  });
  if (tooLarge) return tooLarge;
  if (tally.writes.size === 0 && tally.removes.length === 0) return headAnswer(cv, project.projectId, head, deadline);
  const change = textChange(tally.writes, tally.removes, head, withCallerMessage(restoreMessage(scope, request.version), request.message));
  if ('ok' in change) return change;
  const guard: ConfigChangeGuard = scope ? { paths: scope } : { all: true, ...(left ? { except: left } : {}) };
  return withoutUnreadable(await writeChange(writer, project, change, guard, deadline), unreadable, head);
}

/**
 * `POST /config/versions/:id/revert`: undo version `id` on the head as ONE new
 * version, `base` = the head this read. Each path `id` changed goes back to
 * its parent's content (removed when `id` added it) when the head still holds
 * what `id` wrote; a path the head changed since: 409 `config_conflict` naming
 * it, nothing saved. A version that changed a path hidden at the head, the
 * version or its parent: 404, nothing saved. With `path_access` on, one that
 * changed a path the caller may not read: 403 `config_level_insufficient`,
 * which names no path, and no suggestion is made. A version with no parent: 400
 * `config_version_no_parent`. It decides from Platinum's diffs between the
 * parent and the version and between the version and the head (see the
 * header): a path the second does not name still holds what the version
 * wrote, and is never read to tell. More to decide, write or compare than one
 * change holds: 400 `config_change_too_large` before any file read; it
 * answers before a conflict does. A version that changed more than
 * {@link VERSION_PATHS_MAX} paths (from the path index, or one diff page of
 * that many changes): 400 `config_change_too_large` before any other diff. A
 * file the version changed goes back to the parent's bytes without a compare
 * against the head: a version that changed only a mode writes the same bytes
 * again.
 */
export async function revertConfigVersion(
  writer: ConfigWriter,
  project: ProjectRow,
  cv: ConfigVolume,
  id: string,
  message: string | undefined,
  deadline?: AbortSignal,
): Promise<ConfigWriteAnswer> {
  const commit = await readVersion(cv, id, deadline);
  if (!commit) return versionNotFound(id);
  const parent = await parentOf(cv, commit, deadline);
  if (!parent) return refusal(400, CONFIG_VERSION_NO_PARENT_CODE, `${id} is the first version of this config: there is no version before it to go back to.`, { version: id });
  const head = cv.head!;
  const [entry] = await entriesOf(cv, project.projectId, [{ commit, parent }], VERSION_PATHS_MAX, deadline);
  if (entry!.paths_truncated) {
    return refusal(
      400,
      CHANGE_TOO_LARGE_CODE,
      `${id} changed more than ${VERSION_PATHS_MAX} paths, and a revert reads at most that many of the changes of a version. ` +
        'A retry gets the same answer: a version never changes. Nothing was saved.',
      { version: id },
    );
  }
  const changed = new Set(entry!.paths);
  const hidden = await writer.hiddenAt([id, parent]);
  if (hidden && [...changed].some(hidden)) return hiddenWriteRefusal(writer, hidden);
  // `path_access` on: no conflict names a path the caller may not read, and a version that changed one is not theirs to revert.
  const unreadable = writer.readHiddenAt ? await writer.readHiddenAt([id, parent]) : null;
  const tally = new ChangeTally('revert', deadline);
  const conflicts: string[] = [];
  const tooLarge = await withinChangeBounds(async () => {
    /** Each file the version changed: its side at the parent (`from`) and at the version (`to`). */
    const did = new Map<string, ConfigFileChange>();
    for await (const file of configFileChanges(cv, parent, id, { signal: tally.signal })) {
      if (!changed.has(file.path)) continue;
      tally.consider();
      did.set(file.path, file);
    }
    /** Of those, each the head holds differently: its side at the version (`from`) and at the head (`to`). */
    const since = new Map<string, ConfigFileChange>();
    if (id !== head) for await (const file of configFileChanges(cv, id, head, { signal: tally.signal })) if (did.has(file.path)) since.set(file.path, file);
    // Every conflict the sizes show, every compare, remove and write is counted before the first read.
    const toCompare: string[] = [];
    const toWrite: string[] = [];
    for (const [path, { from: was }] of did) {
      const moved = since.get(path);
      if (moved && (!moved.from || !moved.to || moved.from.size !== moved.to.size)) {
        conflicts.push(path);
        continue;
      }
      // One size at the version and the head: only the bytes tell whether the head still holds what the version wrote.
      if (moved) {
        tally.compare(moved.from!.size + moved.to!.size);
        toCompare.push(path);
      }
      // Back to the parent: its file (read later), or none.
      if (!was) tally.remove(path);
      else {
        tally.reserve(path, was.size);
        toWrite.push(path);
      }
    }
    const read = (at: string, path: string) => fileAt(cv, at, path, tally.signal);
    await mapWithConcurrency(toCompare, READ_CONCURRENCY, async (path) => {
      const [wrote, now] = await Promise.all([read(id, path), read(head, path)]);
      if (Buffer.compare(wrote, now) !== 0) conflicts.push(path);
    });
    if (conflicts.length) return;
    await mapWithConcurrency(toWrite, READ_CONCURRENCY, async (path) => tally.write(path, await read(parent, path)));
  });
  if (tooLarge) return tooLarge;
  if (conflicts.length) {
    sortUtf8(conflicts);
    const named = unreadable ? conflicts.filter((path) => !unreadable(path)) : conflicts;
    if (named.length === 0) return refusal(409, CONFIG_CONFLICT_CODE, `The head changed a file after ${id}; nothing was saved.`, { files: [] });
    return refusal(409, CONFIG_CONFLICT_CODE, `The head changed ${named.join(', ')} after ${id}; nothing was saved. Edit those files instead.`, { files: named });
  }
  // Neither a refusal nor a suggestion may name a file the writer does not read, and this one is of the version, not theirs.
  if (unreadable && [...changed].some(unreadable)) {
    return refusal(403, 'config_level_insufficient', `${id} also changed files you may not read. A person who may change every file it changed reverts it. Nothing was saved.`, { version: id });
  }
  if (tally.writes.size === 0 && tally.removes.length === 0) return headAnswer(cv, project.projectId, head, deadline);
  const change = textChange(tally.writes, tally.removes, head, withCallerMessage(`Revert ${id}`, message));
  if ('ok' in change) return change;
  return withoutUnreadable(await writeChange(writer, project, change, undefined, deadline), unreadable, head);
}

/** The most files of a version {@link revertedPathChanges} reads; the agent boundary holds the revert of a larger one for a person. */
const REVERT_BOUNDARY_MAX_FILES = 50;
const REVERT_BOUNDARY_MS = 10_000;

/**
 * What a revert of version `id` writes, for the agent boundary to decide it
 * as a save of the same paths: each file the version changed, null when the
 * version added it (the revert removes it), else the parent's text for a YAML
 * file, whose keys and triggers name agents (another file's text is not read:
 * `content` undefined). Both versions never change, so a head that moves
 * before the save does not change this answer. Null when it cannot be told
 * (no such version, no parent, more than {@link REVERT_BOUNDARY_MAX_FILES}
 * files, a large YAML file, a failed read): the boundary then counts every agent.
 */
export async function revertedPathChanges(cv: ConfigVolume, id: string): Promise<Array<{ path: string; content?: string | null }> | null> {
  if (versionIdRefusal(id)) return null;
  const signal = AbortSignal.timeout(REVERT_BOUNDARY_MS);
  try {
    const commit = await readVersion(cv, id, signal);
    const parent = commit && (await parentOf(cv, commit, signal));
    if (!parent) return null;
    const files: ConfigFileChange[] = [];
    for await (const file of configFileChanges(cv, parent, id, { signal })) {
      if (files.length === REVERT_BOUNDARY_MAX_FILES) return null;
      files.push(file);
    }
    return await mapWithConcurrency(files, READ_CONCURRENCY, async ({ path, from }) => {
      if (!from) return { path, content: null };
      if (!/\.ya?ml$/i.test(path) || from.size > CONFIG_VERSION_DIFF_TEXT_MAX_BYTES) return { path };
      const text = textOf(await fileAt(cv, parent, path, signal));
      return text === null ? { path } : { path, content: text };
    });
  } catch {
    return null;
  }
}

/** Thrown reads of an unknown version answer 404; anything else is the caller's to classify. */
export function versionReadRefusal(err: unknown): ConfigRouteRefusal | null {
  return err instanceof ConfigVersionInvalidError ? refusal(404, CONFIG_VERSION_NOT_FOUND_CODE, `The config has no version "${err.version}".`, { version: err.version }) : null;
}
