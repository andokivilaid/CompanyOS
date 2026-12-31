/**
 * The one write path of workspace config (Config Volume Plan P4.1): every
 * config writer saves a change through `applyConfigChange`.
 *
 * A change names the files it writes (whole), the paths it removes, the
 * version the writer read (`base`) and a message. It carries only the files
 * it changed, so it never writes back an old copy of another file.
 *
 * The store is the one reads use (./index.ts): the config volume when the
 * flag `config_volume` is on and the workspace has a volume head, else git.
 *
 * What the caller owns, before it calls: loading the project with read
 * access (`loadProjectForUser(..., 'read')`), the agent-session workspace
 * check (`assertAgentSessionWorkspaceAllowsRepository`), and the right to
 * land the change: a direct writer checks its route's action (only the file
 * editor also checks `project.gitops.push`, as it does on git), the merge
 * rules for a change-request merge, `project.config.automerge` for an
 * automerge. An automerge caller never passes `allowSecrets`.
 *
 * Both stores run the same checks, in the same order, on what they read
 * through the store that will be written; only the save differs. Today's
 * direct git writes do not come through here and run none of these checks,
 * so on the volume a direct writer also takes the section checks below: the
 * writers whose answer differs are listed in the header of
 * `projects/lib/config-save.ts`.
 *
 * First, once, before any storage call: the change itself (a path that names
 * no file, holds a control character (C0, DEL, C1), holds what git reads as
 * a pathspec (a segment that starts with `:`, a leading `-`) or is named
 * twice, a file over the size bound: 400; more than `CONFIG_CHANGE_MAX_PATHS`
 * paths or `CONFIG_CHANGE_MAX_BYTES` bytes of files, the bounds of one config
 * import, or a message over `CONFIG_CHANGE_MAX_MESSAGE_BYTES`: 400
 * `config_change_too_large`). Then `base`: no version id of the store
 * (`config_base_invalid`), or one the store does not know
 * (`config_base_unknown`): 400; a remove of a path `base` does not hold: 400.
 *
 * Git: the checks below run once, on the repo at `base`. Then the git writer
 * commits on `base` as today (`configWriterFor(project).applyChange`): the
 * commit, the answers (`applied`, `head_moved`) and the SQL are today's. The
 * commit author is `Kortix`, as today's server-side config writes commit.
 *
 * Volume: the checks run on every save attempt, against the head that
 * attempt saves on (attempt 1: `base`). Both stores: before = the config at
 * that version, after = that version plus the change. First, once, with
 * `path_access` on: a caller without `project.file.read` changes only a path
 * a level opens (`unreadPathRefusal`), or the change answers 403 as the read
 * of that path does, before any read of the volume, never held. Then, in
 * this order (the merge's checks, `change-request-merge.ts`):
 * 1. Config paths: a path that is workspace content (`memory/`,
 *    `apps/<slug>/`), or that is no config path (`isConfigPath`, with the
 *    manifest names and the references of before and after): 400
 *    `config_path_invalid`. With `path_access` on, also a change whose merged
 *    manifest newly names workspace content with any key that names a file
 *    or folder (AD49, `contentDeclarationRefusal`). Git checks every path of the change (the repo
 *    holds app source and CI too); the volume checks a path new to it (the
 *    import put only config paths there). Then a written file where that
 *    version holds a folder (with files, or empty: a sandbox `mkdir` leaves
 *    one on the volume), or where the change also writes a file under it:
 *    400 `config_path_invalid` naming it. The check reads nothing more: the
 *    volume answers it from the one stat per changed path below, git from
 *    the commit's file list.
 * 2. Write rights per path, as the direct routes assert them: each path's
 *    level is write (`pathLevel` of iam/path-access.ts, its rule keyed by the
 *    fixed config folders of shared/config-folders.ts, beside the root
 *    manifest: `config/agents` for `config/kortix.yaml`): `agents` needs
 *    `project.agent.write` (the agent config route);
 *    `skills` needs `project.skill.write`, and a remove there also
 *    `project.agent.write` (the skills route); every other folder and path
 *    `project.file.write` (the files route). A file named as a folder
 *    (`agents`, `skills`) takes that folder's rights. The manifest (at either
 *    side) and a file it imports both before
 *    and after the change need no path right: they take only the section
 *    actions of check 3, as the agent config route edits `kortix.yaml` with
 *    `project.agent.write` alone. A change never exempts a file by importing
 *    it: a file it adds to the import set (present at `base` or not) and a
 *    file it drops from it take their path right. 403 naming the action,
 *    with the route's code. With `path_access` on (and the volume serving
 *    the workspace), each path's level comes from the Drive-style resolver
 *    of iam/path-access.ts (its tree path, the principal's rule, the config
 *    grants that reach it). While no config grant is stored, it answers as
 *    above: the same refused action and the same verdict.
 * 3. Section permissions: each `kortix.yaml` section the change moves needs
 *    the action its direct route asserts (`requiredManifestActions`); a change
 *    after which an agent newly holds `project.config.automerge` needs a
 *    writer who holds it (`grantNewlyHolds`; My Kortix is not counted: it acts
 *    as the person who starts each of its sessions). 403 naming the action.
 * 4. Grant ceiling: a governed agent grants only what it holds, to an agent
 *    or to the `default` session (`default_agent`), and leaves no governed
 *    manifest ungoverned (`assertNoGrantEscalationBy`). A side that does not
 *    compile is governed, its default session denied. 403
 *    `agent_grant_escalation`. Every other writer but Kortix itself, a
 *    person included, gives an agent only the Kortix permissions it holds
 *    (`kortixPermissionsBeyondCaller`): 403 `grant_exceeds_own_access`. Before it, with `path_access` on: a private
 *    account an agent's `accounts` gains, or whose rules or default change,
 *    needs its owner, acting with their full identity (account-owner.ts);
 *    else 403 `account_owner_only`. An agent session's change is held for a
 *    person, and the person who merges it must be the owner. A removal, a
 *    shared account and a system write (the switch's split) need no owner.
 * 5. Secret scan of the lines each file adds over its text at `base`, once,
 *    each file on its own (the per-file check below proves the changed paths
 *    hold the same bytes and mode at every head a retry saves on). 422 `config_secret_detected`;
 *    only a person with their full identity, no session principal, and
 *    `allowSecrets` saves past it (any other caller that asks: 403
 *    `config_secret_override_refused`). The diff of all files shares one
 *    2-second budget; after it, every line of the remaining files is scanned.
 * 6. Validation of the tree the save makes, compiled through the P3.3 compile
 *    function: 422 `MANIFEST_INVALID` with issues.
 * Then the save with `base_id` and each file's mode: its mode at `base`
 * (from Platinum's stat; any execute bit keeps 0o755), 0o644 for a new file.
 * On `head_moved`: read the new head; when no path of the change differs
 * between `base` and it (bytes, mode, or presence; a file over
 * `CONFIG_FILE_MAX_BYTES`, which is never read, counts as moved), run checks
 * 1 to 4 and 6 again on it and save on it; else 409 `config_conflict` naming
 * the paths. At most {@link MAX_SAVES}
 * saves, then 503 `config_busy`. A `head_moved` with `merge_pending` (a merge
 * job is about to move the head) first waits for the head to change,
 * without spending a save: a head read after 250 ms, doubling, all the waits
 * of one call at most {@link MERGE_WAIT_MS}. A `merge_pending` after those
 * are spent answers 503 `config_busy`.
 *
 * After the save: store the compile record of the new version, record the
 * path index (the writer's author and message replace what a path-index fill
 * recorded first), start the steps a merge's moved base runs that read the
 * config (`afterConfigVersionSaved`: template prebuilds, pi package bundles,
 * the connector reconcile), keep the config grants in line (`path_access`
 * on, or a seeded workspace), then `notifyConfigVersionSaved`: after the
 * grants, so the boxes converge onto views that hold them (trap T36). A
 * failure here is logged and never undoes the save. A `noop` answer (the change equals the head) writes
 * nothing; the outcome says so (`noop: true`).
 *
 * `guard` (volume only): the paths the change relies on without naming them,
 * a restore's scope: its given paths (at most the 500 its request takes), or
 * every config path but workspace content and the paths the caller's scope
 * hides. A retry after `head_moved` asks Platinum's diff between `base` and
 * the new head once (metadata, no file read): a file of the scope that it
 * names, other than the change's own, answers 409 `config_conflict` naming
 * it, with the change's own paths that moved. The diff compares entries, so a
 * file another write rewrote with the same bytes counts too. The 409 names at
 * most `CONFIG_CHANGE_MAX_PATHS` (500) files in all: the diff's paging stops
 * at the first file past them, and the message says there are more. A diff
 * that fills more than its 10 pages first answers 503 `config_busy`
 * (`retryable`), nothing saved: other writes moved the head that far while
 * the request ran, and a retry reads the head again.
 *
 * `check` (P4.4, a held change's merge): one more check of the person, after
 * check 4 and before check 5, with the same before and after: the agent
 * checks of the trigger routes (`projects/held-changes.ts`). Its refusal
 * answers as a refusal of checks 2 to 5 does. A retry after `head_moved`
 * asks it again, on the new head.
 *
 * `signal` (volume only): the request's deadline. Every Platinum read before
 * a save stops with it, each save checks it first (nothing is saved once the
 * request answered), and the guard's diff stops with it.
 *
 * Platinum reads (the volume client; Postgres reads are not counted). Each is
 * bounded by the change, never by the size of the config:
 * - the first attempt: per changed path one stat at `base` (the type, the
 *   size and the mode; at most `CONFIG_CHANGE_MAX_PATHS`, {@link STAT_CONCURRENCY}
 *   at once; the folder check of check 1 reads the same stat), never a
 *   listing; per changed file present at `base` of at most
 *   `CONFIG_FILE_MAX_BYTES`, one file read while the files read hold at most
 *   `CONFIG_CHANGE_MAX_BYTES` together (a file past either is never read);
 *   plus the compile of `base` (the manifest's folder, the manifest and its
 *   imports; a legacy manifest lists the tree and reads its prompt files).
 *   The file reads and the compile reads are skipped when `base`'s stored
 *   compile record holds them. Each listing of the compile reads at most
 *   `CONFIG_LIST_MAX_PAGES` pages, all its listings at most
 *   `CONFIG_COMPILE_MAX_LIST_PAGES`, and each compile reads at most
 *   `CONFIG_COMPILE_MAX_READ_BYTES` of files: past one, 400
 *   `config_change_too_large`, nothing saved;
 * - each save: one head read (the reconcile, with its path index fill: at
 *   most 10 version pages and 10 diffs of 10 pages), one plan, the missing
 *   blocks, one commit;
 * - each wait for a pending merge: one head read per wait;
 * - each retry after `head_moved`: one head read, then per changed path one
 *   stat and, for a present file within the bound, one file read at the new
 *   head, plus what the new head's compile needs beyond its stored record
 *   (none when a write through here saved it); with a `guard`, one diff
 *   between `base` and the new head (at most 10 pages of 10,000 changes).
 *
 * Git reads: one fetch when the mirror does not hold `base` yet, one
 * `ls-tree` of `base`, one read per changed file present at `base`, and the
 * files the compile of `base` reads; then the git writer's own.
 *
 * `hold` (volume only, P4.4): the change of an agent that a person must
 * decide is held, not saved. Checks 1 and 6 still refuse. A refusal of checks
 * 2 to 5 holds the change (`held`, with that refusal as `needs_person`), on
 * the first attempt or on a retry's head; `always` holds it after checks 1
 * and 6 pass. A held outcome sends no save: the caller stores it
 * (`projects/held-changes.ts`).
 *
 * A save that throws a `CONFIG_SAVE_MAY_HAVE_LANDED` code is never sent
 * again here: it throws to the caller, which answers it as the volume client
 * does (503 or 409 with that code). The caller learns the outcome from the
 * head: the next read of the versions (or the next write, which reconciles).
 */
import { failureNames } from '../../shared/error-cause';
import {
  CONFIG_CHANGE_MAX_BYTES,
  CONFIG_CHANGE_MAX_MESSAGE_BYTES,
  CONFIG_CHANGE_MAX_PATHS,
  CONFIG_PATH_CONTROL_CHARACTER,
  CONFIG_PATH_PATHSPEC,
  type ConfigAuthor,
  type ConfigChangeApplied,
  CONFIG_FILE_NOT_TEXT_CODE,
  type ConfigChangeFile,
  type ConfigChangeRefused,
  type ConfigVersionId,
} from '@kortix/api-contract';
import type { AgentGrant } from '@kortix/db';
import { RESOURCE_COLLECTIONS, RESOURCE_FILE_FOLDERS, RESOURCE_NOUNS, type ResourceCollection, isOwnResourceFile, isResourceFileStem, newManifestErrors, parseManifestText, resourceFilePath, validateManifest, type ManifestIssue } from '@kortix/manifest-schema';
import { withoutListedNames } from '../lib/manifest-health';
import { structuredPatch } from 'diff';
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { HTTPException } from 'hono/http-exception';
import { projectMetadataOf } from '../../feature-flags/for-project';
import { featureFlagDef, resolveFeatureFlag } from '../../feature-flags/registry';
import { DriveStorageError, VOLUME_DIFF_MAX_PAGES, VOLUME_DIFF_PAGE_LIMIT } from '../../drives/volumes';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { actingPrincipal, type Actor } from '../../iam/actor';
import { assertNoGrantEscalationBy, callerBeyondMessage, kortixPermissionsBeyondCaller } from '../../iam/agent-grant-ceiling';
import { authorize, objectRuleFor, workspaceRoleFor, type Verdict } from '../../iam/authorize';
import { buildDenialError } from '../../iam/denial-message';
import {
  CONFIG_TREE,
  agentFileDeclarationIssue,
  agentHoldsAgent,
  agentOfTree,
  agentTreePath,
  fileAgents,
  agentPermissionLinesChanged,
  configTreeSource,
  configWriteAction,
  configWriteTargets,
  decideWrite,
  fileReadRefusal,
  loadConfigPrincipal,
  loadConfigWriteFacts,
  opensNothing,
  pathAccessReconcilePending,
  pathAccessGeneralOf,
  pathAccessSeedOf,
  pathLevel,
  pathLevelAtLeast,
  levelTreePath,
  sectionFileLevel,
  SUGGESTION_ACCEPT_LEVEL,
  treeLevel,
  treePath,
  treeWriteAction,
  joinRequirements,
  listConfigGrants,
  ownLevelTreePath,
  GENERAL_ROW_REMOVAL_NEEDS_MANAGE,
  REMOVAL_OF_SHARED_NEEDS_MANAGE,
  SKILL_NOT_READABLE,
  skillTreePath,
  treeClosedFor,
  readsAdded,
  unreadTree,
  writeLevel,
  type ConfigAccessFacts,
  type ReadAdded,
  type SuggestionRequirements,
  type WriteLevelFacts,
  type WriteNeed,
  type WriteShortfall,
} from '../../iam/path-access';
import { actsAsFullIdentity } from '../../iam/person-credential';
import { logger } from '../../lib/logger';
import { boundedIssues } from '../../openapi';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { grantNewlyHolds } from '../agents/automerge-grant';
import { declaredAgentNamesOfManifestText, grantsOfManifestText, unreadManifestGrants } from '../agents/grants';
import { agentFilePath, entryIds } from '../agent-files';
import { bytesOutsideSectionsChanged, ownFileAgents, requiredManifestActions } from '../change-request-policy';
import {
  CONFIG_FILE_MAX_BYTES,
  CONFIG_LIST_MAX_PAGES,
  CONFIG_LISTING_TOO_LARGE_CODE,
  configFileChanges,
  configVersionAt,
  findConfigVolume,
  readLiveConfigHead,
  reconcileConfigHead,
  saveConfigVersionBytes,
  listConfigTopEntries, statConfigPath,
  type ConfigFileMode,
  type ConfigPathStat,
  type ConfigVolume,
} from '../config-volume/index';
import { storeCompiledVersion, versionReaderOf, type ReadBounds } from '../config-volume/compiled';
import { CONFIG_PATH_MAX_BYTES, recordVersionPaths } from '../config-volume/paths';
import { CONFIG_COMPILE_MAX_READ_BYTES, boundedFileReader, compileFromReader, emptyRecord, listKey, readBudget, recordedFile, type CompileRecord, type CompiledVersion, type VersionReader } from '../config-volume/record';
import { normalizeTreePath } from '../git/mirror';
import type { GitBackedProject } from '../git/types';
import { withProjectGitAuth } from '../lib/git';
import { notifyConfigVersionSaved } from '../lib/config-convergence-triggers';
import type { DeclaredResources } from '../lib/resource-config-at';
import { resolveUserIdentities } from '../lib/user-identity';
import { scanFilePatches, type SecretScan } from '../secret-scan';
import { ungivablePrivateAccounts, type PrivateAccountEntry } from './account-owner';
import { CANONICAL_SPELLING_RULE, configReferences, contentDeclarations, isConfigPath, isContentPath, levelOpensPath, misspelledReferences, openedPath, promptFileAgents, type ConfigPathRules } from './config-paths';
import { clearedTreePaths, type ConfigCreator, keepConfigGrantsInLine } from './config-grant-upkeep';
import { NESTED_CHECK_TOO_LARGE_CODE, NestedCheckTooLargeError, nestedContentDeclarations, nestedFilesOf, nestedReadRefusal, type NestedFiles } from './nested-references';
import { pathWithinFolder } from '../../drives/folders';
import { gitCommitFiles, gitRefReader, lazyGitProject } from './git';
import { configOneTreeFlag, configVolumeFlag, configWriterFor, type ConfigStoreProject } from './index';
import { ConfigVersionInvalidError, GIT_VERSION_ID, VOLUME_VERSION_ID, servableVolumeHead, type ConfigWriteResult } from './types';

/** The most saves one change sends: the first, and two after a `head_moved` with no conflict. */
export const MAX_SAVES = 3;

/** The stats (and the reads of the files they find) one version view runs at once. */
const STAT_CONCURRENCY = 8;

/** The time the secret scan's diffs of one change may take in all; after it, every line of the remaining files is scanned. */
const SCAN_DIFF_BUDGET_MS = 2_000;

/** The waits for a pending merge of one change, in all. */
export const MERGE_WAIT_MS = 5_000;
/** The first wait for a pending merge; each next one doubles. */
const MERGE_POLL_FIRST_MS = 250;

/**
 * One file of a change. `bytes`: what is saved when it was sent as bytes;
 * `content` is then their decode (lossy when they are no text), for the
 * checks that read text. `mode`: omitted, the file keeps the mode it has.
 * Both save on a config volume with `config_one_tree` on only
 * (`submitConfigChange`).
 */
export interface ConfigWriteFile extends ConfigChangeFile {
  bytes?: Uint8Array;
  mode?: ConfigFileMode;
}

/** A change to save as one version. */
export interface ConfigChange {
  files: ConfigWriteFile[];
  removes: string[];
  /** The version the writer read. */
  base: ConfigVersionId;
  message: string;
  /** A person who checked a secret finding saves anyway: only with their full identity, never as a session principal. An automerge never passes it. */
  allowSecrets?: boolean;
}

/** The paths a change relies on without naming them: listed, or every config path (never workspace content) but the ones `except` names. */
export type ConfigChangeGuard = { paths: readonly string[] } | { all: true; except?: (path: string) => boolean };

/**
 * What the caller knows about the request beyond the actor. A caller that
 * passes `authType` passes `sessionPrincipal` too: the type requires it, so
 * no request can be taken for the person by leaving it out.
 */
export type ApplyConfigChangeOptions = {
  /** Kortix itself writes (a migration, a scheduled job): the author is `system`. */
  system?: boolean;
  /** The clock of the stored compile record (tests). */
  now?: Date;
  /**
   * Volume only (P4.4): hold the change instead of saving it, `always` or
   * `when_person_needed` (check 2, 3, 4 or 5 refuses it). Checks 1 and 6
   * still refuse. The outcome is `held`; nothing is saved.
   */
  hold?: ConfigChangeHoldRule;
  /**
   * Volume only, with `hold` (P4.4): the change joins the open held change of
   * its session, so it is held even when it equals `base`. Without it, an
   * `always` hold of a change that equals `base` answers `applied` with
   * `noop` and holds nothing.
   */
  joinsHeld?: boolean;
  /**
   * Volume only: the paths the change relies on without naming them (a
   * restore's scope): `paths` (a restore's given paths, at most the 500 its
   * request takes), or `all` config paths (workspace content never;
   * `except`: the paths the caller's scope hides). A retry after `head_moved`
   * asks Platinum's diff between `base` and the new head once, and reads no
   * file for it: a file of the scope that the diff names, other than the
   * change's own, answers 409 `config_conflict` naming it, nothing saved.
   */
  guard?: ConfigChangeGuard;
  /**
   * One more check of the person, after check 4 and before check 5 (P4.4: a
   * held change's merge asks the trigger routes' agent checks). Asked on
   * every attempt with the config of the version the save lands on
   * (`before`) and the config the save makes (`after`). A refusal refuses
   * the save as checks 2 to 5 do.
   */
  check?: (before: CompiledVersion, after: CompiledVersion) => Promise<ConfigChangeRefused | null>;
  /**
   * Volume only: the request's deadline. Once it aborted, no save is sent
   * (each save checks it first: the write path throws its reason) and the
   * guard's diff stops (the volume client's 503).
   */
  signal?: AbortSignal;
  /**
   * Volume only: the author the version is saved as, in place of the
   * actor's. A suggestion's merge with `path_access` on saves the suggester's
   * change as theirs; the change request records the merging person.
   */
  author?: ConfigAuthor;
  /**
   * A held change's merge (decision AD17), `path_access` on: every changed
   * path needs at least `SUGGESTION_ACCEPT_LEVEL` (iam/path-access.ts).
   */
  accept?: boolean;
  /**
   * The caller sent the text of the files itself (`POST /config/changes`, a
   * save in Files), `path_access` on: a file at level none for it takes its
   * path level even where only sections change (AD29), so no answer tells
   * that the config holds the text it sent. A form's save is none: the server
   * reads and edits the file.
   */
  callerText?: boolean;
  /**
   * `path_access` on: the paths the caller's request names itself. A form's
   * save also writes files the server derives (a renamed policy set, a
   * deleted connector or a removed skill edits every agent that uses it): a
   * refusal, and a held change's reason, name a file the writer does not read
   * only when it is here, or with `callerText`. Absent: none.
   */
  named?: readonly string[];
  /**
   * A person's suggestion's merge (decision AD52, `path_access` on): its
   * author, when they wrote it with their full identity (the held record's
   * `author_full_identity`). Check 4 counts a private account of theirs as
   * given by its owner (`ungivablePrivateAccounts`).
   */
  suggestionAuthor?: { userId: string };
} & (
  | {
      /** `c.get('authType')`: with the actor, decides whether the caller is the person (`actsAsFullIdentity`). */
      authType: string;
      /** The request acts as a session principal (`isProjectSessionPrincipal`): never the person, as the merge rules it. */
      sessionPrincipal: boolean;
    }
  | { authType?: undefined; sessionPrincipal?: undefined }
);

/**
 * `applied` with the new version, or `refused` with its status, code and
 * detail. `head_moved` comes only from the git store (its writer's answer,
 * unchanged); the volume store answers a moved head itself.
 */
export type ConfigChangeOutcome = ConfigChangeAppliedOutcome | ConfigChangeRefused | Extract<ConfigWriteResult, { status: 'head_moved' }>;

/** `applied`; on the volume, `noop` says whether the change equaled the head it saved on (no new version). */
export type ConfigChangeAppliedOutcome = ConfigChangeApplied & { noop?: boolean };

/**
 * When a change is held instead of saved (P4.4): `always`;
 * `when_person_needed`, when check 2, 3, 4 or 5 (or the caller's `check`)
 * refuses it; `when_access_needed` (`path_access` on, a person: Drive-style
 * Access Plan A3.1), only when the write decision (the path levels) or a
 * section right (check 3) refuses it, at a level above none. Every other
 * refusal answers as without a hold. `join_when_access_needed`: a person's
 * write that joins their open suggestion (`path_access` on): held as
 * `always`, and every refusal but the access decision's answers as without
 * a hold, as for a write that joins nothing.
 */
export type ConfigChangeHoldRule = 'always' | 'when_person_needed' | 'when_access_needed' | 'join_when_access_needed';

/** Whether rule `hold` holds a change that every check passes (`always`, and a person's join). */
function holdsAlways(hold: ConfigChangeHoldRule | undefined): boolean {
  return hold === 'always' || hold === 'join_when_access_needed';
}

/**
 * A change held for a person (P4.4): what the save would have sent, on
 * `base`, and the author it would have saved as. `needs_person`: the refusal
 * of check 2, 3, 4 or 5 that a person decides at merge; null when the rule is
 * `always` and every check passed.
 */
export interface ConfigChangeHeld {
  status: 'held';
  needs_person: ConfigChangeRefused | null;
  base: string;
  author: ConfigAuthor;
  files: Array<{ path: string; bytes: Uint8Array; mode: ConfigFileMode | null }>;
  removes: string[];
  /** `path_access` on: what accepting it asks (AD17), for a person's suggestion to store (held-changes.ts). */
  requires?: SuggestionRequirements;
  /** The author acted as the person with their full identity (check 4's owner): AD52 at the suggestion's merge. */
  author_full_identity?: true;
}

type RefusalDetail = Omit<ConfigChangeRefused, 'status' | 'http_status' | 'code' | 'error'>;

export function refused(httpStatus: ConfigChangeRefused['http_status'], code: string, error: string, detail: RefusalDetail = {}): ConfigChangeRefused {
  return { status: 'refused', http_status: httpStatus, code, error, ...detail };
}

/** A file's text, the sha256 of its bytes, and its mode (null when the store names none); text and sha are null for a file over `CONFIG_FILE_MAX_BYTES`, which is never read. */
export type FileState = [text: string | null, sha: string | null, mode: number | null];

/** One normalized change, with each written file's bytes. */
export interface PlannedChange {
  files: Array<{ path: string; content: string; bytes: Uint8Array; sha: string; mode?: ConfigFileMode }>;
  removes: string[];
}

/**
 * Save `change` as one version of `project`'s config, for `actor`. See the
 * header for the store rule, what the caller owns, the checks and their order.
 */
export async function applyConfigChange(
  actor: Actor,
  project: ConfigStoreProject,
  change: ConfigChange,
  opts: ApplyConfigChangeOptions = {},
): Promise<ConfigChangeOutcome> {
  const outcome = await applyOrHold(actor, project, change, { ...opts, hold: undefined });
  if (outcome.status === 'held') throw new Error('A config change without a hold rule was held');
  return outcome;
}

/** {@link applyConfigChange} with a hold rule (P4.4): `held` instead of a save when `opts.hold` says so; no rule, no hold. */
export function applyOrHoldConfigChange(
  actor: Actor,
  project: ConfigStoreProject,
  change: ConfigChange,
  opts: ApplyConfigChangeOptions,
): Promise<ConfigChangeOutcome | ConfigChangeHeld> {
  return applyOrHold(actor, project, change, opts);
}

async function applyOrHold(
  actor: Actor,
  project: ConfigStoreProject,
  change: ConfigChange,
  opts: ApplyConfigChangeOptions,
): Promise<ConfigChangeOutcome | ConfigChangeHeld> {
  const planned = planChange(change);
  if ('status' in planned) return planned;
  const cv = await servingVolume(project);
  try {
    if (!cv) return await applyToGit(actor, project, change, planned, opts);
    if (!VOLUME_VERSION_ID.test(change.base)) return refused(400, 'config_base_invalid', `"${change.base}" is not a config version id.`, { base: change.base });
    return await applyToVolume(actor, project, cv, change, planned, opts);
  } catch (err) {
    if (err instanceof ConfigVersionInvalidError && err.version === change.base) {
      return refused(400, 'config_base_unknown', `The config has no version "${change.base}".`, { base: change.base });
    }
    throw err;
  }
}

/** The config volume that serves `project` (flag on, a servable head), or null: git serves it. No query for a flag-off `ProjectRow`. */
async function servingVolume(project: ConfigStoreProject): Promise<ConfigVolume | null> {
  if (!(await configVolumeFlag(project))) return null;
  const cv = await findConfigVolume(project.projectId);
  return cv && servableVolumeHead(cv.head) ? cv : null;
}

/**
 * `path_access` for `project` (Drive-style Access Plan A2.2): whether it is
 * on, and whether the workspace was seeded (A2.3, `path_access_seed`). Null
 * while it is off on a workspace never seeded: nothing of Drive-style access
 * runs. Off on a seeded workspace (turned off after the switch), check 2 is
 * today's, but the config grants still follow what a change removes or
 * creates (T16), so a name used again while off starts with nothing when the
 * flag is on again. From a `ProjectRow`'s metadata with no query; a bare git
 * project reads its row (the one query `projectFeatureFlagEnabled` runs).
 * Asked only once the config volume serves the workspace, so the flag never
 * decides a workspace git serves.
 */
export async function pathAccessState(project: ConfigStoreProject): Promise<PathAccessState | null> {
  const metadata = 'metadata' in project ? project.metadata : featureFlagDef('path_access').available() ? await projectMetadataOf(project.projectId) : undefined;
  if (metadata === undefined) return null;
  const on = resolveFeatureFlag(metadata, 'path_access');
  const seeded = pathAccessSeedOf(metadata) !== null;
  return on || seeded ? { on, seeded, reconcile: pathAccessReconcilePending(metadata), general: on && pathAccessGeneralOf(metadata) } : null;
}

/**
 * `path_access` of a workspace a save writes ({@link pathAccessState}); `reconcile`: an earlier save's grant upkeep
 * failed; `general`: stored general access decides a person's rule (A2.12, iam/path-access.ts `generalAccessOn`).
 */
export interface PathAccessState {
  on: boolean;
  seeded: boolean;
  reconcile: boolean;
  general: boolean;
}

/** The principal and its config grants with `path_access` on, read at most once per request; null: the flag is off. */
export type ConfigPrincipalLoader = (() => Promise<Omit<ConfigAccessFacts, 'root'>>) | null;

/**
 * 400 `config_change_too_large` for a change past one of its 3 bounds, null
 * when it fits: at most {@link CONFIG_CHANGE_MAX_PATHS} paths, a message of
 * at most {@link CONFIG_CHANGE_MAX_MESSAGE_BYTES} bytes (it is recorded for
 * every path), and files of at most {@link CONFIG_CHANGE_MAX_BYTES} bytes in
 * all (UTF-8; the bounds of one config import request). It counts and reads
 * no storage, so a route asks it before any other check of the change.
 */
export function changeBoundsRefusal(change: Pick<ConfigChange, 'files' | 'removes' | 'message'>): ConfigChangeRefused | null {
  const paths = change.files.length + change.removes.length;
  if (paths > CONFIG_CHANGE_MAX_PATHS) {
    return refused(400, 'config_change_too_large', `A change names at most ${CONFIG_CHANGE_MAX_PATHS} paths; this one names ${paths}.`);
  }
  const messageBytes = Buffer.byteLength(change.message, 'utf8');
  if (messageBytes > CONFIG_CHANGE_MAX_MESSAGE_BYTES) {
    return refused(400, 'config_change_too_large', `The message of a change holds at most ${CONFIG_CHANGE_MAX_MESSAGE_BYTES} bytes; this one holds ${messageBytes}.`);
  }
  const total = change.files.reduce((sum, f) => sum + (f.bytes?.byteLength ?? Buffer.byteLength(f.content, 'utf8')), 0);
  if (total > CONFIG_CHANGE_MAX_BYTES) {
    return refused(400, 'config_change_too_large', `The files of a change hold at most ${CONFIG_CHANGE_MAX_BYTES} bytes in all; these hold ${total}.`);
  }
  return null;
}

/**
 * Paths normalized and checked, before any storage call; a refusal names
 * every bad path. A change fits its bounds ({@link changeBoundsRefusal}), and
 * no path holds a control character or what git reads as a pathspec.
 */
function planChange(change: ConfigChange): PlannedChange | ConfigChangeRefused {
  const normalize = (path: string): string | null => {
    try {
      const normalized = normalizeTreePath(path);
      return normalized && Buffer.byteLength(normalized, 'utf8') <= CONFIG_PATH_MAX_BYTES ? normalized : null;
    } catch {
      return null;
    }
  };
  const all = [...change.files.map((f) => f.path), ...change.removes];
  if (all.length === 0) return refused(400, 'config_change_empty', 'A change writes or removes at least one file.');
  const tooLarge = changeBoundsRefusal(change);
  if (tooLarge) return tooLarge;
  const control = all.filter((path) => CONFIG_PATH_CONTROL_CHARACTER.test(path));
  if (control.length) return refused(400, 'config_path_invalid', 'A change path holds no control character.', { paths: control });
  const bad = all.filter((path) => normalize(path) === null);
  if (bad.length) return refused(400, 'config_path_invalid', 'A change path names one file, relative to the config root.', { paths: bad });
  const pathspec = all.filter((path) => CONFIG_PATH_PATHSPEC.test(path) || CONFIG_PATH_PATHSPEC.test(normalize(path)!));
  if (pathspec.length) {
    return refused(400, 'config_path_invalid', 'No segment of a change path starts with ":", and no change path starts with "-": git reads such a path as a pathspec.', {
      paths: pathspec,
    });
  }
  const seen = new Set<string>();
  const twice = all.map((path) => normalize(path)!).filter((path) => (seen.has(path) ? true : (seen.add(path), false)));
  if (twice.length) return refused(400, 'config_path_invalid', 'A change names each path once.', { paths: [...new Set(twice)] });
  const encoder = new TextEncoder();
  const files = change.files.map((f) => {
    const bytes = f.bytes ?? encoder.encode(f.content);
    return { path: normalize(f.path)!, content: f.content, bytes, sha: createHash('sha256').update(bytes).digest('hex'), ...(f.mode !== undefined ? { mode: f.mode } : {}) };
  });
  // The checks compare such a file by its text, and two different byte strings can decode to one text.
  const notText = files.filter((f) => READ_AS_TEXT.test(f.path) && !isUtf8(f.bytes)).map((f) => f.path);
  if (notText.length) return refused(422, CONFIG_FILE_NOT_TEXT_CODE, 'These files must be UTF-8 text. Nothing was saved.', { paths: notText });
  const large = files.filter((f) => f.bytes.byteLength > CONFIG_FILE_MAX_BYTES).map((f) => f.path);
  if (large.length) return refused(400, 'config_file_too_large', `A config file holds at most ${CONFIG_FILE_MAX_BYTES} bytes.`, { paths: large });
  return { files, removes: change.removes.map((path) => normalize(path)!) };
}

/** The files the config readers and the access checks read as text. */
const READ_AS_TEXT = /\.(?:ya?ml|json|toml|md)$/i;

/** What a version view says of one path: a file with its size (null when the store names none) and mode, or null for no file. */
type PathState = { size: number | null; mode: number | null } | null;

/**
 * One version of the store the change is written to, as the checks read it:
 * the compile reader (with the record it fills), and one path's file.
 */
export interface VersionView {
  id: string;
  reader: VersionReader;
  record: CompileRecord;
  /** The file at `path`: its size and mode; null when the version holds no file there (no entry, a folder, a link). */
  file(path: string): Promise<PathState>;
  /** Whether the version holds a folder at `path`: from the same read as `file`, never one more. */
  folder(path: string): Promise<boolean>;
  /** Check 1 applies to every changed path (git: the repo holds more than config), not only to a path new to the store. */
  everyPathChecked: boolean;
}

/**
 * Checks 1 to 6 of the header against version `on` (the base, or the head a
 * retry saves on): null when the change may be saved there, with the compile
 * record of the tree the save makes. The secret scan runs only when `scan`.
 */
async function checkAt(
  actor: Actor,
  project: ConfigStoreProject,
  change: ConfigChange,
  planned: PlannedChange,
  atBase: Map<string, FileState | null>,
  on: VersionView,
  opts: ApplyConfigChangeOptions,
  scan: boolean,
  principal: ConfigPrincipalLoader,
): Promise<{
  denied: ConfigChangeRefused | null;
  needsPerson: ConfigChangeRefused | null;
  accessOnly: boolean;
  record: CompileRecord;
  requires?: SuggestionRequirements;
  before: CompiledVersion;
  compiled: CompiledVersion;
}> {
  const manifestPath = project.manifestPath ?? null;
  // One Tree Plan P1: every path but memory/ is on the volume, and config may name a tree file.
  const tree: Pick<ConfigPathRules, 'oneTree'> = on.everyPathChecked ? {} : { oneTree: await configOneTreeFlag(project) };
  const before = await compileFromReader(on.reader, on.id, manifestPath);
  const after = overlay(on.reader, on.record, planned);
  const compiled = await compileFromReader(after.reader, on.id, manifestPath);
  // `path_access` on: a person's path at level none, before any check that tells what the config holds there.
  const root = rootOf(before, compiled, manifestPath);
  const facts = principal ? { ...(await principal()), root } : null;
  const named = namedBy(opts, planned, root);
  const closed = facts ? closedPathRefusal(ownPathsOf(planned, sectionOnlyFiles(before, compiled, root, planned, atBase, opts.callerText ? facts : null)), facts, named) : null;
  if (closed) return { denied: closed, needsPerson: null, accessOnly: false, record: after.record, before, compiled };
  // Check 1, with its folder check; with `path_access` on, each agent file declares its own agent only, no agent is
  // declared anywhere else, and no key names workspace content as config (AD49).
  const pathRefusal =
    configPathRefusal(planned, atBase, before, compiled, manifestPath, on.everyPathChecked, tree) ??
    (await folderRefusal(planned, on)) ??
    (principal ? (agentFileRefusal(planned, atBase, root) ?? (await contentDeclarationRefusal(before, compiled, planned, on, tree)) ?? (await misplacedRefusalSeen(before, compiled, root, facts ? shownTo(named, readsPath({ actor, project, principal: facts }, root)) : null))) : null);
  // Checks 2 to 5, and the caller's `check`: what a person decides when the change is held.
  const other = (refused: ConfigChangeRefused | null): PersonRefusal | null => (refused ? { refused, access: false, holdable: false } : null);
  const otherRefusal = async (): Promise<PersonRefusal | null> =>
    other(opts.check ? await opts.check(before, compiled) : null) ??
    other(scan ? secretRefusal(scanChange(planned, atBase), !opts.sessionPrincipal && actsAsFullIdentity(opts.authType, actor), change.allowSecrets === true) : null);
  // A person's hold (`path_access` on): an access refusal holds only when no other check refuses (a secret, a
  // trigger's agent check): those answer as without a hold, so a suggestion never stores what a save refuses.
  const personHold = opts.hold === 'when_access_needed' || opts.hold === 'join_when_access_needed';
  // AD37: whether the version the change makes still holds a file at `path` or under it: the writes, else `on`'s file
  // or listing, less the removes. A read that fails counts as cleared (the removal then needs manage).
  const removed = new Set(planned.removes);
  const remains = async (path: string): Promise<boolean> => {
    if (planned.files.some((f) => f.path === path || f.path.startsWith(`${path}/`))) return true;
    if (removed.has(path)) return false;
    try {
      if ((await on.file(path)) !== null) return true;
      return (await on.reader.list(path, true)).some(([listed]) => !removed.has(listed));
    } catch {
      return false;
    }
  };
  // AD91, AD73: the files of the base, listed only for a base whose root does not read ({@link uncompiledBaseDrops}).
  const baseFiles: BaseFiles = async () => (await on.reader.list('', true)).map(([path]) => path);
  const personRefusal = async (): Promise<PersonRefusal | null> => {
    const access = await checkChange(actor, project, before, compiled, planned, principal, manifestPath, atBase, opts.accept === true, remains, ownerCaller(actor, opts), opts.suggestionAuthor ?? null, opts.callerText === true, named, baseFiles);
    if (access && !(personHold && access.holdable)) return access;
    return (await otherRefusal()) ?? access;
  };
  const invalid = async (): Promise<ConfigChangeRefused | null> => {
    const issues = invalidIssues(compiled, before);
    if (!issues) return null;
    const seen = facts ? await issuesSeen(issues, compiled, root, named, readsPath({ actor, project, principal: facts }, root)) : issues;
    return refused(422, 'MANIFEST_INVALID', 'Manifest validation failed — nothing was saved.', boundedIssues(seen));
  };
  if (!opts.hold) return { denied: pathRefusal ?? (await personRefusal())?.refused ?? (await invalid()), needsPerson: null, accessOnly: false, record: after.record, before, compiled };
  // Held (P4.4): checks 1 and 6 refuse, as a person cannot fix them by merging.
  const person = pathRefusal ? null : await personRefusal();
  // A person's hold (`when_access_needed`, or a join of their suggestion): only the access decision holds; any other
  // refusal answers as without a hold.
  if ((opts.hold === 'when_access_needed' || opts.hold === 'join_when_access_needed') && person && !person.holdable) {
    return { denied: person.refused, needsPerson: null, accessOnly: false, record: after.record, before, compiled };
  }
  // `path_access` on: what accepting the held change asks (AD17), whoever wrote it.
  const requires = principal && !pathRefusal ? await suggestionRequirements(before, compiled, planned, atBase, manifestPath, baseFiles) : undefined;
  return {
    denied: pathRefusal ?? (await invalid()),
    needsPerson: person?.refused ?? null,
    accessOnly: person?.access === true && !person.blind,
    record: after.record,
    ...(requires ? { requires } : {}),
    before,
    compiled,
  };
}

/**
 * A refusal of checks 2 to 5 (or the caller's `check`), and whether it came
 * from the access decision (`access`: the path rights of check 2, the
 * section rights of check 3) and may be held for a person's hold
 * (`holdable`: an access refusal at a level above none). `blind`: the
 * change writes a file the writer does not read, so no answer may tell them
 * it holds what they wrote.
 */
interface PersonRefusal {
  refused: ConfigChangeRefused;
  access: boolean;
  holdable: boolean;
  blind?: boolean;
}

/**
 * 403 `config_level_insufficient` for the first of `paths` at level none for
 * a person ({@link opensNothing}), or null: never a suggestion, and the same
 * answer whether the config holds the file or not, and whatever it holds. A
 * path the caller did not name ({@link namedBy}) is not named back.
 */
function closedPathRefusal(paths: readonly string[], facts: Pick<WriteLevelFacts, 'kind' | 'grants' | 'root' | 'seeded' | 'general'>, named: PathTest): ConfigChangeRefused | null {
  const closed = facts.kind === 'person' ? paths.filter((p) => opensNothing(p, facts)) : [];
  if (closed.length === 0) return null;
  const path = closed.find(named);
  if (path === undefined) return unsharedFileRefusal();
  const tree = treePath(path, facts.root);
  return refused(403, 'config_level_insufficient', `Saving this change needs write on ${tree}. Its author has ${levelWords('none')} there.`, { action: treeWriteAction(tree, facts.root), paths: [path] });
}

type PathTest = (path: string) => boolean;

/**
 * The paths a refusal may name back to the caller whatever its level there:
 * those its request names, each folder they are in (a removal that clears one,
 * AD37), and the root manifest, which every workspace has.
 */
function namedBy(opts: Pick<ApplyConfigChangeOptions, 'callerText' | 'named'>, planned: PlannedChange, root: string): PathTest {
  const named = new Set([root, ...(opts.callerText ? changedPaths(planned) : (opts.named ?? []))]);
  return (path) => named.has(path) || [...named].some((own) => own.startsWith(`${path}/`));
}

/** 403 `config_level_insufficient` for a file the change edits, the caller did not name and the writer does not read: not which (AD76). */
function unsharedFileRefusal(): ConfigChangeRefused {
  return refused(403, 'config_level_insufficient', 'This change edits a file that is not shared with its author. Someone who may edit that file must make it or accept it.', {
    action: PROJECT_ACTIONS.PROJECT_FILE_READ,
  });
}

/** The paths of a change that take a path level, its removals first (so a missing one answers as one that exists): all but `sections` ({@link sectionOnlyFiles}). */
const ownPathsOf = (planned: PlannedChange, sections: ReadonlySet<string>): string[] => [...planned.removes, ...planned.files.map((f) => f.path).filter((path) => !sections.has(path))];

/** 400 `config_path_not_found` naming each removed path `base` does not hold, or null. */
function missingRemoves(planned: PlannedChange, atBase: Map<string, FileState | null>, base: string): ConfigChangeRefused | null {
  const missing = planned.removes.filter((path) => atBase.get(path) === null);
  return missing.length ? refused(400, 'config_path_not_found', `The config at ${base} holds no file at these paths.`, { paths: missing }) : null;
}

/**
 * The git store: the checks read the repo at `base` (the commit the git
 * writer saves on, or answers `head_moved`), then the git writer commits the
 * change as today. A `base` that is no commit sha: 400 `config_base_invalid`;
 * one that is no commit of the repo: 400 `config_base_unknown`.
 */
async function applyToGit(
  actor: Actor,
  project: ConfigStoreProject,
  change: ConfigChange,
  planned: PlannedChange,
  opts: ApplyConfigChangeOptions,
): Promise<ConfigChangeOutcome> {
  if (!GIT_VERSION_ID.test(change.base)) return refused(400, 'config_base_invalid', `"${change.base}" is not a commit sha.`, { base: change.base });
  const git = await lazyGitProject(project, withProjectGitAuth)();
  const base = await gitVersionView(git, change.base);
  if (!base) return refused(400, 'config_base_unknown', `The config has no version "${change.base}".`, { base: change.base });
  const atBase = await statesAt(base, changedPaths(planned));
  // A git-served workspace holds nothing (P4.4): every check refuses as before.
  const denied = missingRemoves(planned, atBase, change.base) ?? (await checkAt(actor, project, change, planned, atBase, base, { ...opts, hold: undefined }, true, null)).denied;
  if (denied) return denied;
  return configWriterFor(git).applyChange({
    files: planned.files.map(({ path, content }) => ({ path, content })),
    removes: planned.removes,
    base: change.base,
    author: { ...gitAuthorKind(actor, opts), label: 'Kortix' },
    message: change.message,
  });
}

/**
 * Commit `at` of the repo as a {@link VersionView}, or null when `at` is no
 * commit of it: one `ls-tree` of the commit, then one read per file the
 * checks read. Git names no mode here (the git writer keeps each file's mode
 * itself) and no size (the read is bounded by the git read's own limit).
 */
export async function gitVersionView(project: GitBackedProject, at: string): Promise<VersionView | null> {
  const paths = await gitCommitFiles(project, at);
  if (!paths) return null;
  paths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const listed = new Set(paths);
  const files = gitRefReader(project, at);
  const reader: VersionReader = {
    async list(folder, recursive) {
      const under = folder ? `${folder}/` : '';
      return paths.filter((path) => path.startsWith(under) && (recursive || !path.slice(under.length).includes('/'))).map((path): [string, number] => [path, 0]);
    },
    async read(path) {
      const bytes = await files.readFileBytes(path);
      return [new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes), createHash('sha256').update(bytes).digest('hex')];
    },
  };
  return {
    id: at,
    reader,
    record: emptyRecord(),
    file: async (path) => (listed.has(path) ? { size: null, mode: null } : null),
    // Git holds no empty folder: a folder is a listed path under `path/`, found by a binary search of the sorted list.
    folder: async (path) => {
      const under = `${path}/`;
      let lo = 0;
      let hi = paths.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (paths[mid]! < under) lo = mid + 1;
        else hi = mid;
      }
      return lo < paths.length && paths[lo]!.startsWith(under);
    },
    everyPathChecked: true,
  };
}

/**
 * Version `at` of the config volume as a {@link VersionView}: its stored
 * compile record first, then Platinum within `bounds` (each compile listing
 * at most {@link CONFIG_LIST_MAX_PAGES} pages, the compile bounds of
 * `volumeReader`; the request's deadline); one stat per path, shared by
 * `file` and `folder` (at most `CONFIG_CHANGE_MAX_PATHS` per view), never a
 * listing of a folder.
 */
export async function volumeVersionView(cv: ConfigVolume, at: string, bounds: ReadBounds): Promise<VersionView> {
  const stats = new Map<string, Promise<ConfigPathStat | null>>();
  const stat = (path: string) => {
    let read = stats.get(path);
    if (!read) {
      read = statConfigPath(cv, path, at, bounds.signal);
      stats.set(path, read);
    }
    return read;
  };
  return {
    id: at,
    ...(await versionReaderOf(cv, at, bounds)),
    everyPathChecked: false,
    async file(path) {
      const found = await stat(path);
      return found?.type === 'file' ? { size: found.size, mode: found.mode } : null;
    },
    async folder(path) {
      return (await stat(path))?.type === 'dir';
    },
  };
}

/**
 * A write follows the read rule (`path_access` on, Drive-style Access Plan
 * A4.5): without `project.file.read` a caller reads only a path a level
 * opens (`levelOpensPath`, the served manifest's rules: the Files tree, the
 * raw file routes and history ask the same test), and writes no other path.
 * Such a change answers 403 with the reason IAM gave the read
 * (`project_role_insufficient` for a member) and the action
 * `project.file.read`, as `files/content` answers the read of that path:
 * nothing saved, never held (no suggestion, no agent hold), whether the file
 * exists or not. Null when every changed path is opened by its name alone
 * (no query), or the caller reads files (one IAM answer); else the served
 * manifest's rules decide (`levelReadRules`: one indexed read and the
 * manifest).
 */
async function unreadPathRefusal(actor: Actor, project: ConfigStoreProject, planned: PlannedChange): Promise<ConfigChangeRefused | null> {
  const paths = changedPaths(planned);
  if (paths.every((path) => levelOpensPath(path, { manifestPath: project.manifestPath ?? null }))) return null;
  const refusal = await fileReadRefusal(actor, project.projectId);
  if (!refusal) return null;
  // Loaded on use: the served manifest's reader imports the config store, which imports this module.
  const { levelReadRules } = await import('../lib/config-volume-head');
  const rules = await levelReadRules(project);
  return paths.every((path) => levelOpensPath(path, rules)) ? null : deny(refusal.action, refusal.verdict);
}

/** 400 `config_change_too_large` for a compile past its pages or its bytes (`listing_too_large`); null for any other error. */
function listingRefusal(err: unknown): ConfigChangeRefused | null {
  if (!(err instanceof DriveStorageError && err.code === CONFIG_LISTING_TOO_LARGE_CODE)) return null;
  return refused(400, 'config_change_too_large', `${err.message}: more than the checks of one change read. Nothing was saved.`);
}

/**
 * What {@link applyConfigChange} would refuse `change` for on version `on`,
 * with `path_access` on: the same checks, and nothing saved. Null: it saves.
 * `on` may be a version no store holds yet (./memory.ts).
 */
export async function checkConfigChange(
  actor: Actor,
  project: ConfigStoreProject,
  change: Omit<ConfigChange, 'base'>,
  on: VersionView,
  opts: ApplyConfigChangeOptions,
): Promise<ConfigChangeRefused | null> {
  const planned = planChange({ ...change, base: on.id });
  if ('status' in planned) return planned;
  const atBase = await statesAt(on, changedPaths(planned));
  const missing = missingRemoves(planned, atBase, on.id);
  if (missing) return missing;
  const principal = async () => ({ ...(await loadConfigPrincipal(actor, project.projectId, {})), seeded: false });
  try {
    return (await checkAt(actor, project, { ...change, base: on.id }, planned, atBase, on, { ...opts, hold: undefined }, true, principal)).denied;
  } catch (err) {
    const tooLarge = listingRefusal(err);
    if (tooLarge) return tooLarge;
    throw err;
  }
}

/** The volume path: the checks on each attempt's head, the save loop, the after-save steps. */
async function applyToVolume(
  actor: Actor,
  project: ConfigStoreProject,
  cv: ConfigVolume,
  change: ConfigChange,
  planned: PlannedChange,
  opts: ApplyConfigChangeOptions,
): Promise<ConfigChangeOutcome | ConfigChangeHeld> {
  const manifestPath = project.manifestPath ?? null;
  const access = await pathAccessState(project);
  // `path_access` on: a path no level opens is written only with `project.file.read`, before any answer that names a
  // stored path (a missing remove, check 1), so a refusal never tells a file that exists from one that does not.
  const unread = access?.on ? await unreadPathRefusal(actor, project, planned) : null;
  if (unread) return unread;
  const bounds: ReadBounds = { maxListPages: CONFIG_LIST_MAX_PAGES, ...(opts.signal ? { signal: opts.signal } : {}) };
  const base = await volumeVersionView(cv, change.base, bounds);
  const atBase = await statesAt(base, changedPaths(planned));
  // The mode the change names, else the one the file keeps: its mode at `base` (Platinum's stat), 0o644 for a new file (Platinum's default, and git's).
  const modes = new Map(planned.files.map((f) => [f.path, f.mode ?? modeToSend(atBase.get(f.path) ?? null)]));

  const author = opts.author ?? (await authorOf(actor, opts));
  // `path_access` on (the volume serves the workspace): check 2 asks the Drive-style resolver. The principal and the
  // config grants that reach it are read once per request, by the first check with a path to decide.
  let loading: ReturnType<NonNullable<ConfigPrincipalLoader>> | undefined;
  const loadPrincipal = access
    ? () => (loading ??= loadConfigPrincipal(actor, project.projectId, access.general ? { general: true } : {}).then((p) => ({ ...p, seeded: access.seeded })))
    : null;
  const principal: ConfigPrincipalLoader = access?.on ? loadPrincipal : null;
  const missing = missingRemoves(planned, atBase, change.base);
  if (missing) return (principal && closedPathRefusal(planned.removes, { ...(await principal()), root: manifestPath ?? 'kortix.yaml' }, namedBy(opts, planned, manifestPath ?? 'kortix.yaml'))) ?? missing;
  let on: VersionView = base;
  let mergeWaitLeft = MERGE_WAIT_MS;
  for (let save = 1; ; save++) {
    // The secret scan reads only the changed files, which hold the same bytes at every head a retry saves on.
    let checked: Awaited<ReturnType<typeof checkAt>>;
    try {
      checked = await checkAt(actor, project, change, planned, atBase, on, opts, save === 1, principal);
    } catch (err) {
      const tooLarge = listingRefusal(err);
      if (tooLarge) return tooLarge;
      throw err;
    }
    const { denied, needsPerson, accessOnly, record, requires, before, compiled } = checked;
    if (denied) return denied;
    // A request that answered already (its deadline) saves nothing, and holds nothing.
    opts.signal?.throwIfAborted();
    // A change that equals its base holds nothing: it answers as the save of it would (P4.4). `always` holds on the
    // first attempt only, so `on` is the base here. A file never read (over the size bound) is never the same. With
    // `path_access` on, a change held only by the access decision holds nothing either (the level replaced `always`).
    const holdsNothing = holdsAlways(opts.hold) ? !needsPerson : principal !== null && accessOnly;
    if (opts.hold && holdsNothing && !opts.joinsHeld && unchanged(planned, atBase)) {
      return { status: 'applied', version: await configVersionAt(cv, on.id), noop: true };
    }
    // A retry's head can refuse what the base passed: the change is held then too, never saved past a check (P4.4).
    if (holdsAlways(opts.hold) || needsPerson) {
      const files = planned.files.map((f) => ({ path: f.path, bytes: f.bytes, mode: modes.get(f.path) ?? null }));
      const owner = ownerCaller(actor, opts);
      return {
        status: 'held',
        needs_person: needsPerson,
        base: change.base,
        author,
        files,
        removes: planned.removes,
        ...(requires ? { requires } : {}),
        ...(owner !== null && owner !== 'system' && !opts.author ? { author_full_identity: true as const } : {}),
      };
    }
    const result = await saveConfigVersionBytes(cv, {
      files: planned.files.map((f) => {
        const mode = modes.get(f.path);
        return { path: f.path, bytes: f.bytes, ...(mode !== undefined ? { mode } : {}) };
      }),
      removes: planned.removes,
      base: on.id,
      author,
      message: change.message,
    });
    if (result.status === 'applied') {
      // `noop`: Platinum kept the head, which equals the change; nothing new to record.
      if (result.version.id !== on.id) {
        // The texts before the save are the base's only when the save landed on the base.
        await afterSave(cv, result, record, planned, manifestPath, opts, on.id === base.id ? atBase : null);
        // `path_access` on, or a seeded workspace with it off: the config grants follow what the change added, removed or renamed (A2.3, AD19, T16).
        if (loadPrincipal && access) await keepGrantsAfterSave(cv, result.version.id, project, actor, opts, loadPrincipal, access, { planned, atBase, before, compiled, manifestPath });
        // After the grants (trap T36): the fan-out reads each box's view, so one notice carries the version and its grants.
        notifyConfigVersionSaved(cv.projectId!, result.version.id, 'config-change');
      }
      return { ...result, noop: result.version.id === on.id };
    }
    if (save >= MAX_SAVES) {
      return refused(503, 'config_busy', `Other writes kept moving the config; nothing was saved after ${MAX_SAVES} tries. Try again.`, { retryable: true });
    }
    if (result.merge_pending) {
      if (mergeWaitLeft <= 0) {
        return refused(503, 'config_busy', `A merge kept the config busy for ${MERGE_WAIT_MS / 1000} s; nothing was saved. Try again.`, { retryable: true });
      }
      // The wait spends no save: the next attempt runs on whatever head the merge left.
      mergeWaitLeft -= await waitForHeadChange(cv, on.id, mergeWaitLeft, opts.signal);
    }
    const head = await reconcileConfigHead(cv, opts.signal);
    if (!head) throw new Error(`The config volume ${cv.volume.name} has no head after a head_moved answer`);
    const next = await volumeVersionView(cv, head, bounds);
    const own = changedPaths(planned);
    const atHead = await statesAt(next, own);
    const changed = own.filter((path) => !sameState(atBase.get(path) ?? null, atHead.get(path) ?? null));
    let more = false;
    if (opts.guard) {
      const moved = await guardMoved(cv, change.base, head, opts.guard, new Set(own), CONFIG_CHANGE_MAX_PATHS - changed.length, opts.signal, { oneTree: await configOneTreeFlag(project) });
      if (moved === 'too_large') return guardTooLarge(change.base);
      changed.push(...moved.files);
      more = moved.more;
    }
    // `more` comes with `CONFIG_CHANGE_MAX_PATHS` files named.
    if (changed.length) {
      const named = more ? `${changed.join(', ')}, and more (this names the first ${CONFIG_CHANGE_MAX_PATHS} files)` : changed.join(', ');
      return refused(409, 'config_conflict', `Another write changed ${named} since ${change.base}; nothing was saved. Read the config again and redo the change.`, {
        files: changed,
      });
    }
    // No path of the change moved: the change is checked again and saves on the new head.
    on = next;
  }
}

export const changedPaths = (planned: PlannedChange) => [...planned.files.map((f) => f.path), ...planned.removes];

/** The change removes nothing and writes each file with the bytes it holds at the base, and the mode when it names one (else it is the base's: `modeToSend`). */
const unchanged = (planned: PlannedChange, atBase: Map<string, FileState | null>) =>
  planned.removes.length === 0 &&
  planned.files.every((f) => {
    const was = atBase.get(f.path) ?? null;
    return was?.[1] === f.sha && (f.mode === undefined || f.mode === modeToSend(was));
  });

/**
 * The paths of `paths` whose file differs between volume versions `from` and
 * `to` (bytes, mode, or presence; a file over `CONFIG_FILE_MAX_BYTES`, which
 * is never read, counts as moved): the rule a retry after `head_moved` applies
 * to a change's own paths. Per version one stat per path and the reads
 * {@link statesAt} bounds. A held change's merge asks it for paths written on
 * different bases (P4.4, `projects/held-changes.ts`).
 */
export async function volumePathsMoved(cv: ConfigVolume, from: string, to: string, paths: string[]): Promise<string[]> {
  if (from === to || paths.length === 0) return [];
  const bounds: ReadBounds = { maxListPages: CONFIG_LIST_MAX_PAGES };
  const [before, after] = await Promise.all([
    volumeVersionView(cv, from, bounds).then((view) => statesAt(view, paths)),
    volumeVersionView(cv, to, bounds).then((view) => statesAt(view, paths)),
  ]);
  return paths.filter((path) => !sameState(before.get(path) ?? null, after.get(path) ?? null));
}

/**
 * The first `max` files of `guard`, other than the change's `own`, that
 * differ between `base` and `head`, in path order, and `more` when another
 * follows them: one Platinum diff between the two (paged, metadata only), no
 * file read. The paging stops at the first file past `max`, and with
 * `signal`. A same-bytes rewrite the diff names counts: the guard compares
 * entries, not bytes. `too_large`: the diff fills more pages than one read
 * takes (`diff_too_large`) before it names that many files.
 */
async function guardMoved(
  cv: ConfigVolume,
  base: string,
  head: string,
  guard: ConfigChangeGuard,
  own: Set<string>,
  max: number,
  signal: AbortSignal | undefined,
  tree: Pick<ConfigPathRules, 'oneTree'> = {},
): Promise<{ files: string[]; more: boolean } | 'too_large'> {
  const listed = 'paths' in guard ? new Set(guard.paths) : null;
  const covers = (path: string) => (listed ? listed.has(path) : !isContentPath(path, tree) && !('except' in guard && guard.except?.(path)));
  const files: string[] = [];
  try {
    for await (const file of configFileChanges(cv, base, head, signal ? { signal } : {})) {
      if (own.has(file.path) || !covers(file.path)) continue;
      if (files.length >= max) return { files, more: true };
      files.push(file.path);
    }
  } catch (err) {
    if (err instanceof DriveStorageError && err.code === 'diff_too_large') return 'too_large';
    throw err;
  }
  return { files, more: false };
}

/**
 * 503 `config_busy` (retryable) when the guard's diff from `base` to the head
 * a save met fills more pages than one check reads. Its size is what other
 * writes landed while this request ran, not the change: a retry of a restore
 * reads the head again as its base, so it does not get the same answer. The
 * code is the one the save loop sends when other writes keep moving the head.
 */
const guardTooLarge = (base: string): ConfigChangeRefused =>
  refused(
    503,
    'config_busy',
    `Other writes moved the config since ${base} by more than one check reads (${VOLUME_DIFF_MAX_PAGES} pages of ${VOLUME_DIFF_PAGE_LIMIT} changes in Platinum's diff); nothing was saved. Try again: a retry reads the head again.`,
    { retryable: true },
  );
/** One path at two versions holds the same file: both absent, or both read with one sha and one mode. A file never read (over the size bound) is never the same. */
const sameState = (a: FileState | null, b: FileState | null) => (a === null || b === null ? a === b : a[1] !== null && a[1] === b[1] && a[2] === b[2]);

/**
 * The mode a written file is saved with: 0o755 when its mode now (Platinum's
 * stat) has an execute bit, else 0o644; 0o644 when it is new; none
 * (Platinum's default) when the stat names none.
 */
function modeToSend(state: FileState | null): ConfigFileMode | undefined {
  if (state === null) return 0o644;
  const mode = state[2];
  if (mode === null) return undefined;
  return (mode & 0o111) !== 0 ? 0o755 : 0o644;
}

/**
 * Wait for the head to move off `from` (a pending merge lands): a head read
 * after 250 ms, then after each doubled wait, until it differs or `budgetMs`
 * is spent. Answers the time waited. `signal` stops the head reads.
 */
async function waitForHeadChange(cv: ConfigVolume, from: string, budgetMs: number, signal: AbortSignal | undefined): Promise<number> {
  let waited = 0;
  for (let wait = MERGE_POLL_FIRST_MS; waited < budgetMs; wait *= 2) {
    const ms = Math.min(wait, budgetMs - waited);
    await Bun.sleep(ms);
    waited += ms;
    signal?.throwIfAborted();
    if ((await readLiveConfigHead(cv, signal)) !== from) break;
  }
  return waited;
}

/**
 * Each path's text, sha and mode at version `view`; null when it holds no
 * file there. One stat per path (its type, size and mode), never a listing:
 * at most `CONFIG_CHANGE_MAX_PATHS`, {@link STAT_CONCURRENCY} at once. Then
 * one read per present file (through the view's reader, which a stored
 * compile record may serve) that fits, in the order of `paths`, in what is
 * left of `CONFIG_CHANGE_MAX_BYTES` by the stat sizes: the files read hold
 * at most that many bytes together. A file over `CONFIG_FILE_MAX_BYTES`, or
 * one that does not fit, is never read: its text and sha are null. A view
 * that names no size (git) reads every file within the per-file bound.
 */
export async function statesAt(view: VersionView, paths: string[]): Promise<Map<string, FileState | null>> {
  const files = await mapWithConcurrency(paths, STAT_CONCURRENCY, (path) => view.file(path));
  let left = CONFIG_CHANGE_MAX_BYTES;
  const read = files.map((file) => {
    if (!file || (file.size !== null && (file.size > CONFIG_FILE_MAX_BYTES || file.size > left))) return false;
    left -= file.size ?? 0;
    return true;
  });
  const states = await mapWithConcurrency(paths, STAT_CONCURRENCY, async (path, i): Promise<FileState | null> => {
    const file = files[i];
    if (!file) return null;
    if (!read[i]) return [null, null, file.mode];
    const [text, sha] = await view.reader.read(path);
    return [text, sha, file.mode];
  });
  return new Map(paths.map((path, i) => [path, states[i]!]));
}

/**
 * A reader of `base` with the change laid over it: a listing drops the
 * removed and written paths and adds the written ones; a read of a written
 * file answers the change. Every answer is recorded in `record`, which is
 * then the compile record of the version the save makes.
 */
export function overlay(base: VersionReader, baseRecord: CompileRecord, planned: PlannedChange): { reader: VersionReader; record: CompileRecord } {
  const record = emptyRecord();
  const written = new Map(planned.files.map((f) => [f.path, f]));
  const removed = new Set(planned.removes);
  const reader: VersionReader = {
    // A compile over the change is bounded as one over `base`.
    ...(base.maxReadBytes !== undefined ? { maxReadBytes: base.maxReadBytes } : {}),
    async list(folder, recursive) {
      const under = folder ? `${folder}/` : '';
      const inside = (path: string) => path.startsWith(under) && (recursive || !path.slice(under.length).includes('/'));
      const entries = (await base.list(folder, recursive)).filter(([path]) => !removed.has(path) && !written.has(path));
      for (const f of written.values()) if (inside(f.path)) entries.push([f.path, f.bytes.byteLength]);
      entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      record.lists[listKey(folder, recursive)] = entries;
      return entries;
    },
    async read(path) {
      const file = written.get(path);
      if (file) return (record.files[path] = [file.content, file.sha]);
      if (removed.has(path)) throw new Error(`The compile read ${path}, which the change removes`);
      try {
        return (record.files[path] = await base.read(path));
      } catch (err) {
        // A path the volume refuses is recorded as such, as the compile records it.
        if (recordedFile(baseRecord, path) === null) record.files[path] = null;
        throw err;
      }
    },
  };
  return { reader, record };
}

/** The files and folders the compiled manifest names, imports included; none for a manifest that does not parse. */
function referencesOf(compiled: CompiledVersion): { files: Set<string>; folders: Set<string> } {
  const manifest = compiled.manifest;
  if (!manifest || !compiled.valid) return { files: new Set(), folders: new Set() };
  try {
    const raw = parseManifestText(manifest.content) as Record<string, unknown> | null;
    return configReferences(raw ?? {}, manifest.imports?.files.map((f) => f.path) ?? []);
  } catch {
    return { files: new Set(), folders: new Set() };
  }
}

/**
 * Check 1 of the header: workspace content is never config, and a checked
 * path must be a config path under the manifest of the head or of the
 * change. With `everyPath` (git) every changed path is checked: the repo
 * holds app source and CI too. Else (the volume) only a path new to the
 * store: a path the volume holds is config already (the import put only
 * config paths there).
 */
function configPathRefusal(
  planned: PlannedChange,
  atBase: Map<string, FileState | null>,
  before: CompiledVersion,
  after: CompiledVersion,
  manifestPath: string | null,
  everyPath: boolean,
  tree: Pick<ConfigPathRules, 'oneTree'> = {},
): ConfigChangeRefused | null {
  const [b, a] = [referencesOf(before), referencesOf(after)];
  const references = { files: new Set([...b.files, ...a.files]), folders: [...new Set([...b.folders, ...a.folders])] };
  const checked = (path: string) => everyPath || (atBase.get(path) ?? null) === null;
  const bad = changedPaths(planned).filter((path) => isContentPath(path, tree) || (checked(path) && !isConfigPath(path, { manifestPath, references, ...tree })));
  if (!bad.length) return null;
  return refused(400, 'config_path_invalid', 'A config change writes config paths only: the manifest, the config folders, and the files the manifest names.', { paths: bad });
}

/**
 * Check 1 with `path_access` on (Drive-style Access Plan AD49): the change
 * makes no new declaration of workspace content (`memory/`, `apps/<slug>/`)
 * as config, and writes no repository path a reader opens otherwise.
 *
 * - Content: no key that names a file or folder (`contentDeclarations`, the
 *   walk of `manifestReferences`: imports, the `prompt_file` of agents and
 *   commands, skills, tools, `dockerfile`s, connector `spec`s, extension pi
 *   sources, eval suite files, a legacy OpenCode folder) newly reads content,
 *   at the path a file read opens for it (`memory//x` opens `memory/x`). The
 *   text of a command the config runs is not read (decision AD54,
 *   config-paths.ts `contentDeclarations`): it runs in a box under that
 *   box's own view.
 * - Nested (A4.9): no file the manifest names newly points at content
 *   (`nestedContentDeclarations`: an eval suite's `config` file's tasks and
 *   datasets, a Postman spec's files, the imports of tool and pi package
 *   modules). Read on every change (A4.9 round 6): the walk parses any file
 *   but a JSON file or a symlink an import reaches (`tools/notes.md` too),
 *   and a removed JSON file changes what an import resolves to (`./data`
 *   takes `data.json` before `data/index.ts`), so no written or removed
 *   path is safe to skip.
 * - Spelling: no walked key, and no declared import, newly holds a value not
 *   written as every reader opens it (`misspelledReferences`: `memory//x`,
 *   `./x`, `x/./y`, a leading or trailing `/`, `..`, `\`, `%2F`, `?`, `#`).
 *   The stored manifest then holds only paths every reader opens alike.
 *
 * A declaration is a (key, value) pair, the value as written: a new reader
 * of a path another key declares already (a second agent, a command) is new,
 * and so is a declaration of content rewritten in another spelling. Only a
 * pair `before` does not hold refuses: a head written before these rules
 * saves its other changes. Content is never config: the switch refuses a
 * head that declares content with the same code (agent-split.ts
 * `refuseContentDeclarations`), and the read scope hides it by the agent's
 * or the skill's name before the content rule (`SCOPE_HIDES_BEFORE_CONTENT`).
 * Each side's merged manifest, read whether or not it validates (check 6
 * refuses an invalid one; the root file alone when its imports do not
 * resolve); one that does not read declares nothing. 400
 * `config_path_invalid` naming the content path each new content pair opens
 * and each new misspelled value as written; null when there is none.
 */
export async function contentDeclarationRefusal(
  before: CompiledVersion,
  after: CompiledVersion,
  planned: PlannedChange,
  on: VersionView,
  tree: Pick<ConfigPathRules, 'oneTree'> = {},
): Promise<ConfigChangeRefused | null> {
  const rawBefore = parsedManifest(before);
  const rawAfter = parsedManifest(after);
  const pairs = (compiled: CompiledVersion, raw: Record<string, unknown> | null) => {
    if (!raw || typeof raw !== 'object') return { content: [], misspelled: [] };
    const imports = compiled.manifest?.imports?.files.map((f) => f.path) ?? [];
    return {
      content: contentDeclarations(raw, imports, compiled.manifest?.legacy?.opencodeDir ?? null, tree).map(({ key, value, path }) => ({ pair: `${key}\u0000${value}`, path })),
      misspelled: misspelledReferences(raw).map(({ key, value }) => ({ pair: `${key}\u0000${value}`, path: value })),
    };
  };
  const had = pairs(before, rawBefore);
  const now = pairs(after, rawAfter);
  const added = (was: Array<{ pair: string }>, is: Array<{ pair: string; path: string }>) => {
    const old = new Set(was.map(({ pair }) => pair));
    return is.flatMap(({ pair, path }) => (old.has(pair) ? [] : [path]));
  };
  const nested = await newNestedDeclarations(rawBefore, rawAfter, planned, on, tree);
  // A check that could not read all it must fails closed (A4.9 rounds 2 and 3): the first file it did not check is named.
  if (nested.unchecked) {
    return refused(400, NESTED_CHECK_TOO_LARGE_CODE, `${nested.unchecked.message} Nothing was saved. Load fewer or smaller files from the tools, pi packages, eval configs and Postman specs, then save again.`, {
      paths: [nested.unchecked.module],
    });
  }
  const content = [...added(had.content, now.content), ...nested.content];
  const misspelled = added(had.misspelled, now.misspelled);
  if (!content.length && !misspelled.length) return null;
  const why = [
    ...(content.length
      ? ['A config change may not name workspace content (memory/, apps/<name>/, the Drive) as config: not as an import, a prompt_file, a skill, a tool, a dockerfile, a connector spec, an extension or an eval suite, and not inside a file the config names (an eval job file, a spec file, a module import). A new key may not read content that another key reads either: workspace content is never config.']
      : []),
    ...(misspelled.length
      ? [`A config change writes each repository path as every reader opens it: ${CANONICAL_SPELLING_RULE}.`]
      : []),
  ];
  return refused(400, 'config_path_invalid', why.join(' '), { paths: [...new Set([...content, ...misspelled])].sort() });
}

/** The files of a version for a walk past the manifest: it reads within the compile's read bounds, and fails closed past them. */
export const boundedFilesOf = (reader: VersionReader): NestedFiles => nestedFilesOf(boundedFileReader(reader, readBudget(CONFIG_COMPILE_MAX_READ_BYTES), nestedReadRefusal), { ahead: true });

/**
 * The content paths of the nested declarations (`nestedContentDeclarations`)
 * the version after the change makes and the one before does not. Every
 * change walks the version after it (A4.9 round 6: see
 * `contentDeclarationRefusal`); the version before is walked only when the
 * one after names content, to keep the pairs it held. Each walk reads
 * within the compile's read bounds. `unchecked`: the walk of the version
 * after the change passes one of its bounds (`NestedCheckTooLargeError`:
 * modules, a module's bytes, a file's bytes, the bytes read in all), and the
 * change is refused, whatever it writes. The version before is compared by
 * what the walk found up to the bound: a change that brings a version under
 * the bounds saves.
 */
async function newNestedDeclarations(
  rawBefore: Record<string, unknown> | null,
  rawAfter: Record<string, unknown> | null,
  planned: PlannedChange,
  on: VersionView,
  tree: Pick<ConfigPathRules, 'oneTree'> = {},
): Promise<{ content: string[]; unchecked: NestedCheckTooLargeError | null }> {
  const none = { content: [], unchecked: null };
  if (!rawAfter || typeof rawAfter !== 'object') return none;
  const walk = async (raw: Record<string, unknown>, files: NestedFiles) => {
    try {
      return { found: await nestedContentDeclarations(raw, files, tree), unchecked: null };
    } catch (err) {
      if (err instanceof NestedCheckTooLargeError) return { found: err.found, unchecked: err };
      throw err;
    }
  };
  // The version after the change through its own overlay: the reads stay out of the record the save stores.
  const after = await walk(rawAfter, boundedFilesOf(overlay(on.reader, on.record, planned).reader));
  if (after.unchecked) return { content: [], unchecked: after.unchecked };
  if (!after.found.length) return none;
  const pairOf = ({ key, value, path }: { key: string; value: string; path: string }) => `${key}\u0000${value}\u0000${path}`;
  const had = new Set((rawBefore && typeof rawBefore === 'object' ? (await walk(rawBefore, boundedFilesOf(on.reader))).found : []).map(pairOf));
  return { content: after.found.filter((ref) => !had.has(pairOf(ref))).map(({ path }) => path), unchecked: null };
}

/**
 * The files that take only the section actions (check 3): the manifest root
 * at either side, and a file the manifest imports both before and after the
 * change. A change never exempts a file by importing it: a file it adds to
 * the import set takes its path right, present at `base` or not, as the
 * direct route that writes that path asserts. A file the change drops from
 * the import set (directly, or as a nested import of a file it edits) is not
 * in the merged document after the change, so it takes its path right too.
 * A side that does not compile imports nothing here.
 */
function manifestFiles(before: CompiledVersion, after: CompiledVersion): Set<string> {
  const files = new Set<string>();
  for (const c of [before, after]) if (c.manifest) files.add(c.manifest.path);
  const importedBefore = new Set((before.manifest?.imports?.files ?? []).map((f) => f.path));
  for (const f of after.manifest?.imports?.files ?? []) if (importedBefore.has(f.path)) files.add(f.path);
  return files;
}

/** The folders above `path`, outermost first: `a/b/c.md` → `a`, `a/b`. */
function foldersAbove(path: string): string[] {
  const out: string[] = [];
  for (let slash = path.indexOf('/'); slash > 0; slash = path.indexOf('/', slash + 1)) out.push(path.slice(0, slash));
  return out;
}

/** Every folder above a file the compile of `record` listed or read: a folder, known with no read. */
function knownFolders(record: CompileRecord): Set<string> {
  const folders = new Set<string>();
  const add = (path: string) => {
    for (const folder of foldersAbove(path)) folders.add(folder);
  };
  for (const entries of Object.values(record.lists)) for (const [path] of entries) add(path);
  for (const [path, file] of Object.entries(record.files)) if (file) add(path);
  return folders;
}

/**
 * A written file where version `on` holds a folder (with files, or empty: a
 * sandbox `mkdir` leaves one on the volume), where the change also writes a
 * file under it, or under a folder `on` holds as a file the change keeps: 400
 * `config_path_invalid` naming each (check 1). Git cannot hold a file and a
 * folder at one name, and on the volume one hides the other. `on.folder`
 * shares the one stat per changed path of the volume (at most
 * `CONFIG_CHANGE_MAX_PATHS`); a folder above a written file is stat'ed only
 * when the compile listed or read no file in it, at most
 * `CONFIG_CHANGE_MAX_PATHS` of them: a change that needs more is refused
 * (400 `config_change_too_large`) before any read. Git's is a search of the
 * commit's file list.
 */
async function folderRefusal(planned: PlannedChange, on: VersionView): Promise<ConfigChangeRefused | null> {
  const written = planned.files.map((f) => f.path);
  const writtenSet = new Set(written);
  const removed = new Set(planned.removes);
  const known = knownFolders(on.record);
  // A written file with another written file under it: refused with no read.
  const outer = new Set<string>();
  // The folders above a written file that only a stat can tell apart from a file: the change neither writes nor removes them.
  const asked = new Set<string>();
  for (const path of written) {
    for (const folder of foldersAbove(path)) {
      if (writtenSet.has(folder)) outer.add(folder);
      else if (!removed.has(folder) && !known.has(folder)) asked.add(folder);
    }
    if (asked.size > CONFIG_CHANGE_MAX_PATHS) {
      return refused(400, 'config_change_too_large', `A change writes under at most ${CONFIG_CHANGE_MAX_PATHS} folders that Kortix checks one by one. Split it into smaller changes.`);
    }
  }
  const folders = await mapWithConcurrency(written, STAT_CONCURRENCY, (path) => (outer.has(path) ? Promise.resolve(true) : on.folder(path)));
  // A folder the change writes into where `on` holds a file.
  const askedList = [...asked];
  const isFile = await mapWithConcurrency(askedList, STAT_CONCURRENCY, async (folder) => (await on.file(folder)) !== null);
  const files = new Set(askedList.filter((_, i) => isFile[i]));
  const bad = written.filter((path, i) => folders[i] || foldersAbove(path).some((folder) => files.has(folder)));
  if (!bad.length) return null;
  return refused(400, 'config_path_invalid', 'A change writes a file only where the config holds no folder, where no folder above it is a file, and where the change writes no file under it.', { paths: bad });
}

/**
 * The config paths the change must hold at write (check 2), in its order: a
 * written path, then a removed one, each with the paths its write or remove
 * also needs (`configWriteTargets`, iam/path-access.ts, for root manifest
 * `root`); none for `manifest` paths, which take only their section actions
 * (check 3).
 */
function writeTargets(planned: PlannedChange, manifest: Set<string>, root: string): string[] {
  const targets: string[] = [];
  for (const f of planned.files) if (!manifest.has(f.path)) targets.push(...configWriteTargets(f.path, 'write', root));
  for (const path of planned.removes) if (!manifest.has(path)) targets.push(...configWriteTargets(path, 'remove', root));
  return targets;
}

/**
 * Checks 2 to 4 of the header, against one head; null when the change may be
 * saved there. With `path_access` on (`principal`), checks 2 and 3 are the
 * Drive-style write decision ({@link accessRefusal}). A refusal of check 2 or
 * 3 is an access refusal ({@link PersonRefusal}); one of check 4 is not.
 */
async function checkChange(
  actor: Actor,
  project: ConfigStoreProject,
  before: CompiledVersion,
  after: CompiledVersion,
  planned: PlannedChange,
  principal: ConfigPrincipalLoader,
  manifestPath: string | null,
  atBase: Map<string, FileState | null>,
  accept: boolean,
  remains: (folder: string) => Promise<boolean>,
  owner: OwnerCaller,
  suggestionAuthor: { userId: string } | null,
  callerText: boolean,
  named: PathTest,
  baseFiles: BaseFiles,
): Promise<PersonRefusal | null> {
  const projectId = project.projectId;
  const grantsBefore = grantsOf(before);
  const grantsAfter = grantsOf(after);
  const ask = (action: string) => authorize(actor, action, { type: 'project', id: projectId });
  const access = principal
    ? await accessRefusal({ actor, project, before, after, planned, manifestPath, atBase, accept, ask, principal: await principal(), remains, callerText, named, baseFiles }, grantsBefore, grantsAfter)
    : await todaysAccessRefusal(before, after, planned, ask, grantsBefore, grantsAfter, manifestPath);
  if (access) return access;
  // Check 4, `path_access` on: a private account an agent's `accounts` gains needs its owner (account-owner.ts).
  // Before the ceiling, which refuses every agent's change of `accounts`: a held change names who must accept it.
  if (principal && owner !== 'system') {
    const ungivable = ungivablePrivateAccounts(parsedManifest(before), parsedManifest(after), owner, suggestionAuthor);
    if (ungivable.length > 0) return { refused: accountOwnerRefusal(ungivable), access: false, holdable: false };
  }
  const credential = actor.credential;
  const governed = credential.kind === 'agent_session' && credential.agentPrincipal === true && credential.agentGrant ? { actor, grant: credential.agentGrant } : null;
  try {
    await assertNoGrantEscalationBy(governed, projectId, grantsBefore, grantsAfter);
  } catch (err) {
    if (err instanceof HTTPException && err.status === 403) {
      const body = (await err.getResponse().json().catch(() => ({}))) as { action?: unknown };
      return { refused: refused(403, 'agent_grant_escalation', err.message, typeof body.action === 'string' ? { action: body.action } : {}), access: false, holdable: false };
    }
    throw err;
  }
  // Every other writer, a person included, gives an agent only the Kortix permissions it holds; Kortix itself is not asked.
  if (!governed && owner !== 'system') {
    const beyond = await kortixPermissionsBeyondCaller(actor, projectId, grantsBefore, grantsAfter);
    if (beyond) {
      return { refused: refused(403, 'grant_exceeds_own_access', callerBeyondMessage(beyond), { action: beyond.action }), access: false, holdable: false };
    }
  }
  return null;
}

/**
 * Who gives a private account in a change (check 4): `system` (Kortix
 * itself: the switch's split writes the rows the access route already
 * checked), the person acting with their full identity, or null (an agent
 * session, an automerge, a credential that is not the person's own).
 */
type OwnerCaller = 'system' | { userId: string } | null;

function ownerCaller(actor: Actor, opts: ApplyConfigChangeOptions): OwnerCaller {
  if (opts.system) return 'system';
  return !opts.sessionPrincipal && actsAsFullIdentity(opts.authType, actor) ? { userId: actor.userId } : null;
}

/** The merged manifest of `compiled`, parsed; null when it does not read (every private entry after it then counts as added). */
export function parsedManifest(compiled: CompiledVersion): Record<string, unknown> | null {
  try {
    return compiled.manifest ? parseManifestText(compiled.manifest.content) : null;
  } catch {
    return null;
  }
}

/** 403 `account_owner_only`: the private accounts the change gives that are not the caller's to give. */
export function accountOwnerRefusal(ungivable: readonly PrivateAccountEntry[]): ConfigChangeRefused {
  const [first] = ungivable;
  const what = ungivable.length === 1 ? `"${first!.account}" on ${first!.connector} to agent ${first!.agent}` : `${ungivable.length} private accounts to agents`;
  return refused(403, 'account_owner_only', `Only the person who owns a private account can give it to an agent, or change its rules; this change gives ${what}. Nothing was saved.`);
}

const deny = (action: string, verdict: Verdict): ConfigChangeRefused => refused(403, verdict.reason ?? 'forbidden', buildDenialError(action, verdict.reason).message, { action });
const accessDenied = (refusal: ConfigChangeRefused): PersonRefusal => ({ refused: refusal, access: true, holdable: true });

/** Checks 2 and 3 with `path_access` off: today's, unchanged. */
async function todaysAccessRefusal(
  before: CompiledVersion,
  after: CompiledVersion,
  planned: PlannedChange,
  ask: (action: string) => Promise<Verdict>,
  grantsBefore: ReturnType<typeof grantsOf>,
  grantsAfter: ReturnType<typeof grantsOf>,
  manifestPath: string | null,
): Promise<PersonRefusal | null> {
  // Check 2: every path at write (`pathLevel`). IAM is asked each path's action once, in order, up to the first path below write.
  // A path's action is its config folder's beside the root manifest (`config/agents/` for `config/kortix.yaml`).
  const root = rootOf(before, after, manifestPath);
  const targets = writeTargets(planned, manifestFiles(before, after), root);
  const { facts, verdicts } = await loadConfigWriteFacts(targets, ask, root);
  const below = targets.find((path) => !pathLevelAtLeast(pathLevel({ config: facts }, 'config', path), 'write'));
  // The first path below write is the first whose action IAM refused: the load stopped there, so its verdict is held.
  if (below !== undefined) return accessDenied(deny(configWriteAction(below, root), verdicts.get(configWriteAction(below, root))!));
  // Check 3: each action the paths did not ask already. Past check 2 a verdict it holds is allowed.
  return sectionRefusal(before, after, ask, verdicts, grantsBefore, grantsAfter, undefined);
}

/** The section actions check 3 asks, once each, in order: `requiredManifestActions` (`ownFile`: origin-aware, `path_access` on), and automerge newly held. */
function sectionActionsOf(
  before: CompiledVersion,
  after: CompiledVersion,
  grantsBefore: ReturnType<typeof grantsOf>,
  grantsAfter: ReturnType<typeof grantsOf>,
  ownFile: { before: ReadonlySet<string>; after: ReadonlySet<string> } | undefined,
): string[] {
  const beforeText = before.manifest?.content ?? null;
  const afterText = after.manifest?.content ?? null;
  const required = [...requiredManifestActions(beforeText, afterText, after.manifest?.path ?? before.manifest?.path ?? null, ownFile)];
  if (grantNewlyHolds(grantsBefore, grantsAfter, PROJECT_ACTIONS.PROJECT_CONFIG_AUTOMERGE)) required.push(PROJECT_ACTIONS.PROJECT_CONFIG_AUTOMERGE);
  return [...new Set(required)];
}

/** Check 3: each section action the change needs ({@link sectionActionsOf}). `path_access` on (`scoped`): a token's scope refusal is no suggestion. */
async function sectionRefusal(
  before: CompiledVersion,
  after: CompiledVersion,
  ask: (action: string) => Promise<Verdict>,
  verdicts: ReadonlyMap<string, Verdict>,
  grantsBefore: ReturnType<typeof grantsOf>,
  grantsAfter: ReturnType<typeof grantsOf>,
  ownFile: { before: ReadonlySet<string>; after: ReadonlySet<string> } | undefined,
): Promise<PersonRefusal | null> {
  for (const action of sectionActionsOf(before, after, grantsBefore, grantsAfter, ownFile)) {
    const verdict = verdicts.get(action) ?? (await ask(action));
    if (!verdict.allowed) return ownFile && TOKEN_SCOPE_REASONS.has(verdict.reason) ? scopeDenied(deny(action, verdict)) : accessDenied(deny(action, verdict));
  }
  return null;
}

/**
 * The refusals of a token's own scope (`authorize`): a key whose scope leaves
 * the action out, or a key bound to another workspace or account. No level
 * and no grant lifts them, so with `path_access` on they are 403, never a
 * suggestion.
 */
const TOKEN_SCOPE_REASONS: ReadonlySet<string> = new Set(['key_scope_insufficient', 'token_out_of_scope', 'token_account_shared', 'impersonation_scope']);
const scopeDenied = (refusal: ConfigChangeRefused): PersonRefusal => ({ refused: refusal, access: true, holdable: false });

/** What the write decision reads of one change on one head (`path_access` on). */
interface AccessInput {
  actor: Actor;
  project: ConfigStoreProject;
  before: CompiledVersion;
  after: CompiledVersion;
  planned: PlannedChange;
  manifestPath: string | null;
  atBase: Map<string, FileState | null>;
  /** A held change's merge (AD17). */
  accept: boolean;
  ask: (action: string) => Promise<Verdict>;
  principal: Omit<ConfigAccessFacts, 'root'>;
  /** Whether the version the change makes still holds a file under a folder (AD37, {@link sharedRemovals}). */
  remains: (folder: string) => Promise<boolean>;
  /** {@link ApplyConfigChangeOptions.callerText}. */
  callerText: boolean;
  /** {@link namedBy}. */
  named: PathTest;
  /** {@link BaseFiles}. */
  baseFiles: BaseFiles;
}

/**
 * Checks 2 and 3 with `path_access` on (Drive-style Access Plan A3.1, A7.1,
 * A2.4): the write decision. Every changed path takes its level
 * (`writeLevel`, iam/path-access.ts), agent files included (T4); the root
 * manifest and an imported non-agent file take section rights
 * (`sectionFileLevel`, AD29), and their path level too when the change
 * edits bytes outside the sections it changes, or the caller sent the text
 * of a file it may not read ({@link sectionOnlyFiles}). A
 * token's own scope refusal of a path's action is 403, never a suggestion. A path needs write, an agent file whose
 * permission lines change manage (AD13); a merge needs at least
 * `SUGGESTION_ACCEPT_LEVEL` (AD17). An agent or a skill the change starts or
 * stops declaring while its file stays asks the same of that file (AD73,
 * {@link redeclared}). The first path below its need refuses
 * the change (`config_level_insufficient`, 403 naming the missing level and
 * the path; `removal_needs_manage` when the need is AD37's): held whole for a
 * caller with a hold rule (AD8). Then each skill, and each prompt, tool,
 * extension and command file, the change gives an agent needs read on it
 * (AD39, {@link readRefusal}:
 * `skill_not_readable`, held the same way). Then check 3,
 * origin-aware: the entry of an agent declared in its own file asks no
 * section action; every other section and field does.
 */
async function accessRefusal(input: AccessInput, grantsBefore: ReturnType<typeof grantsOf>, grantsAfter: ReturnType<typeof grantsOf>): Promise<PersonRefusal | null> {
  const { actor, before, after, planned, principal } = input;
  const root = rootOf(before, after, input.manifestPath);
  const sections = sectionOnlyFiles(before, after, root, planned, input.atBase, input.callerText ? { ...principal, root } : null);
  const tree = (path: string) => treePath(path, root);
  const moved = await redeclared(before, after, root, planned, input.baseFiles);
  const dropped = moved.filter((m) => m.what === 'resource' && !m.starts && !planned.removes.includes(m.path)).map((m) => m.path);
  const needs = await sharedRemovalNeeds(input, withRedeclared(writeNeeds(planned, sections, root, input.atBase), moved), root, dropped);
  // IAM: each write action the paths' rules ask, once, where each path takes its level (`writeLevel`: `levelTreePath`).
  const actionOf = (path: string) => treeWriteAction(levelTreePath(path, root), root);
  const verdicts = new Map<string, Verdict>();
  const asked = async (action: string) => {
    if (!verdicts.has(action)) verdicts.set(action, await input.ask(action));
  };
  for (const { path } of needs) if (!sections.has(path)) await asked(actionOf(path));
  // A token's scope refusal is no suggestion: no level and no grant lifts it.
  for (const { path } of needs) {
    const action = actionOf(path);
    const verdict = sections.has(path) ? undefined : verdicts.get(action);
    if (verdict && !verdict.allowed && TOKEN_SCOPE_REASONS.has(verdict.reason)) return scopeDenied(deny(action, verdict));
  }
  const credential = actor.credential;
  const agentGrant = credential.kind === 'agent_session' ? credential.agentGrant : null;
  const automerge = principal.kind === 'agent' ? await agentAutomerges(input.project, actor, agentGrant) : false;
  const facts: WriteLevelFacts = {
    kind: principal.kind,
    root,
    grants: principal.grants,
    may: (action) => verdicts.get(action)?.allowed === true,
    automerge,
    agent: principal.kind === 'agent' ? (agentGrant?.agent ?? null) : null,
    holds: () => true,
    // A file named as an agent's `prompt_file` is that agent's (AD20, AD28), before or after the change.
    promptOwners: promptOwnersOf(before, after),
    // A seeded workspace (A2.3): an agent's grants decide its paths, not its list. A key's scope caps every grant.
    seeded: principal.seeded === true,
    keyScopes: principal.keyScopes ?? null,
    // Stored general access (A2.12): a person's general rows are their rule.
    ...(principal.general ? { general: principal.general } : {}),
    // A borrowed session another person reaches: capped at read (AD85 holds only in the person's own).
    ...(principal.othersReach ? { othersReach: true } : {}),
  };
  if (principal.kind === 'agent' && agentGrant) facts.holds = await agentsHeld(input, facts, agentGrant, grantsBefore, needs, asked);
  else if (principal.kind === 'agent' && needs.some(({ path }) => fileAgents(path, levelTreePath(path, root), facts).length > 0)) {
    // An activated session with no agent grant (AD20, AD28, fail closed): it holds no grant of another agent.
    facts.agent = await sessionOwnAgent(input.project, credential);
    facts.holds = () => false;
    facts.ungoverned = true;
  }
  const allowed = async (action: string) => {
    await asked(action);
    return verdicts.get(action)!.allowed;
  };
  const unseen = await unseenDeclaration(input, root, moved, allowed);
  if (unseen) return { refused: unseen, access: true, holdable: false };
  // A seeded agent's root sections follow its level at the file, not the automerge flag (A3.3).
  const sectionLevel = (path: string) =>
    sectionFileLevel(principal.kind, automerge, principal.kind === 'agent' && facts.seeded ? writeLevel(path, facts) : null, principal.othersReach === true);
  const levelOf = (path: string) => (sections.has(path) ? sectionLevel(path) : writeLevel(path, facts));
  const short = decideWrite(needs, levelOf, tree, input.accept ? SUGGESTION_ACCEPT_LEVEL : 'write');
  if (short) {
    const unseen = !input.named(short.path) && !(await readsPath(input, root)(short.path));
    const refusal = unseen ? unsharedFileRefusal() : levelRefusal(short, facts, sections.has(short.path), needs, manifestFiles(before, after));
    return { refused: refusal, access: true, holdable: short.level !== 'none', blind: planned.files.some((f) => opensNothing(f.path, facts)) };
  }
  // AD39: read on each skill and file the change gives an agent, at any level the writer has. Held like a level refusal.
  const unread = await readRefusal(input, root, allowed);
  if (unread) return { refused: unread, access: true, holdable: true };
  return sectionRefusal(before, after, input.ask, verdicts, grantsBefore, grantsAfter, ownFileOf(before, after, root));
}

/** The agents and skills each side of a change declares, with their files, as the read scope hides them; null when a side cannot decide them. */
async function declaredBySides(before: CompiledVersion, after: CompiledVersion): Promise<DeclaredResources[] | null> {
  const { declaredResourcesOf } = await import('../lib/resource-config-at');
  try {
    const sides = [before, after].map((side) => declaredResourcesOf(side.manifest));
    return sides.every((side) => side !== null) ? sides : null;
  } catch {
    return null;
  }
}

/**
 * What a change gives its agents to read (AD39, {@link readsAdded}), less the
 * files it writes itself. A file or a folder also asks read on each skill and
 * each other agent that declares it, at either side (`resourcesWritten`: the
 * files the read scope hides with them), wherever it is: `vendor/pdf/SKILL.md`
 * of skill `pdf` asks `/Config/skills/pdf`. Sides that cannot say it ask `/Config/agents`
 * and `/Config/skills`.
 */
async function readsGiven(before: CompiledVersion, after: CompiledVersion, planned: PlannedChange, root: string): Promise<ReadAdded[]> {
  const added = readsAdded(before.manifest?.content ?? null, after.manifest?.content ?? null, root, new Set(planned.files.map((f) => f.path)));
  if (!added.some((read) => read.path !== undefined)) return added;
  const [{ resourcesWritten }, declared] = await Promise.all([import('../lib/project-resources'), declaredBySides(before, after)]);
  return added.flatMap((read) => {
    if (read.path === undefined) return [read];
    const owners = declared ? resourcesWritten(declared, [read.path], root) : null;
    const trees = owners ? [...owners.agents.filter((name) => name !== read.agent).map(agentTreePath), ...owners.skills.map(skillTreePath)] : [CONFIG_TREE.agents, CONFIG_TREE.skills];
    return [read, ...trees.filter((tree) => tree !== read.tree).map((tree) => ({ ...read, tree, given: read.tree }))];
  });
}

/** An agent, a skill or a resource file a change starts or stops declaring ({@link redeclared}): its file, what the change needs there, and the tree paths whose read shows it. */
interface Redeclared {
  what: 'agent' | 'skill' | 'resource';
  starts: boolean;
  path: string;
  need: WriteNeed['need'];
  trees: string[];
  /**
   * An agent the base declares outside its own file (`team.yaml`), or any agent of a base that does not compile: naming
   * its own file does not lift the read check ({@link unseenDeclaration}), as moving it there names none of its text.
   */
  outsideOwnFile?: boolean;
}

/**
 * Decision AD73 (Drive-style Access Plan A8.3): each agent declared in its own
 * file at one side of the change only, or in another own file at the other
 * (`.yaml` and `.yml`), each agent declared outside its own file (`team.yaml`
 * before the split, `agents/team.yaml` under another name, the root) at one
 * side and nowhere at the other, whether its file leaves `imports:` or the
 * edit takes it out in place, and each skill folder registered, under that
 * id, before the change only. Dropping `agents/` from `imports:` takes every
 * agent out of the workspace and writes none of their files; taking
 * `pdf: vendor/pdf` out of `skills:` opens a folder the rule of `pdf` closed.
 * So each asks, at its file, what creating or removing it asks: manage for an
 * agent (AD13, AD44), write for a skill. AD91: each imported file other than
 * an agent's own file that one side's compile imports and the other's does
 * not (a resource folder's file, `team.yaml` before the re-split, a file a
 * nested `imports:` names): an `imports:` edit alone activates or drops it,
 * which asks write at the file, as writing or removing it does; a dropped
 * file asks manage where another principal holds a grant (AD37, {@link
 * sharedRemovalNeeds}). A base that does not compile: {@link uncompiledBaseDrops}.
 */
async function redeclared(
  before: CompiledVersion,
  after: CompiledVersion,
  root: string,
  planned: PlannedChange,
  baseFiles: BaseFiles,
): Promise<Redeclared[]> {
  const own = ownFileOf(before, after, root);
  const names = (side: CompiledVersion) => {
    const declared = parsedManifest(side)?.agents;
    return new Set(declared && typeof declared === 'object' && !Array.isArray(declared) ? Object.keys(declared) : []);
  };
  const [declaredBefore, declaredAfter] = [names(before), names(after)];
  const misplacedBefore = misplacedAgents(before, root);
  const outsideOwnFile = (name: string) => !before.valid || misplacedBefore.has(name);
  // Each own-file agent whose file is not the other side's file of it: gone, new, or moved between `.yaml` and `.yml`.
  const fileOf = (side: CompiledVersion, name: string) => side.manifest?.imports?.origins.agents[name];
  const agents = (from: ReadonlySet<string>, to: ReadonlySet<string>, side: CompiledVersion, other: CompiledVersion, starts: boolean): Redeclared[] =>
    [...from]
      .filter((name) => !to.has(name) || fileOf(side, name) !== fileOf(other, name))
      .map((name) => ({ what: 'agent', starts, path: fileOf(side, name)!, need: 'manage', trees: [agentTreePath(name)], outsideOwnFile: outsideOwnFile(name) }));
  const { skillId, writtenScope } = await import('../lib/project-resources');
  const skillsOf = (side: CompiledVersion) => {
    const found = writtenScope(parsedManifest(side) ?? {})?.skills ?? [];
    return new Map(found.map((skill) => [`${skillId(skill)} ${openedPath(skill.path)}`, skill]));
  };
  const now = skillsOf(after);
  const skills = [...skillsOf(before)]
    .filter(([key]) => !now.has(key))
    .map(([, skill]): Redeclared => {
      const path = openedPath(skill.path) ?? skill.path;
      return { what: 'skill', starts: false, path, need: 'write', trees: [skillTreePath(skillId(skill)), levelTreePath(path, root)] };
    });
  // The files each side's compile resolved: what `imports:` (the root's, and each imported file's own) activates.
  const imported = (side: CompiledVersion) => new Set((side.manifest?.imports?.files ?? []).slice(1).map((file) => file.path));
  // An agent's own file asks manage as that agent ({@link agents} above); any other file of `agents/` is a file as any.
  const ownFiles = (side: CompiledVersion, names: ReadonlySet<string>) => new Set([...names].map((name) => fileOf(side, name)));
  const resources = (from: ReadonlySet<string>, to: ReadonlySet<string>, side: CompiledVersion, starts: boolean): Redeclared[] => {
    const agentFiles = ownFiles(side, side === before ? own.before : own.after);
    return [...from].filter((path) => !to.has(path) && !agentFiles.has(path)).map((path) => ({ what: 'resource', starts, path, need: 'write', trees: [levelTreePath(path, root)] }));
  };
  const [importedBefore, importedAfter] = [imported(before), imported(after)];
  // An agent declared outside its own file (`team.yaml` before the split, `agents/team.yaml` under another name, the
  // root) at one side and nowhere at the other: whether its file leaves `imports:` or the edit takes the declaration
  // out of it in place, the agent goes (or comes), which asks manage on the agent (AD13).
  const elsewhere = (side: CompiledVersion, theirs: ReadonlySet<string>, starts: boolean): Redeclared[] =>
    [...(side === before ? misplacedBefore : misplacedAgents(side, root)).keys()]
      .filter((name) => !theirs.has(name))
      .map((name) => ({ what: 'agent', starts, path: agentFilePath(root, name), need: 'manage', trees: [agentTreePath(name)], outsideOwnFile: outsideOwnFile(name) }));
  return [
    ...agents(own.before, own.after, before, after, false),
    ...agents(own.after, own.before, after, before, true),
    ...elsewhere(before, declaredAfter, false),
    ...elsewhere(after, declaredBefore, true),
    ...skills,
    ...resources(importedBefore, importedAfter, before, false),
    ...resources(importedAfter, importedBefore, after, true),
    ...(await uncompiledBaseDrops(before, after, root, planned, baseFiles)),
  ];
}

/** The agents folder as one {@link Redeclared} entry: what a base that does not compile cannot name agent by agent ({@link uncompiledBaseDrops}). */
function agentsFolderEntry(root: string): Redeclared[] {
  const path = configTreeSource(CONFIG_TREE.agents, root);
  return path === null ? [] : [{ what: 'agent', starts: false, path, need: 'manage', trees: [CONFIG_TREE.agents], outsideOwnFile: true }];
}

/** The paths of the files of the version a change is made on ({@link uncompiledBaseDrops}), read on first use. */
type BaseFiles = () => Promise<string[]>;

/**
 * Fails closed (AD91, AD73): a base that does not compile names no imported
 * file (`compileFromReader` answers its root alone), so {@link redeclared}
 * cannot tell what a change drops: a root `imports:` edit, an `imports:` edit
 * in an imported file, or an agent taken out of a file in place. So a change
 * that writes or removes a YAML file there stops declaring, as far as anyone
 * can tell, every agent and each YAML file of the base (`baseFiles`) that the
 * change's compile does not import: manage at the agents folder (which
 * refuses a writer IAM closes any agent to, {@link unseenDeclaration}),
 * write at each such file, and AD37 manage where another principal holds a
 * grant at or below one. The change itself must compile to save, so its
 * side is always known.
 */
async function uncompiledBaseDrops(before: CompiledVersion, after: CompiledVersion, root: string, planned: PlannedChange, baseFiles: BaseFiles): Promise<Redeclared[]> {
  const yaml = (path: string) => /\.ya?ml$/i.test(path);
  if (before.valid || ![...planned.files.map((f) => f.path), ...planned.removes].some(yaml)) return [];
  const agentsFolder = configTreeSource(CONFIG_TREE.agents, root);
  const kept = new Set([root, ...(after.manifest?.imports?.files ?? []).map((file) => file.path)]);
  const inAgents = (path: string) => agentsFolder !== null && path.startsWith(`${agentsFolder}/`);
  const dropped = (await baseFiles()).filter((path) => yaml(path) && !kept.has(path) && !inAgents(path));
  return [...agentsFolderEntry(root), ...dropped.map((path): Redeclared => ({ what: 'resource', starts: false, path, need: 'write', trees: [levelTreePath(path, root)] }))];
}

/** `needs` with what each of `moved` needs at its file: a path the change writes too takes the higher need. */
function withRedeclared(needs: WriteNeed[], moved: readonly Redeclared[]): WriteNeed[] {
  const out = [...needs];
  for (const { path, need } of moved) {
    const at = out.findIndex((n) => n.path === path);
    if (at < 0) out.push({ path, need, declares: true });
    else if (need === 'manage' && out[at]!.need === 'write') out[at] = { ...out[at]!, need, declares: true };
  }
  return out;
}

/**
 * AD73: 403 `config_level_insufficient` when the change starts or stops
 * declaring an agent or a skill the writer does not read, or null. Never a
 * person's suggestion, and it does not name it: the change names the import
 * or the registry, not what nobody shared with its author.
 */
async function unseenDeclaration(input: AccessInput, root: string, moved: readonly Redeclared[], allowed: (action: string) => Promise<boolean>): Promise<ConfigChangeRefused | null> {
  const own = new Set(changedPaths(input.planned));
  // A path the change names takes the write decision, except the own file of an agent the base declares elsewhere.
  const left = moved.filter(({ path, outsideOwnFile }) => !own.has(path) || outsideOwnFile === true);
  if (left.length === 0) return null;
  const trees = left.flatMap(({ trees }) => trees);
  // The agents folder stands for agents a base that does not compile cannot name ({@link agentsFolderEntry}). IAM
  // closes agents one by one, never the folder: any agent closed to the writer refuses, and an agent's own grants
  // decide which agents it reads, so an agent principal never passes it.
  const folderClosed =
    trees.includes(CONFIG_TREE.agents) && (input.principal.kind === 'agent' || !(await objectRuleFor(input.actor, input.project.projectId, 'agent')).everyUsable);
  const unread = folderClosed ? { tree: CONFIG_TREE.agents } : await unreadOf(input, root, trees, allowed);
  if (!unread) return null;
  const { what, starts } = left.find(({ trees }) => trees.includes(unread.tree))!;
  const act = what === 'agent' ? 'declaring an agent' : what === 'skill' ? 'declaring a skill' : 'importing a file';
  return refused(403, 'config_level_insufficient', `This change ${starts ? 'starts' : 'stops'} ${act} that is not shared with its author, and leaves its files. Ask an admin to make it.`, {
    action: PROJECT_ACTIONS.PROJECT_FILE_READ,
  });
}

/** The first of `trees` the writer does not read (`unreadTree`: its rule there, its config grants, IAM's skill and agent rules), or null. */
function unreadOf(input: Pick<AccessInput, 'actor' | 'project' | 'principal'>, root: string, trees: readonly string[], allowed: (action: string) => Promise<boolean>, closed = treeClosedFor(input.actor, input.project.projectId)) {
  const { kind, grants, seeded, keyScopes, general } = input.principal;
  return unreadTree(trees, {
    kind,
    root,
    grants,
    ...(seeded ? { seeded } : {}),
    ...(general ? { general } : {}),
    keyScopes: keyScopes ?? null,
    may: allowed,
    closed,
  });
}

/**
 * Whether the writer reads config path `path` ({@link unreadOf}): its own tree
 * path, and the one it takes its level at (an agent's prompt: its agent file).
 * IAM is asked each action once, and its skill and agent rules once.
 */
function readsPath(input: Pick<AccessInput, 'actor' | 'project' | 'principal'>, root: string): (path: string) => Promise<boolean> {
  const { actor, project } = input;
  const verdicts = new Map<string, Promise<boolean>>();
  const allowed = (action: string) => {
    if (!verdicts.has(action)) verdicts.set(action, authorize(actor, action, { type: 'project', id: project.projectId }).then((verdict) => verdict.allowed));
    return verdicts.get(action)!;
  };
  const closed = treeClosedFor(actor, project.projectId);
  return async (path) => (await unreadOf(input, root, [treePath(path, root), levelTreePath(path, root)], allowed, closed)) === null;
}

/**
 * Decision AD39 (Drive-style Access Plan A7.5, A8.3): 403
 * `skill_not_readable` for the first skill, prompt file, tool, extension or
 * command the change gives an agent ({@link readsGiven}: by the merged
 * manifest at each side, so an agent file, the root manifest and an imported
 * file count alike) that the writer does not read ({@link unreadOf}), naming
 * it, the agent and the level; null when it reads each. A file closed with the
 * skill or the agent that declares it is named itself, never its owner. Reads
 * nothing when the change
 * gives none; else IAM's answers for the write action of each path and
 * `project.file.read` (`allowed`, asked once each) and IAM's rules, once.
 */
async function readRefusal(input: AccessInput, root: string, allowed: (action: string) => Promise<boolean>): Promise<ConfigChangeRefused | null> {
  const added = await readsGiven(input.before, input.after, input.planned, root);
  if (added.length === 0) return null;
  const unread = await unreadOf(input, root, added.map((a) => a.tree), allowed);
  if (!unread) return null;
  const { agent, what, name, given: named = unread.tree } = added.find((a) => a.tree === unread.tree)!;
  const given =
    agent === '*'
      ? ' The skills the change gives its agents are not known: its manifest does not read.'
      : name === '*'
        ? ` The change gives agent "${agent}" every skill, those registered later too.`
        : what === 'skill'
          ? ` The change adds skill "${name}" to agent "${agent}".`
          : what === 'prompt'
            ? ` The change makes it the prompt of agent "${agent}".`
            : ` The change gives it to agent "${agent}" as ${what} "${name}".`;
  return refused(403, SKILL_NOT_READABLE, `Saving this change needs read on ${named}. Its author has ${levelWords(unread.level)} there.${given}`, {
    action: PROJECT_ACTIONS.PROJECT_FILE_READ,
  });
}

/** The root manifest's path, from the compiled sides, else the project's, else `kortix.yaml`. */
export function rootOf(before: CompiledVersion, after: CompiledVersion, manifestPath: string | null): string {
  return after.manifest?.path ?? before.manifest?.path ?? manifestPath ?? 'kortix.yaml';
}

/** The agents declared in their own files at each side (origin-aware check 3, `path_access` on). */
function ownFileOf(before: CompiledVersion, after: CompiledVersion, root: string) {
  return {
    before: ownFileAgents(before.manifest?.imports?.origins.agents, root),
    after: ownFileAgents(after.manifest?.imports?.origins.agents, root),
  };
}

/**
 * Flag on (AD29): the files that take section rights only ({@link
 * sectionFiles}), less each the change writes or removes with bytes outside
 * the sections it changes (`bytesOutsideSectionsChanged`: a comment, a quote
 * or the formatting of an unchanged section), or whose text at the base was
 * never read (over the size bound): those also take their path level, write
 * on `/Config` (`project.file.write`, or a config grant). So does each one at
 * level none for `sender`, the principal that sent the text itself
 * ({@link ApplyConfigChangeOptions.callerText}).
 */
function sectionOnlyFiles(
  before: CompiledVersion,
  after: CompiledVersion,
  root: string,
  planned: PlannedChange,
  atBase: Map<string, FileState | null>,
  sender: Parameters<typeof opensNothing>[1] | null = null,
): Set<string> {
  const sections = sectionFiles(before, after, root, planned, atBase);
  if (sender) for (const path of sections) if (opensNothing(path, sender)) sections.delete(path);
  const outside = (path: string, next: string | null) => {
    const state = atBase.get(path) ?? null;
    return (state !== null && state[0] === null) || bytesOutsideSectionsChanged(state?.[0] ?? null, next);
  };
  for (const f of planned.files) if (sections.has(f.path) && outside(f.path, f.content)) sections.delete(f.path);
  for (const path of planned.removes) if (sections.has(path) && outside(path, null)) sections.delete(path);
  return sections;
}

/**
 * Flag on: 422 `config_agent_file_invalid` when a written agent file
 * (`/Config/agents/<n>.yaml`) does not declare exactly agent `<n>`, after the change
 * or at the base (`agentFileDeclarationIssue`): the level of an agent file is
 * keyed on its name, so such a file would let a writer of one agent change
 * another. A held change's merge refuses it the same way.
 */
export function agentFileRefusal(planned: PlannedChange, atBase: Map<string, FileState | null>, root: string): ConfigChangeRefused | null {
  const sides: Array<[string, string | null]> = [
    ...planned.files.map((f): [string, string | null] => [f.path, f.content]),
    ...[...planned.files.map((f) => f.path), ...planned.removes].map((path): [string, string | null] => [path, atBase.get(path)?.[0] ?? null]),
  ];
  for (const [path, text] of sides) {
    const issue = agentFileDeclarationIssue(treePath(path, root), text);
    if (issue) return refused(422, 'config_agent_file_invalid', `${issue} Nothing was saved.`, { paths: [path] });
  }
  return null;
}

/** The agents a side declares outside their own file, each with the file it is in. */
function misplacedAgents(side: CompiledVersion, root: string): Map<string, string> {
  const agents = parsedManifest(side)?.agents;
  const names = agents && typeof agents === 'object' && !Array.isArray(agents) ? Object.keys(agents) : [];
  const origins = side.manifest?.imports?.origins.agents ?? {};
  const own = ownFileAgents(origins, root);
  return new Map(names.filter((name) => !own.has(name)).map((name) => [name, Object.hasOwn(origins, name) ? origins[name]! : root]));
}

/**
 * Flag on (AD14, AD67): 422 `config_agent_file_invalid` when the change
 * declares an agent anywhere but in its own file (the root manifest, another
 * imported file). Who reads, changes and deletes an agent is who has access
 * to `/Config/agents/<name>.yaml`: a block elsewhere would take the level of a file
 * it is not in. Turning the flag on moved every agent into its file
 * (`splitAgentsForPathAccess`), so none is there before such a change; a
 * config that holds one already is not refused for it.
 */
function misplacedAgentRefusal(before: CompiledVersion, after: CompiledVersion, root: string): MisplacedRefusal | null {
  const was = misplacedAgents(before, root);
  for (const [name, file] of misplacedAgents(after, root)) {
    if (was.get(name) === file) continue;
    return {
      file,
      refusal: refused(422, 'config_agent_file_invalid', `Agent "${name}" is declared in ${file}. Each agent has its own file: declare it in ${agentFilePath(root, name)}. Nothing was saved.`, { paths: [file] }),
      unseen: refused(422, 'config_agent_file_invalid', 'This change declares an agent outside its own file, in a file that is not shared with you. Each agent has its own file. Nothing was saved.'),
    };
  }
  return null;
}

/** A misplaced-entry refusal ({@link misplacedAgentRefusal}, {@link misplacedResourceRefusal}): the file that declares the entry, the refusal that names it, and the one that names nothing. */
interface MisplacedRefusal {
  file: string;
  refusal: ConfigChangeRefused;
  unseen: ConfigChangeRefused;
}

/** Whether the writer may see config path `path` named: a path its change names, or one it reads ({@link readsPath}). */
function shownTo(named: PathTest, reads: (path: string) => Promise<boolean>): (path: string) => Promise<boolean> {
  return async (path) => named(path) || (await reads(path));
}

/**
 * Flag on: the first misplaced agent or resource of the change (AD67, AD91),
 * as `shown` lets the writer see it (AD61, as {@link issuesSeen} does for an
 * issue): the declaring file, the entry and its own file are named only when
 * the writer named or reads that file; otherwise a 422 of the same code that
 * names nothing. `shown` null (no person decides): named.
 */
export async function misplacedRefusalSeen(before: CompiledVersion, after: CompiledVersion, root: string, shown: ((path: string) => Promise<boolean>) | null): Promise<ConfigChangeRefused | null> {
  const found = misplacedAgentRefusal(before, after, root) ?? misplacedResourceRefusal(before, after, root);
  if (!found) return null;
  return !shown || (await shown(found.file)) ? found.refusal : found.unseen;
}

/** The code of a change that declares a connector, trigger, app, environment, tool, command or extension outside its own file (AD91). */
export const CONFIG_RESOURCE_FILE_INVALID_CODE = 'config_resource_file_invalid';

/**
 * The entries a side declares outside their own file (AD91), each keyed
 * `<collection> <id>`, with the file it is in and the file it belongs in. The
 * id is the slug trimmed, as the validator and the runtime read it. An entry
 * whose name cannot be a file name is not listed: the manifest validator
 * names it.
 */
function misplacedResources(side: CompiledVersion, root: string): Map<string, { key: ResourceCollection; id: string; file: string; own: string }> {
  const out = new Map<string, { key: ResourceCollection; id: string; file: string; own: string }>();
  const raw = parsedManifest(side);
  if (!raw) return out;
  const origins = side.manifest?.imports?.origins;
  for (const key of RESOURCE_COLLECTIONS) {
    for (const slug of entryIds(raw, key)) {
      // The validator and the runtime trim a slug, so the gate does too: `" side-cron "` is trigger side-cron. Origins keep the text.
      const id = slug.trim();
      if (!isResourceFileStem(id)) continue;
      const file = origins && Object.hasOwn(origins[key], slug) ? origins[key][slug]! : root;
      if (isOwnResourceFile(root, key, id, file)) continue;
      out.set(`${key} ${id}`, { key, id, file, own: resourceFilePath(root, key, id) });
    }
  }
  return out;
}

/**
 * Flag on (AD91, the generalization of AD67): 422
 * `config_resource_file_invalid` when the change declares a connector,
 * trigger, app, environment, tool, command or extension anywhere but in its
 * own file (`connectors/<slug>/connector.yaml`, `triggers/<slug>.yaml`, …:
 * manifest-schema `resourceFilePath`), with `paths` (the file that declares
 * it) and `belongs_in` (its own file). A config that still holds one where it
 * held it at the base (a workspace switched before AD91, until its re-split)
 * is not refused for it. An agent keeps its own code
 * (`config_agent_file_invalid`, {@link misplacedAgentRefusal}).
 */
function misplacedResourceRefusal(before: CompiledVersion, after: CompiledVersion, root: string): MisplacedRefusal | null {
  const was = misplacedResources(before, root);
  for (const [entry, { key, id, file, own }] of misplacedResources(after, root)) {
    if (was.get(entry)?.file === file) continue;
    const noun = RESOURCE_NOUNS[key];
    return {
      file,
      refusal: refused(422, CONFIG_RESOURCE_FILE_INVALID_CODE, `${noun} "${id}" is declared in ${file}. Each ${noun.toLowerCase()} has its own file: declare it in ${own}. Nothing was saved.`, {
        paths: [file],
        belongs_in: own,
      }),
      unseen: refused(422, CONFIG_RESOURCE_FILE_INVALID_CODE, 'This change declares a connector, trigger or other resource outside its own file, in a file that is not shared with you. Each has its own file. Nothing was saved.'),
    };
  }
  return null;
}

/**
 * Flag on: what accepting the change asks (AD17), whoever wrote it, for a
 * person's suggestion to store: each changed path that takes its level and
 * the level it needs ({@link writeNeeds}, {@link redeclared}), the section actions
 * ({@link sectionActionsOf}, origin-aware), and the agents and skills whose
 * files it writes by the config at both sides, and the agent of each agent
 * file it writes (`resourcesWritten`, as PR5's read scope hides them). A side
 * whose config cannot decide them names every agent and skill (`*`). AD39:
 * the skill folders and files it gives an agent (`reads`, {@link readsGiven}).
 */
async function suggestionRequirements(
  before: CompiledVersion,
  after: CompiledVersion,
  planned: PlannedChange,
  atBase: Map<string, FileState | null>,
  manifestPath: string | null,
  baseFiles: BaseFiles,
): Promise<SuggestionRequirements> {
  const root = rootOf(before, after, manifestPath);
  const sections = sectionOnlyFiles(before, after, root, planned, atBase);
  const moved = await redeclared(before, after, root, planned, baseFiles);
  const paths = withRedeclared(writeNeeds(planned, sections, root, atBase), moved)
    .filter((n) => !sections.has(n.path))
    .map((n) => ({ tree: treePath(n.path, root), need: n.need }));
  const actions = sectionActionsOf(before, after, grantsOf(before), grantsOf(after), ownFileOf(before, after, root));
  const [{ resourcesWritten }, declared] = await Promise.all([import('../lib/project-resources'), declaredBySides(before, after)]);
  const resources = declared ? resourcesWritten(declared, [...changedPaths(planned), ...moved.map(({ path }) => path)], root) : { agents: ['*'], skills: ['*'] };
  // AD39: read on each skill and file the change gives an agent.
  const reads = (await readsGiven(before, after, planned, root)).map((a) => a.tree);
  // Joined onto none: each tree path once, at the most its changes need.
  return joinRequirements({ paths: [], actions: [], agents: [], skills: [] }, { paths, actions, ...resources, ...(reads.length > 0 ? { reads } : {}) });
}

/**
 * Flag on (AD29): the files that take section rights only: the manifest root
 * at either side, a file imported at both sides that is no agent file
 * (`/Config/agents/<n>.yaml`), and a resource's own file (AD91, {@link
 * ownResourceFiles}) the change creates or removes WITH its entry: one the
 * base imports and the change removes while the entry goes, or one the
 * change writes where the base holds no file while the entry is new. A file
 * the base holds at that path and does not import, and a file that moves an
 * entry that stays (`triggers/<slug>.yaml` renamed to `.yml`), takes its
 * path right, as any other file does: section rights never overwrite or
 * move it. A side that does not parse declares every entry (fails closed).
 * An agent file takes its level (T4).
 */
function sectionFiles(before: CompiledVersion, after: CompiledVersion, root: string, planned: PlannedChange, atBase: Map<string, FileState | null>): Set<string> {
  const files = manifestFiles(before, after);
  const removed = new Set(planned.removes);
  const written = new Set(planned.files.map((f) => f.path));
  const declares = (side: CompiledVersion) => {
    const raw = parsedManifest(side);
    return ({ key, id }: OwnResourceFile) => raw === null || entryIds(raw, key).some((slug) => slug.trim() === id);
  };
  const [had, has] = [declares(before), declares(after)];
  for (const own of ownResourceFiles(before, root)) if (removed.has(own.path) && !has(own)) files.add(own.path);
  for (const own of ownResourceFiles(after, root)) if (written.has(own.path) && (atBase.get(own.path) ?? null) === null && !had(own)) files.add(own.path);
  for (const path of [...files]) if (agentOfTree(treePath(path, root)) !== null) files.delete(path);
  return files;
}

/** A resource's own file ({@link ownResourceFiles}): its path, and the one entry it declares. */
interface OwnResourceFile {
  path: string;
  key: ResourceCollection;
  id: string;
}

/**
 * Decision AD91: the own files of resources a side imports
 * (`connectors/<slug>/connector.yaml`, `triggers/<slug>.yaml`, …: manifest-schema
 * `resourceFilePath`), each declaring its one entry and no other key. A change
 * that creates or removes one takes section rights there (AD29), as the same
 * entry in `kortix.yaml` did: creating a trigger asks `project.trigger.create`,
 * not write on `/Config/triggers`. Nobody gains or loses a write.
 */
function ownResourceFiles(side: CompiledVersion, root: string): OwnResourceFile[] {
  const out: OwnResourceFile[] = [];
  for (const file of side.manifest?.imports?.files.slice(1) ?? []) {
    const keys = Object.keys(file.raw);
    const key = keys.length === 1 ? (RESOURCE_COLLECTIONS as readonly string[]).find((k): k is ResourceCollection => k === keys[0]) : undefined;
    if (!key) continue;
    const ids = entryIds(file.raw, key).map((slug) => slug.trim());
    if (ids.length === 1 && isOwnResourceFile(root, key, ids[0]!, file.path)) out.push({ path: file.path, key, id: ids[0]! });
  }
  return out;
}

/**
 * The paths of a change and the level each needs, in its order (written,
 * then removed): a section file write; any other path the paths its write or
 * remove needs (`configWriteTargets`) at write, and a written or removed
 * agent file manage when the permission lines of an agent it declares change
 * (AD13; its own text at the base against the change's, compared per agent;
 * a file never read fails closed). A new agent file needs manage (decision
 * AD44: with write, creating an agent is a suggestion a manager accepts). The skills list is no permission line
 * (M4): write changes it, and a skill it adds asks read on that skill
 * (AD39, {@link readRefusal}).
 */
function writeNeeds(planned: PlannedChange, sections: Set<string>, root: string, atBase: Map<string, FileState | null>): WriteNeed[] {
  const needs: WriteNeed[] = [];
  const add = (path: string, op: 'write' | 'remove', next: string | null) => {
    if (sections.has(path)) {
      needs.push({ path, need: 'write' });
      return;
    }
    for (const target of configWriteTargets(path, op, root)) {
      const agentFile = target === path && agentOfTree(treePath(path, root)) !== null;
      const state = atBase.get(path) ?? null;
      const lines = agentFile && (state !== null && state[0] === null ? true : agentPermissionLinesChanged(state?.[0] ?? null, next));
      needs.push({ path: target, need: lines ? 'manage' : 'write' });
    }
  };
  for (const f of planned.files) add(f.path, 'write', f.content);
  for (const path of planned.removes) add(path, 'remove', null);
  return needs;
}

/**
 * The own agent of an activated agent session with no agent grant: the agent
 * its service account is the identity of, when that account is this
 * project's active identity of it (two reads, only when the change writes an
 * agent file). Null otherwise: every agent file is another agent's.
 */
async function sessionOwnAgent(project: ConfigStoreProject, credential: Actor['credential']): Promise<string | null> {
  if (credential.kind !== 'agent_session' || !('accountId' in project)) return null;
  const { activeAgentServiceAccountId, getServiceAccount } = await import('../../repositories/service-accounts');
  const account = await getServiceAccount(project.accountId, credential.serviceAccountId);
  if (!account?.agentName) return null;
  const own = await activeAgentServiceAccountId({ accountId: project.accountId, projectId: project.projectId, agentName: account.agentName });
  return own === credential.serviceAccountId ? account.agentName : null;
}

/** Whether an agent may automerge (`agentMayAutomerge`): its live rule writes only then (T3). A bare git project reads its row. */
async function agentAutomerges(project: ConfigStoreProject, actor: Actor, agentGrant: AgentGrant | null): Promise<boolean> {
  const [{ agentMayAutomerge }, row] = await Promise.all([
    import('../change-request-automerge'),
    'metadata' in project ? Promise.resolve(project) : import('../lib/project-access').then(({ loadProjectRow }) => loadProjectRow(project.projectId)),
  ]);
  return row ? agentMayAutomerge(row, { actor, agentGrant }) : false;
}

/**
 * AD20 with AD28: for each other agent whose file the change writes at write
 * or above, whether the writing agent holds at least it (`agentHoldsAgent`):
 * its grant at the version the save lands on (`before`), and its config
 * grants (only read when the project has an agent grant).
 */
async function agentsHeld(
  input: AccessInput,
  facts: WriteLevelFacts,
  writer: AgentGrant,
  grantsBefore: ReturnType<typeof grantsOf>,
  needs: readonly WriteNeed[],
  asked: (action: string) => Promise<void>,
): Promise<(name: string) => boolean> {
  const targets = new Set<string>();
  for (const { path } of needs) {
    // An agent's prompt is its agent's (`levelTreePath`), and so is a file an agent names as its `prompt_file`:
    // writing another agent's prompt asks AD20 too.
    const tree = levelTreePath(path, facts.root);
    if (!pathLevelAtLeast(treeLevel(tree, facts), 'write')) continue;
    for (const name of fileAgents(path, tree, facts)) if (name !== facts.agent) targets.add(name);
  }
  const held = new Map<string, boolean>();
  if (targets.size === 0) return () => true;
  const agentGrants = (input.principal.projectGrants ?? []).filter((g) => g.principalType === 'agent');
  const { activeAgentServiceAccountId } = await import('../../repositories/service-accounts');
  const writerMayPerform = async (action: string) => (await input.ask(action)).allowed;
  for (const name of targets) {
    const accountId = 'accountId' in input.project ? input.project.accountId : null;
    const serviceAccount = agentGrants.length && accountId ? await activeAgentServiceAccountId({ accountId, projectId: input.project.projectId, agentName: name }) : null;
    const configGrants = serviceAccount ? agentGrants.filter((g) => g.principalId === serviceAccount) : [];
    // The writer's level on each of those paths asks IAM the path's write action (`facts.may` reads these verdicts).
    for (const g of configGrants) await asked(treeWriteAction(g.path, facts.root));
    held.set(
      name,
      await agentHoldsAgent({
        writer,
        writerMayPerform,
        target: { name, grant: grantsBefore.get(name), configGrants },
        writerLevel: (tree) => treeLevel(tree, facts),
      }),
    );
  }
  return (name) => held.get(name) ?? true;
}

/**
 * AD37 ({@link REMOVAL_OF_SHARED_NEEDS_MANAGE}): `needs` with manage at each
 * tree path the change clears (`clearedTreePaths`: a removed file, a folder
 * whose last file goes) that holds a config grant of a principal other than
 * the remover, on it or below it (G1: a folder's grants go with its last
 * file, so the folder asks manage, not the file), or a stored general
 * access row there ({@link GENERAL_ROW_REMOVAL_NEEDS_MANAGE}). A removed
 * agent's own grants go with it and count for no one. A person or a service account
 * that is a workspace owner or admin removes it at write, as they share at
 * write (AD18). Reads the project's config grants (the principal's load holds
 * them) only when the change removes a path; reads a path of the version
 * only where another principal's grant sits at or below it.
 */
async function sharedRemovalNeeds(input: AccessInput, needs: WriteNeed[], root: string, dropped: readonly string[] = []): Promise<WriteNeed[]> {
  const { actor, planned, project } = input;
  if (!REMOVAL_OF_SHARED_NEEDS_MANAGE || (planned.removes.length === 0 && dropped.length === 0)) return needs;
  const all = input.principal.projectGrants ?? (await listConfigGrants(project.projectId));
  const me = actingPrincipal(actor);
  const others = all.filter((g) => !(g.principalId === me.id && (g.principalType === 'user' ? me.type === 'user' : g.principalType === 'agent' && me.type === 'service_account')));
  const general = GENERAL_ROW_REMOVAL_NEEDS_MANAGE ? (input.principal.projectGeneral ?? []) : [];
  const generalAt = (tree: string) => general.some((r) => pathWithinFolder(r.path, tree));
  if (others.length === 0 && general.length === 0) return needs;
  // A removed agent's own grants name the agent removed (its service account, looked up only where an agent grant sits).
  const ownAccounts = new Map<string, string | null>();
  const accountOf = async (name: string) => {
    if (!ownAccounts.has(name)) {
      const { activeAgentServiceAccountId } = await import('../../repositories/service-accounts');
      ownAccounts.set(name, 'accountId' in project ? await activeAgentServiceAccountId({ accountId: project.accountId, projectId: project.projectId, agentName: name }) : null);
    }
    return ownAccounts.get(name)!;
  };
  const sharedAt = new Map<string, boolean>();
  for (const path of planned.removes) {
    const tree = ownLevelTreePath(path, root);
    if (tree === null || sharedAt.has(tree)) continue;
    const at = others.filter((g) => pathWithinFolder(g.path, tree));
    const agent = agentOfTree(tree);
    const own = agent !== null && at.some((g) => g.principalType === 'agent') ? await accountOf(agent) : null;
    sharedAt.set(tree, at.some((g) => !(g.principalType === 'agent' && own !== null && g.principalId === own)) || generalAt(tree));
  }
  const carries = (tree: string) => sharedAt.get(tree) ?? (others.some((g) => pathWithinFolder(g.path, tree)) || generalAt(tree));
  const cleared = await clearedTreePaths({ removed: planned.removes, root, exists: input.remains }, carries);
  // AD91: a resource file an `imports:` edit drops ({@link redeclared}) stays on the volume, but its entry goes: as a removal.
  for (const path of dropped) {
    const tree = ownLevelTreePath(path, root);
    if (tree !== null && !cleared.includes(tree) && carries(tree)) cleared.push(tree);
  }
  if (cleared.length === 0) return needs;
  if ((input.principal.kind === 'person' || input.principal.kind === 'service_account') && ['owner', 'admin'].includes((await workspaceRoleFor(actor, project.projectId)) ?? '')) {
    return needs;
  }
  const out = [...needs];
  for (const tree of cleared) {
    // The removed path the tree path stands for, else its config path: each takes the tree path's level (`levelTreePath`).
    const path = planned.removes.find((p) => ownLevelTreePath(p, root) === tree) ?? dropped.find((p) => ownLevelTreePath(p, root) === tree) ?? configTreeSource(tree, root);
    if (path === null) continue;
    const at = out.findIndex((n) => n.path === path);
    if (at < 0) out.push({ path, need: 'manage', shared: true });
    else if (out[at]!.need === 'write') out[at] = { ...out[at]!, need: 'manage', shared: true };
  }
  return out;
}

/** The agents whose `prompt_file` names a path, in the manifest of any of `versions` ({@link promptFileAgents}). */
function promptOwnersOf(...versions: CompiledVersion[]): (path: string) => readonly string[] {
  const owners = new Map<string, Set<string>>();
  for (const version of versions) {
    const text = version.manifest?.content;
    if (!text?.trim()) continue;
    let raw: unknown;
    try {
      raw = parseManifestText(text);
    } catch {
      // A manifest that does not read names no prompt file; its compile refuses the change elsewhere.
      continue;
    }
    if (!raw || typeof raw !== 'object') continue;
    for (const [file, names] of promptFileAgents(raw as Record<string, unknown>)) owners.set(file, new Set([...(owners.get(file) ?? []), ...names]));
  }
  return (path) => [...(owners.get(path) ?? [])];
}

/**
 * The code of a level refusal whose need is manage only because the change
 * removes what another person, team or agent holds a grant on (AD37,
 * `sharedRemovalNeeds`): its own code, so a host tells it from the plain
 * level refusal. Held for a person like any level refusal: the held change's
 * reason.
 */
export const REMOVAL_NEEDS_MANAGE = 'removal_needs_manage';

/**
 * A level as a held reason names it: `none` reads "no access". The sentence names the change's author in the third
 * person: it is the change request's stored reason (`heldReasonText`), which the reviewer reads as well as the author.
 */
function levelWords(level: string): string {
  return level === 'none' ? 'no access' : level;
}

/**
 * 403 `config_level_insufficient` (or {@link REMOVAL_NEEDS_MANAGE} for AD37): the first path below its need, the level
 * it needs and the level the writer has, and why.
 */
function levelRefusal(short: WriteShortfall, facts: WriteLevelFacts, section: boolean, needs: readonly WriteNeed[], manifest: ReadonlySet<string>): ConfigChangeRefused {
  // The tree path the level was asked at (`writeLevel`): an agent's prompt at its agent file.
  const at = levelTreePath(short.path, facts.root);
  // The agent the path belongs to: the one the writer does not hold first (a `prompt_file` may name several).
  const target = fileAgents(short.path, at, facts).find((name) => name !== facts.agent && !facts.holds(name)) ?? agentOfTree(at);
  // A manifest file that takes its path level: its bytes change outside the sections the change changes (AD29).
  const outside = !section && target === null && manifest.has(short.path);
  const declares = needs.some((n) => n.path === short.path && n.declares);
  const lines = needs.some((n) => n.path === short.path && n.need === 'manage' && !n.shared);
  const agent = targetWords(target, at, facts);
  const why =
    facts.kind === 'borrowed' && facts.othersReach
      ? ' Another person reaches this session, so it saves nothing directly: its changes are suggestions.'
      : facts.kind === 'borrowed'
      ? ' This session acts as the person who started it, at their level here (AD85).'
      : facts.ungoverned && target !== null && target !== facts.agent
        ? ` This session has no agent grant, so it holds no grant of ${agent}.`
        : facts.kind === 'agent' && !facts.seeded && !facts.automerge
        ? ' The agent may not apply config changes on its own.'
        : facts.kind === 'agent' && target !== null && target !== facts.agent && pathLevelAtLeast(treeLevel(at, facts), 'write')
          ? ` Agent "${facts.agent}" does not hold every grant of ${agent}.`
          : declares
            ? ' The change starts or stops declaring it.'
          : lines && short.need === 'manage'
            ? ` The change edits the permission lines of ${agent}.`
            : needs.some((n) => n.path === short.path && n.shared)
              ? ' The change removes what another person, team or agent holds a grant on, or what general access names: that needs manage there (AD37).'
            : outside
              ? ' The change edits the file outside the sections it changes (a comment, a quote or the formatting).'
              : '';
  const what = section ? `${short.tree} (its sections)` : short.tree;
  // AD37: `sharedRemovalNeeds` marks a need it raised to manage `shared`; a need of manage of its own (AD13) is not marked.
  const removal = short.need === 'manage' && needs.some((n) => n.path === short.path && n.shared);
  return refused(403, removal ? REMOVAL_NEEDS_MANAGE : 'config_level_insufficient', `Saving this change needs ${short.need} on ${what}. Its author has ${levelWords(short.level)} there.${why}`, {
    action: treeWriteAction(short.tree, facts.root),
    paths: [short.path],
  });
}

/**
 * How a {@link levelRefusal} sentence names agent `target`: `agent "<name>"`
 * when the path names it (the agent of the file the level was asked at), or
 * when the writer reads that agent's file at its level (`treeLevel`: a seeded
 * agent by its grants alone). Else "another agent that uses this file": a
 * prompt file two agents name must not tell a writer the name of an agent it
 * may not read (Drive-style Access Plan A4.7, owner decision M1).
 */
function targetWords(target: string | null, at: string, facts: WriteLevelFacts): string {
  const shown = target === null || target === agentOfTree(at) || pathLevelAtLeast(treeLevel(agentTreePath(target), facts), 'read');
  return shown ? `agent "${target}"` : 'another agent that uses this file';
}

/** The agent grants of one side: its manifest's; governed with the default session denied when it does not compile (an import that does not resolve). */
export function grantsOf(compiled: CompiledVersion) {
  const grants = grantsOfManifestText(compiled.manifest?.content ?? null);
  return compiled.valid ? grants : unreadManifestGrants(grants);
}

/**
 * The lines each written file adds over its text at `base`, each file
 * scanned on its own (`scanFilePatches`: no path is written into a patch). A
 * remove adds nothing. The diffs share one time budget.
 */
function scanChange(planned: PlannedChange, atBase: Map<string, FileState | null>): SecretScan {
  const deadline = performance.now() + SCAN_DIFF_BUDGET_MS;
  return scanFilePatches(planned.files.map((f) => ({ path: f.path, lines: addedLines(atBase.get(f.path)?.[0] ?? '', f.content, deadline - performance.now()) })));
}

/** The `-U0` hunks of one file (each `@@` header and its lines), as `scanFilePatches` reads them. With no time left, or a diff over it, every line of the new text counts as added. */
export function addedLines(before: string, after: string, timeoutMs: number): string[] {
  const diff = timeoutMs >= 1 ? structuredPatch('a', 'b', before, after, '', '', { context: 0, timeout: Math.floor(timeoutMs) }) : undefined;
  const lines = after.split('\n');
  const hunks = diff?.hunks ?? [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines: lines.map((line) => `+${line}`) }];
  return hunks.flatMap((h) => [`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, ...h.lines]);
}

function secretRefusal(scan: SecretScan, actorIsPerson: boolean, allowSecrets: boolean): ConfigChangeRefused | null {
  if (scan.total === 0) return null;
  if (actorIsPerson && allowSecrets) return null;
  const where = scan.findings.slice(0, 5).map((f) => `${f.file}:${f.line} (${f.label})`).join(', ');
  const detail = { findings: scan.findings.map(({ file, line, rule, label }) => ({ file, line, rule, label })), findings_total: scan.total };
  if (allowSecrets) {
    return refused(403, 'config_secret_override_refused', `The change adds what looks like a secret: ${where}. Only a person saves past the secret check. Nothing was saved.`, detail);
  }
  return refused(
    422,
    'config_secret_detected',
    `The change adds what looks like a secret: ${where}. Store the value as a Kortix secret and read it from the environment. Nothing was saved.`,
    detail,
  );
}

/** The validator's verdict on a compiled version's manifest; null when it has none. */
function manifestVerdict(compiled: CompiledVersion) {
  const manifest = compiled.manifest;
  if (!manifest?.content.trim()) return null;
  return validateManifest(manifest.imports ? manifest.imports.raw : manifest.content);
}

/**
 * The issues of 422 `MANIFEST_INVALID`, when the tree the save makes does not
 * compile or its manifest does not validate; the merge's code and issues shape.
 * Null when it may be saved. An error a
 * file may keep but a save may not add (`newOnly`: a reserved agent name,
 * Drive-style Access Plan A7.8) refuses only when `before`, the version the
 * save is checked on, does not hold it too (`newManifestErrors`).
 */
export function invalidIssues(compiled: CompiledVersion, before: CompiledVersion): SavedIssue[] | null {
  if (!compiled.valid) {
    const issues = compiled.issues.flatMap((issue) => {
      if (issue.code === 'manifest_syntax' && compiled.manifest) return validateManifest(compiled.manifest.rootContent).issues;
      return [{ path: issue.code === 'manifest_import' ? 'imports' : issue.file, message: issue.message, severity: 'error' as const }];
    });
    return issues.length ? issues : [{ path: compiled.manifest?.path ?? 'kortix.yaml', message: 'The manifest does not read.', severity: 'error' }];
  }
  const verdict = manifestVerdict(compiled);
  if (!verdict || verdict.valid) return null;
  // The base is validated only when a `newOnly` error could be one it holds.
  const standing = verdict.issues.some((issue) => issue.newOnly && issue.severity === 'error') && before.valid ? (manifestVerdict(before)?.issues ?? null) : null;
  return newManifestErrors(verdict.issues, standing).length > 0 ? verdict.issues : null;
}

type SavedIssue = Partial<ManifestIssue> & { path: string; message: string };

/** What is left of every issue in the files closed to the writer. */
const CLOSED_ISSUES: SavedIssue = { path: 'config', message: 'With this change, a config file that is not shared with you would not validate. A workspace admin sees which file and why.', severity: 'error' };

/** The files an issue is in. An import error's text starts with its file, or names the two files or the cycle it is about. */
function filesOfIssue({ path, message }: SavedIssue, compiled: CompiledVersion, root: string): string[] {
  if (path === 'imports') {
    const both = / is declared in both (\S+) and (\S+) /.exec(message);
    if (both) return [both[1]!, both[2]!];
    if (message.startsWith('import cycle: ')) return message.slice('import cycle: '.length).split(' → ');
    return [/^([^\s:]+): /.exec(message)?.[1] ?? root];
  }
  const imports = compiled.manifest?.imports;
  const [, section = '', key, index] = /^(\w+)(?:\.([^.[]+)|\[(\d+)\])?/.exec(path) ?? [];
  const list = imports?.raw[section];
  const entry = index === undefined ? key : Array.isArray(list) ? (list[Number(index)] as { slug?: unknown } | null)?.slug : undefined;
  const origins = new Map(Object.entries((imports?.origins as Record<string, Record<string, string>> | undefined)?.[section] ?? {}));
  return [(typeof entry === 'string' ? origins.get(entry) : undefined) ?? root];
}

/**
 * `issues` as the writer may read them (`path_access` on, AD76): the validator
 * reads the merged document, so an issue can be in any imported file and quote
 * another. Kept: an issue in files the caller named or reads. The others
 * become one line that names nothing ({@link CLOSED_ISSUES}). While a file of
 * the manifest is closed to the writer, a kept message lists no names of other
 * files.
 */
async function issuesSeen(issues: SavedIssue[], compiled: CompiledVersion, root: string, named: PathTest, reads: (path: string) => Promise<boolean>): Promise<SavedIssue[]> {
  const inFiles = issues.map((issue) => filesOfIssue(issue, compiled, root));
  const shown = new Map<string, boolean>();
  for (const file of new Set(inFiles.flat())) shown.set(file, named(file) || (await reads(file)));
  let closed = !(await reads(root));
  for (const { path } of compiled.manifest?.imports?.files ?? []) closed ||= !(await reads(path));
  const kept = issues.filter((_issue, i) => inFiles[i]!.every((file) => shown.get(file)));
  const out = closed ? kept.map((issue) => ({ ...issue, message: withoutListedNames(issue.message) })) : kept;
  return kept.length < issues.length ? [...out, CLOSED_ISSUES] : out;
}

/** The after-save steps: the compile record, the path index, the steps that read the config. Each failure is logged; none undoes the save. The caller sends the notice after the grants (T36). */
export async function afterSave(
  cv: ConfigVolume,
  result: ConfigChangeApplied,
  record: CompileRecord,
  planned: PlannedChange,
  manifestPath: string | null,
  opts: ApplyConfigChangeOptions,
  /** Each changed path's state in the version the save landed on; null when that is not the change's base (unknown). */
  atBase: Map<string, FileState | null> | null,
): Promise<void> {
  const projectId = cv.projectId!;
  const version = result.version;
  const log = (step: string) => (err: unknown) =>
    logger.warn(`[config-change] ${step} after saving config version ${version.id} of project ${projectId} failed`, {
      error: failureNames(err),
      code: (err as { code?: unknown } | null)?.code ?? null,
    });
  await storeCompiledVersion(cv, version.id, record, { manifestPath, ...(opts.now ? { now: opts.now } : {}) }).catch(log('storing the compile record'));
  // A failed write here is filled by the next reconcile (`reconcileConfigHead`).
  // The writer's author and message replace what a fill recorded from Platinum first (production Platinum names neither).
  await recordVersionPaths(projectId, version.id, changedPaths(planned), version.author, version.message, new Date(version.created_at), { replaceAttribution: true }).catch(
    log('recording the path index'),
  );
  // The notice of the version (`notifyConfigVersionSaved`) follows the grants the save keeps in line, in the caller (T36).
  // What a merge's moved base runs that reads the config (P4.5): template prebuilds, pi package bundles, the connector reconcile.
  // Each file's text at the base and in the change: an agent file feeds the steps when its connector keys change (A1.6).
  const texts = (path: string) => {
    const state = atBase?.get(path);
    if (state === undefined) return undefined;
    return { before: state === null ? null : (state[0] ?? undefined), after: planned.files.find((f) => f.path === path)?.content ?? null };
  };
  void import('../lib/config-version-effects')
    .then(({ afterConfigVersionSaved }) => afterConfigVersionSaved(projectId, version.id, changedPaths(planned), texts))
    .catch(log('starting the after-version steps'));
}

/**
 * With `path_access` on, after a save: the config grants follow the change
 * (config-grant-upkeep.ts): the creator of a new agent file manages it, the
 * agent reads its own file (AD19), a seeded workspace seeds a new agent
 * read-only (AD27), and what the change removed or renamed takes its grants
 * along (T16). A failure is logged; the save stands.
 */
export async function keepGrantsAfterSave(
  cv: ConfigVolume,
  version: string,
  project: ConfigStoreProject,
  actor: Actor,
  opts: ApplyConfigChangeOptions,
  principal: NonNullable<ConfigPrincipalLoader>,
  access: PathAccessState,
  change: { planned: PlannedChange; atBase: Map<string, FileState | null>; before: CompiledVersion; compiled: CompiledVersion; manifestPath: string | null; keepsShares?: boolean },
): Promise<void> {
  if (!('accountId' in project)) return;
  const { planned, atBase, before, compiled } = change;
  const root = compiled.manifest?.path ?? before.manifest?.path ?? change.manifestPath ?? 'kortix.yaml';
  const grantsAfter = grantsOf(compiled);
  // Every agent the base declares, a disabled one too. Fail closed: a base that does not compile (its imports unresolved:
  // the text is the root alone) confirms only the names its root declares, and one that does not read confirms none.
  // A name it does not confirm is a new agent or a rename target: it starts as member, or takes the renamed role.
  const declared = declaredAgentNamesOfManifestText(before.manifest?.content ?? null);
  try {
    await keepConfigGrantsInLine({
      project,
      root,
      added: planned.files.map((f) => f.path).filter((path) => (atBase.get(path) ?? null) === null),
      removed: planned.removes,
      exists: async (path) => (await statConfigPath(cv, path, version)) !== null,
      topEntries: () => listConfigTopEntries(cv, version),
      grantsBefore: grantsOf(before),
      grantsAfter,
      creator: await creatorOf(actor, opts, principal),
      seeded: access.seeded,
      on: access.on,
      keepsShares: change.keepsShares === true,
      // A renamed agent's grants move only where the writer may share (AD18); Kortix itself moves every grant.
      mayShare:
        opts.system || actor.credential.kind === 'sandbox'
          ? null
          : async (trees) => (await import('../config-share')).shareableTrees(actor, project.projectId, trees),
      sharesAllFiles:
        opts.system || actor.credential.kind === 'sandbox'
          ? null
          : async () => (await import('../config-share')).sharesAsOwner(actor, project.projectId),
      declaredBefore: (name) => declared !== null && declared.has(name),
      // A renamed agent's roles move only for a writer who may assign them (AD86); Kortix itself moves them.
      mayChangeRoles: opts.system ? null : async (ids) => (await import('../../iam/assignments')).writerMayChangeRolesOf(actor, project.accountId, ids),
    });
    // An earlier save's upkeep failed: every stale grant goes now, after this save's own upkeep (so a rename in it
    // still moves its grants), and the mark is cleared.
    if (access.reconcile) await (await import('../path-access-seed')).reconcileConfigGrants(project, { version, root, agents: new Set(grantsAfter.keys()) });
  } catch (err) {
    logger.warn(`[config-change] keeping the config grants in line after saving config version ${version} of project ${project.projectId} failed`, {
      error: failureNames(err),
      code: (err as { code?: unknown } | null)?.code ?? null,
    });
    // A durable mark: the next save prunes what this one left (T16). A mark that fails to write is logged; the next switch still prunes.
    try {
      await (await import('../path-access-seed')).markConfigGrantsToReconcile(project.projectId);
    } catch (markErr) {
      logger.warn(`[config-change] marking project ${project.projectId} to reconcile its config grants failed`, {
        error: failureNames(markErr),
      });
    }
  }
}

/** Who a new agent file's manage grant goes to (AD19): a person, an agent or a service account; none for Kortix or My Kortix. */
async function creatorOf(actor: Actor, opts: ApplyConfigChangeOptions, principal: NonNullable<ConfigPrincipalLoader>): Promise<ConfigCreator | null> {
  const c = actor.credential;
  if (opts.system || c.kind === 'sandbox') return null;
  const { kind } = await principal();
  if (kind === 'person') return { type: 'user', id: actor.userId };
  if (kind === 'borrowed') return null;
  const serviceAccountId = c.kind === 'agent_session' || c.kind === 'service_account' ? c.serviceAccountId : null;
  return serviceAccountId ? { type: 'agent', id: serviceAccountId } : null;
}

/** The author kind and id of `actor`, with no query: the git store's commit author is `Kortix` whatever they are. */
function gitAuthorKind(actor: Actor, opts: ApplyConfigChangeOptions): Pick<ConfigAuthor, 'kind' | 'id'> {
  const c = actor.credential;
  if (opts.system || c.kind === 'sandbox') return { kind: 'system', id: null };
  if (c.kind === 'agent_session') return { kind: 'agent', id: c.sessionId ?? c.serviceAccountId };
  if (c.kind === 'service_account') return { kind: 'agent', id: c.serviceAccountId };
  return { kind: 'person', id: actor.userId };
}

/**
 * Who the version is for: a person (their user id and display name, else
 * their email's local part), an agent session (its `session_id` and the
 * agent's name), Kortix itself (`system`). Platinum's character rules are
 * applied by the save (`configAttribution`).
 */
async function authorOf(actor: Actor, opts: ApplyConfigChangeOptions): Promise<ConfigAuthor> {
  const { kind, id } = gitAuthorKind(actor, opts);
  const c = actor.credential;
  if (kind === 'system') return { kind, id: null, label: 'Kortix' };
  if (c.kind === 'agent_session') return { kind, id, label: c.agentGrant?.agent ?? 'Agent' };
  if (c.kind === 'service_account') return { kind, id, label: 'Service account' };
  const identity = (await resolveUserIdentities([actor.userId])).get(actor.userId);
  const name = identity?.displayName?.trim();
  const label = name && !name.includes('@') ? name : (identity?.email ?? '').split('@')[0]!.trim();
  return { kind, id, label: label || actor.userId };
}
