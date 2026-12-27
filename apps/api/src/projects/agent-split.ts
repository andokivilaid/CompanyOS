/**
 * The split that turning `path_access` on runs first (Drive-style Access
 * Plan A1.2; feature-flags/write.ts `writeProjectFeatureFlag`): every agent
 * moves into its own file `agents/<name>.yaml` with its prompt inline, in ONE
 * config volume version, before the flag is written. What the version holds
 * and when it refuses: `agent-split-plan.ts`.
 *
 * Read: the volume head (`servedConfigVolumeHead`), the manifest and its
 * imports at that version, every YAML file under the agent folder, and each
 * prompt file an agent names. Saved: through the one write path
 * (`saveConfigChange` → `applyConfigChange`: every check, the compile
 * validation included) as Kortix itself (`systemConfigWriter`), with the
 * message {@link AGENT_SPLIT_MESSAGE}, based on the head it read. A head that
 * moved meanwhile reads and plans once more, then refuses.
 *
 * Before it plans, every YAML file of the agent folder at the head must
 * declare exactly the agent of its name (`agentFileDeclarationIssue`,
 * iam/path-access.ts): with the flag on, the level of an agent file is keyed
 * on its name. A file that declares no agent, another agent or several
 * refuses the switch with 409 `agent_file_invalid`, naming each file (read
 * from the head the split already reads, no other query). The operator fixes
 * them with the flag off, then turns it on again.
 *
 * The project's access rows (`agent_connector_access`) move into the agents'
 * blocks in the same version (owner decision M5, `agent-split-access.ts`;
 * read by `loadSplitAccess`). When an agent's own set went inline, its rows
 * then name `@<agent>` (`retireMovedOwnSets`). The result carries the hash of
 * the rows: the flag write compares it in its transaction
 * ({@link refuseMovedAgentAccess}).
 *
 * A refusal throws {@link AgentSplitRefusedError}: nothing is saved, and the
 * flag is not written. The routes answer it with {@link agentSplitHttpAnswer}.
 * A tree already in the layout saves nothing. Turning the flag off moves
 * nothing back: both layouts are valid manifests.
 */
import { ManifestImportError, ManifestSyntaxError, RESOURCE_COLLECTIONS, RESOURCE_FILE_FOLDERS, isManifestSyntaxError, isTable, manifestRootDir, parseManifestText, safeAgentFile } from '@kortix/manifest-schema';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { listConfigRows } from '../iam/path-access';
import { agentFileDeclarationIssue, treePath } from '../iam/path-access';
import { logger } from '../lib/logger';
import { mapWithConcurrency } from '../shared/map-with-concurrency';
import { AGENT_SPLIT_MESSAGE, planAgentSplit, type AgentSplitAccessSummary, type AgentSplitCode, type AgentSplitPlan, type ResourceMove } from './agent-split-plan';
import { copyResourceGrants, planResourceGrantCopies } from './resource-split-grants';
import { agentAccessHash, loadSplitAccess, retireMovedOwnSets } from './agent-split-access-rows';
import type { AccessRefusalReason, MovedOwnSet } from './agent-split-access';
import { agentFilesFolder } from './agent-files';
import { configReaderAt, type ConfigRefReader } from './config-source';
import { CANONICAL_SPELLING_RULE, contentDeclarations, misspelledReferences } from './config-source/config-paths';
import { checkConfigChange } from './config-source/apply-change';
import { boundedRefFiles } from './config-source/bounded-ref-files';
import type { MemoryVersion } from './config-source/memory';
import { NESTED_CHECK_TOO_LARGE_CODE, NestedCheckTooLargeError, nestedContentDeclarations } from './config-source/nested-references';
import { findConfigVolumeRow } from './config-volume/rows';
import { isRepoFileNotFoundError } from './git/files';
import { saveConfigChange, systemConfigWriter } from './lib/config-save';
import { servedConfigVolumeHead } from './lib/config-volume-head';
import type { ProjectRow } from './lib/serializers';
import { ManifestWriteRefusedError } from './manifest-io';

export { AGENT_SPLIT_MESSAGE, RESOURCE_SPLIT_MESSAGE } from './agent-split-plan';

/** Reads of one split at once: each is a query and a storage call. */
const SPLIT_READS = 8;
/** The most plans of one switch: the head moved under the first save, so it reads again once. */
const SPLIT_ATTEMPTS = 2;

/** A split that did not save: the switch of `path_access` answers `status` with `{ error, code, …detail }`, and the flag stays as it was. */
export class AgentSplitRefusedError extends Error {
  constructor(
    readonly code: AgentSplitCode | 'agent_split_no_volume_head' | 'agent_split_head_moved' | (string & {}),
    readonly status: 409 | 413 | 422 | 500 | 503 | 400 | 403,
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AgentSplitRefusedError';
  }
}

/** Drive-style access needs a version to split. */
export const noVolumeHead = (): AgentSplitRefusedError =>
  new AgentSplitRefusedError(
    'agent_split_no_volume_head',
    409,
    'The config volume of this workspace holds no version yet, so there is no agent to move. Import the config first (turn config_volume on, or run the config import), then turn path_access on.',
  );

/** The answer of the two `features` routes for an error the split threw; null for any other error (the caller rethrows it). */
export function agentSplitHttpAnswer(err: unknown): { status: AgentSplitRefusedError['status']; body: Record<string, unknown> } | null {
  if (!(err instanceof AgentSplitRefusedError)) return null;
  return { status: err.status, body: { error: err.message, code: err.code, ...err.detail } };
}

/** The config grants each new file of `moves` gets (AD91, `resource-split-grants.ts`), from the rows as they stand now. */
async function plannedGrantCopies(project: ProjectRow, root: string, moves: readonly ResourceMove[], held: readonly string[] | undefined) {
  return planResourceGrantCopies({ projectId: project.projectId, root, moves, rows: await listConfigRows(project.projectId), held: held ?? [] });
}

/** What a re-split did, or (dry run) would do: counts only, no name. */
export interface ResplitResult {
  /** `unchanged`: every entry is in its own file already (grant copies may still run). `split`: saved (or, dry run, would save) one version. */
  status: 'split' | 'unchanged';
  /** The version read, and with `apply` the version saved. */
  versionId: string;
  /** The entries moved per collection. */
  moved: Partial<Record<ResourceMove['key'] | 'agents', number>>;
  files: number;
  removes: number;
  grantCopies: number;
}

/**
 * The re-split (decision AD91) of a workspace switched before one file per
 * resource: the split of the switch, on its served head, with no access
 * move (the switch moved the access rows already), as one version saved by
 * Kortix itself, and the config grants of each file an entry left copied to
 * its new file (`resource-split-grants.ts`). Idempotent: a tree in the layout
 * answers `unchanged` and saves no version; it copies only the rows a
 * collection folder with no file still lacks (none on a second run). Without `apply` it plans only: no
 * version, no grant. Refusals throw {@link AgentSplitRefusedError}, as the
 * switch's: 409 `path_access_off` when the flag is off (the switch splits
 * then), 409 `agent_split_no_volume_head` with no head.
 * The operator runs it: `apps/api/scripts/path-access-seed.ts --resplit`.
 */
export async function resplitResourceFiles(project: ProjectRow, opts: { apply: boolean }): Promise<ResplitResult> {
  if (!resolveFeatureFlag(project.metadata, 'path_access')) {
    throw new AgentSplitRefusedError('path_access_off', 409, 'path_access is off for this workspace: turning it on splits its config. Nothing was changed.');
  }
  for (let attempt = 1; ; attempt++) {
    const head = await servedConfigVolumeHead(project);
    if (!head) throw new AgentSplitRefusedError('agent_split_no_volume_head', 409, 'The config volume of this workspace holds no version. Nothing was changed.');
    const reader = await configReaderAt(project, head, { gitAuth: 'none' });
    const input = await readSplitInput(reader);
    refuseRootInFolder(input.rootPath);
    refuseMisfiledAgents(input);
    const plan: AgentSplitPlan = planAgentSplit(input);
    if (plan.status === 'refused') throw new AgentSplitRefusedError(plan.code, plan.httpStatus, plan.error, plan.detail);
    if (plan.status === 'unchanged') {
      // Nothing to move; a collection folder with no file still takes the root manifest's rows (resource-split-grants.ts).
      const copies = await plannedGrantCopies(project, input.rootPath, [], input.held);
      const grantCopies = opts.apply ? await copyResourceGrants(project.accountId, project.projectId, copies) : copies.length;
      return { status: 'unchanged', versionId: head, moved: {}, files: 0, removes: 0, grantCopies };
    }
    const moved: ResplitResult['moved'] = {};
    if (plan.agents.length > 0 && plan.files.some((f) => f.path.startsWith(`${agentFilesFolder(input.rootPath)}/`))) moved.agents = plan.agents.length;
    for (const move of plan.moves) moved[move.key] = (moved[move.key] ?? 0) + 1;
    const copies = await plannedGrantCopies(project, input.rootPath, plan.moves, input.held);
    const counts = { moved, files: plan.files.length, removes: plan.removes.length };
    if (!opts.apply) return { status: 'split', versionId: head, ...counts, grantCopies: copies.length };
    const saved = await save(project, head, input.rootPath, plan.files, plan.removes, plan.message);
    if (saved.ok) {
      const grantCopies = await copyResourceGrants(project.accountId, project.projectId, copies);
      logger.info(`[resource-resplit] project ${project.projectId}: moved ${plan.moves.length} resource(s) into their own files in ${saved.versionId}; ${grantCopies} config grant(s) copied to the new files`);
      return { status: 'split', versionId: saved.versionId, ...counts, grantCopies };
    }
    if (attempt >= SPLIT_ATTEMPTS) throw new AgentSplitRefusedError('agent_split_head_moved', 409, 'The config changed while its resources were moved into their own files. Nothing was saved. Run the re-split again.');
  }
}

/** What the access move did, and the hash of the rows the flag write must still find. */
export interface AgentSplitAccessResult {
  moved: number;
  /** Rows of agents the manifest does not declare: the first access sync deletes them. */
  skipped: number;
  inlined: number;
  hash: string;
  /** Own sets whose rows still name the old set: the flag write renames them ({@link settleMovedAgentAccess}). */
  renames: readonly MovedOwnSet[];
}

/** What a split did: the version it saved, or `unchanged` when the tree already had the layout. `versionId`: the version the switch checked, which the flag write must still find at the head. */
export type AgentSplitResult =
  | { status: 'split'; versionId: string; agents: number; resources: number; grantCopies: number; etagUnchanged: boolean; access: AgentSplitAccessResult }
  | { status: 'unchanged'; versionId: string; agents: number; access: AgentSplitAccessResult };

/** 409 `agent_split_access_moved`: an access row was written while the switch moved them. */
function accessMovedError(): AgentSplitRefusedError {
  return new AgentSplitRefusedError(
    'agent_split_access_moved',
    409,
    "An agent's connector access changed while the switch moved it into the agents' files. path_access is still off. Turn it on again.",
  );
}

/**
 * The second race guard of the flag write: throws 409 `agent_split_head_moved`
 * when the config volume's head is no longer `expected`, the version the
 * switch checked (A4.9, {@link refuseContentDeclarations}) and split. A save
 * that lands before the flag write runs with `path_access` off, so it may
 * declare workspace content, and no later save checks what its base already
 * holds. `executor` is the flag write's transaction.
 */
export async function refuseMovedConfigHead(projectId: string, expected: string, executor?: Parameters<typeof findConfigVolumeRow>[1]): Promise<void> {
  if ((await findConfigVolumeRow(projectId, executor))?.headVersionId === expected) return;
  throw new AgentSplitRefusedError('agent_split_head_moved', 409, 'The config changed while path_access was turned on. path_access is still off. Turn it on again.');
}

/**
 * The race guard of the flag write: throws 409 `agent_split_access_moved`
 * when the access rows of `projectId` no longer hash to `expected` (the
 * split's result). `executor` is the flag write's transaction.
 */
export async function refuseMovedAgentAccess(projectId: string, expected: string, executor?: Parameters<typeof agentAccessHash>[1]): Promise<void> {
  if ((await agentAccessHash(projectId, executor)) !== expected) throw accessMovedError();
}

/** {@link refuseMovedAgentAccess}, then the rows of the own sets the split moved name their new set, with the flag in one transaction. */
export async function settleMovedAgentAccess(projectId: string, access: Pick<AgentSplitAccessResult, 'hash' | 'renames'>, executor: Parameters<typeof agentAccessHash>[1]): Promise<void> {
  await refuseMovedAgentAccess(projectId, access.hash, executor);
  if (access.renames.length) await retireMovedOwnSets(projectId, access.hash, access.renames, executor);
}

const accessResult = (summary: AgentSplitAccessSummary | undefined, hash: string): AgentSplitAccessResult => ({
  moved: summary?.moved ?? 0,
  skipped: summary?.skipped ?? 0,
  inlined: summary?.inlined.length ?? 0,
  hash,
  renames: [],
});

/**
 * Decision AD81: with `path_access` on, Files shows the config at `/Config`
 * path for path, with its agents at `/Config/agents` and its skills at
 * `/Config/skills`. A root manifest in a folder (`config/kortix.yaml`) keeps
 * its agents and skills beside it, where those paths would name other
 * folders, so the switch refuses it (409 `path_access_root_in_folder`) before
 * anything is written. Move the manifest, its agents and its skills to the
 * top of the repository first.
 */
function refuseRootInFolder(rootPath: string): void {
  if (!rootPath.includes('/')) return;
  throw new AgentSplitRefusedError(
    'path_access_root_in_folder',
    409,
    `The root manifest of this workspace is ${rootPath}, in a folder. With path_access on, Files shows the config at /Config path for path, so the manifest, agents/ and skills/ must be at the top of the repository. Move them there, then turn path_access on.`,
  );
}

/**
 * Move every agent of `project` into its own file. `project` is the row as it
 * reads after the flag write (its `metadata`): the switch that turns
 * `config_volume` on in the same breath serves the volume only then.
 * `rowsWithFlag`: git still serves the workspace, whose YAML knows the old
 * names of the agents' own sets, so their rows change with the flag write.
 */
export async function splitAgentsForPathAccess(project: ProjectRow, opts: { rowsWithFlag?: boolean } = {}): Promise<AgentSplitResult> {
  for (let attempt = 1; ; attempt++) {
    const head = await servedConfigVolumeHead(project);
    if (!head) {
      throw noVolumeHead();
    }
    const reader = await configReaderAt(project, head, { gitAuth: 'none' });
    await refuseContentDeclarations(reader);
    const input = { ...(await readSplitInput(reader)), access: await loadSplitAccess(project.projectId) };
    refuseRootInFolder(input.rootPath);
    refuseMisfiledAgents(input);
    const plan = planAgentSplit(input);
    if (plan.status === 'refused') throw new AgentSplitRefusedError(plan.code, plan.httpStatus, plan.error, plan.detail);
    if (plan.status === 'unchanged') return { status: 'unchanged', versionId: head, agents: plan.agents, access: accessResult(plan.access, input.access.hash) };
    // AD91: the rows read before the save, whose upkeep deletes those of a file the split removes.
    const copies = await plannedGrantCopies(project, input.rootPath, plan.moves, input.held);
    const saved = await save(project, head, input.rootPath, plan.files, plan.removes, plan.message);
    if (saved.ok) {
      const grantCopies = await copyResourceGrants(project.accountId, project.projectId, copies);
      let hash = input.access.hash;
      const inlined = plan.access?.inlined ?? [];
      if (inlined.length && !opts.rowsWithFlag) {
        const retired = await retireMovedOwnSets(project.projectId, hash, inlined);
        if (retired.moved) throw accessMovedError();
        hash = retired.hash;
      }
      const access = { ...accessResult(plan.access, hash), renames: opts.rowsWithFlag ? inlined : [] };
      logger.info(
        `[agent-split] project ${project.projectId}: moved ${plan.agents.length} agent(s) and ${plan.moves.length} other resource(s) into their own files (${plan.inlined.length} prompt(s) inline, ${plan.permissionRules.length} agent(s) with Kortix permissions as rules, ${plan.removes.length} file(s) removed, ${grantCopies} config grant(s) copied to the new files) in ${saved.versionId}; ${access.moved} access row(s) and ${access.inlined} own rule set(s) into the files; compiled config ${plan.etagUnchanged ? 'byte for byte the same' : 'the same but for agent order'}`,
      );
      return { status: 'split', versionId: saved.versionId, agents: plan.agents.length, resources: plan.moves.length, grantCopies, etagUnchanged: plan.etagUnchanged, access };
    }
    if (attempt >= SPLIT_ATTEMPTS) {
      throw new AgentSplitRefusedError('agent_split_head_moved', 409, 'The config changed while its agents were moved into their own files. Nothing was saved. Turn path_access on again.');
    }
  }
}

/** What the split of a version would do ({@link checkAgentSplit}). */
export interface AgentSplitCheck {
  /** Every reason the switch would answer, in the order it checks them; empty: it splits. */
  refusals: AgentSplitRefusedError[];
  agents: number;
  /** The files the split writes and removes; empty for a tree in the layout already. */
  files: Array<{ path: string; content: string }>;
  removes: string[];
}

/**
 * The split of `version` for `project` (the row as it reads after the flag
 * write), checked and not run: the version may be one no store holds yet
 * (config-source/memory.ts), as before the import of a switch.
 */
export async function checkAgentSplit(project: ProjectRow, version: MemoryVersion): Promise<AgentSplitCheck> {
  const out: AgentSplitCheck = { refusals: [], agents: 0, files: [], removes: [] };
  const caught = async (step: () => unknown): Promise<void> => {
    try {
      await step();
    } catch (err) {
      if (!(err instanceof AgentSplitRefusedError)) throw err;
      out.refusals.push(err);
    }
  };
  await caught(() => refuseContentDeclarations(version.reader));
  await caught(async () => {
    const input = { ...(await readSplitInput(version.reader)), access: await loadSplitAccess(project.projectId) };
    await caught(() => refuseRootInFolder(input.rootPath));
    await caught(() => refuseMisfiledAgents(input));
    const plan = planAgentSplit(input);
    if (plan.status === 'refused') throw new AgentSplitRefusedError(plan.code, plan.httpStatus, plan.error, plan.detail);
    if (plan.status === 'unchanged') {
      out.agents = plan.agents;
      return;
    }
    Object.assign(out, { agents: plan.agents.length, files: plan.files, removes: plan.removes });
    // The save checks the paths and the content again; a refusal above names the same files more exactly.
    if (!out.refusals.length) await checkSave(project, version, plan);
  });
  return out;
}

/** Throws what {@link save} would answer for `plan` on `version`. */
async function checkSave(project: ProjectRow, version: MemoryVersion, plan: { files: AgentSplitCheck['files']; removes: string[]; message: string }): Promise<void> {
  const writer = await systemConfigWriter(project.accountId)();
  if (!writer) throw new AgentSplitRefusedError('config_writer_missing', 503, 'No one could be found to save this config change as. Nothing was saved.');
  const refusal = await checkConfigChange(writer.actor, project, { files: plan.files, removes: plan.removes, message: plan.message }, version.view, { system: true });
  if (!refusal) return;
  const { status: _status, http_status: status, code, error, ...detail } = refusal;
  if (code === 'MANIFEST_INVALID') throw invalidAfterSplit(error, (detail.issues ?? []) as unknown[]);
  throw new AgentSplitRefusedError(code, status as AgentSplitRefusedError['status'], error, detail);
}

const invalidAfterSplit = (reason: string, issues: readonly unknown[]) =>
  new AgentSplitRefusedError('agent_split_invalid', 422, `After the split the manifest would not validate: ${reason}. Nothing was saved.`, { issues: issues.slice(0, 50) });

/** What the switch would do with a project's access rows (M5), in counts only: no name, label or id. */
export interface AccessMoveDryRun {
  rows: number;
  /** Rows of declared agents the version would hold. */
  moved: number;
  /** Rows of agents the config does not declare: the first access sync deletes them. */
  skipped: number;
  /** Own rule sets that would move inline. */
  inlined: number;
  /** The switch's refusal code; null when it would pass. */
  refused: string | null;
  /** With `agent_split_access_unexpressible`: the refused rows by reason. */
  reasons: Partial<Record<AccessRefusalReason, number>>;
}

/**
 * The dry run of the access move for `project` (operator script
 * scripts/path-access-seed.ts `--access-move`): the switch's read and plan,
 * no save and no write. Null when the config volume serves no head.
 */
export async function planAccessMoveDryRun(project: ProjectRow): Promise<AccessMoveDryRun | null> {
  const head = await servedConfigVolumeHead(project);
  if (!head) return null;
  const access = await loadSplitAccess(project.projectId);
  const out: AccessMoveDryRun = { rows: access.rows.length, moved: 0, skipped: 0, inlined: 0, refused: null, reasons: {} };
  try {
    const reader = await configReaderAt(project, head, { gitAuth: 'none' });
    await refuseContentDeclarations(reader);
    const input = { ...(await readSplitInput(reader)), access };
    refuseMisfiledAgents(input);
    const plan = planAgentSplit(input);
    if (plan.status === 'refused') {
      out.refused = plan.code;
      return { ...out, reasons: (plan.detail?.reasons as AccessMoveDryRun['reasons'] | undefined) ?? {} };
    }
    return { ...out, moved: plan.access?.moved ?? 0, skipped: plan.access?.skipped ?? 0, inlined: plan.access?.inlined.length ?? 0 };
  } catch (err) {
    if (err instanceof AgentSplitRefusedError) return { ...out, refused: err.code };
    throw err;
  }
}

/**
 * The switch's AD49 check (Drive-style Access Plan A4.9): throws 400
 * `config_path_invalid` when the head (`reader`) declares workspace content
 * as config, or holds a repository path not written as every reader opens
 * it, with `paths` (each content path, each misspelled value as written) and
 * `declarations` (each `{ path, key }`: the manifest key or the file inside a
 * config file that names it), sorted by path, then key. The pairs are the
 * ones the config change path refuses when new (config-source/apply-change.ts
 * `contentDeclarationRefusal`): every key of the manifest walk
 * (`contentDeclarations`; no command text, decision AD54), the files the
 * manifest's files name (`nestedContentDeclarations`), and every value
 * `misspelledReferences` names (A4.9 round 6: a value written otherwise than
 * every reader opens it may open another path for one of them; the release
 * builder opened `memory#x` as `memory/` before that round). A head that
 * holds none switches. A manifest that does not parse, or whose imports do not
 * resolve, declares nothing here: the split then refuses it with its own code.
 * Any other failed read of it (a read deadline, storage that does not answer)
 * throws, and the flag stays off (A4.9 round 10). A head whose tools and pi
 * packages need more than the nested check reads (its module bound, or the
 * compile's read bounds) throws 400 `config_path_check_too_large` with
 * `paths` (the first file not checked). A listing or a read of the head
 * that fails throws as it fails: the switch never passes on a folder it
 * could not read (A4.9 round 5).
 */
async function refuseContentDeclarations(reader: ConfigRefReader): Promise<void> {
  let raw: Record<string, unknown> | null = null;
  let manifest: Awaited<ReturnType<ConfigRefReader['readManifestFile']>> = null;
  try {
    manifest = await reader.readManifestFile();
    const parsed = manifest ? parseManifestText(manifest.content) : null;
    raw = isTable(parsed) ? parsed : null;
  } catch (err) {
    if (err instanceof ManifestImportError || isManifestSyntaxError(err)) return;
    throw err;
  }
  if (!manifest || !raw) return;
  // The head's files within the compile's read bounds: past one, the check fails closed (A4.9 round 3).
  const files = boundedRefFiles(reader);
  const declared = [
    ...contentDeclarations(raw, manifest.imports?.files.map((f) => f.path) ?? [], manifest.legacy?.opencodeDir ?? null),
    ...(await nestedContentDeclarations(raw, files).catch((err: unknown) => {
      // A head whose files the check cannot all read fails closed (A4.9 rounds 2 and 3).
      if (err instanceof NestedCheckTooLargeError) {
        throw new AgentSplitRefusedError(
          NESTED_CHECK_TOO_LARGE_CODE,
          400,
          `${err.message} Load fewer or smaller files from the tools, pi packages, eval configs and Postman specs, then turn path_access on again. Nothing was saved.`,
          { paths: [err.module] },
        );
      }
      throw err;
    })),
  ];
  const misspelled = misspelledReferences(raw).map(({ key, value }) => ({ key, path: value }));
  if (!declared.length && !misspelled.length) return;
  const sorted = (pairs: Array<{ key: string; path: string }>) =>
    [...new Map(pairs.map(({ key, path }) => [`${path}\u0000${key}`, { path, key }])).entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, declaration]) => declaration);
  const named = (pairs: Array<{ key: string; path: string }>) =>
    `${pairs
      .slice(0, 20)
      .map(({ path, key }) => `${path} (${key})`)
      .join(', ')}${pairs.length > 20 ? `, and ${pairs.length - 20} more` : ''}`;
  const content = sorted(declared);
  const spelling = sorted(misspelled);
  const declarations = sorted([...declared, ...misspelled]);
  throw new AgentSplitRefusedError(
    'config_path_invalid',
    400,
    [
      ...(content.length ? [`The config names workspace content (memory/, apps/<name>/, the Drive) as config, which path_access never serves as config: ${named(content)}.`] : []),
      ...(spelling.length ? [`The config writes repository paths not as every reader opens them: ${named(spelling)}. Write each ${CANONICAL_SPELLING_RULE}.`] : []),
      'Point each at a config path, or fix it, then turn path_access on again. Nothing was saved.',
    ].join(' '),
    { paths: [...new Set(declarations.map(({ path }) => path))].sort(), declarations },
  );
}

/** Throws 409 `agent_file_invalid` when a YAML file of the agent folder does not declare exactly the agent of its name. */
function refuseMisfiledAgents(input: Parameters<typeof planAgentSplit>[0]): void {
  const folder = `${agentFilesFolder(input.rootPath)}/`;
  const issues: Array<{ path: string; issue: string }> = [];
  for (const [path, text] of input.files) {
    if (!path.startsWith(folder)) continue;
    const issue = agentFileDeclarationIssue(treePath(path, input.rootPath), text);
    if (issue) issues.push({ path, issue });
  }
  if (issues.length === 0) return;
  issues.sort((a, b) => a.path.localeCompare(b.path));
  const named = issues.slice(0, 5).map(({ path }) => path).join(', ');
  throw new AgentSplitRefusedError(
    'agent_file_invalid',
    409,
    `${issues.length} agent file(s) do not declare exactly the agent of their name: ${named}. With path_access on, an agent file declares one agent, keyed by its file name. Nothing was changed. Fix them with path_access off, then turn path_access on again.`,
    { paths: issues.slice(0, 50).map(({ path }) => path), issues: issues.slice(0, 50).map(({ issue }) => issue) },
  );
}

/** The root, its imports, the agent folder's YAML files and each named prompt file, at the reader's version. */
async function readSplitInput(reader: ConfigRefReader): Promise<Parameters<typeof planAgentSplit>[0]> {
  let found;
  try {
    found = await reader.readManifestFile({ strictRef: true });
  } catch (err) {
    if (err instanceof ManifestImportError || err instanceof ManifestSyntaxError) {
      throw new AgentSplitRefusedError('agent_split_manifest_invalid', 409, `The manifest does not read: ${err.message}. Fix it, then turn path_access on again.`);
    }
    throw err;
  }
  if (!found) return { rootPath: 'kortix.yaml', files: new Map(), prompts: new Map(), held: [] };
  const files = new Map<string, string>([[found.path, found.rootContent]]);
  for (const file of found.imports?.files.slice(1) ?? []) files.set(file.path, file.text ?? (await reader.readFile(file.path)));
  // The agent folder and each one-file folder (AD91): a YAML file there that the root does not import is read, so the
  // plan refuses it (`agent_split_path_taken`); every path there decides where the moved entries' grants stand.
  const dir = manifestRootDir(found.path);
  const folders = [agentFilesFolder(found.path), ...RESOURCE_COLLECTIONS.map((key) => `${dir}${RESOURCE_FILE_FOLDERS[key]}`)];
  const listed = (await mapWithConcurrency(folders, SPLIT_READS, (folder) => reader.listFiles(folder))).flat().map((entry) => entry.path);
  const held = [...new Set(listed)].filter((path) => !path.startsWith(`${agentFilesFolder(found.path)}/`));
  const stray = [...new Set(listed)].filter((path) => /\.ya?ml$/i.test(path) && !files.has(path));
  const strayTexts = await mapWithConcurrency(stray, SPLIT_READS, (path) => reader.readFile(path));
  stray.forEach((path, i) => files.set(path, strayTexts[i]!));
  const merged = found.imports?.raw ?? parsedOrEmpty(found.content);
  const named = new Set<string>();
  for (const block of Object.values(isTable(merged.agents) ? merged.agents : {})) {
    const file = isTable(block) ? safeAgentFile(block.prompt_file) : null;
    if (file) named.add(file);
  }
  const prompts = new Map<string, string>();
  await mapWithConcurrency([...named], SPLIT_READS, async (path) => {
    try {
      prompts.set(path, await reader.readFile(path));
    } catch (err) {
      if (!isRepoFileNotFoundError(err)) throw err;
    }
  });
  return { rootPath: found.path, files, prompts, held };
}

/** A root with no imports, parsed; empty when it does not parse (the plan reads the text again and refuses it). */
function parsedOrEmpty(text: string): Record<string, unknown> {
  try {
    return parseManifestText(text);
  } catch {
    return {};
  }
}

/** Save the planned version on `head`: the new version, or `ok: false` when the head moved; any other refusal throws. */
async function save(
  project: ProjectRow,
  head: string,
  rootPath: string,
  files: Array<{ path: string; content: string }>,
  removes: string[],
  message: string = AGENT_SPLIT_MESSAGE,
): Promise<{ ok: true; versionId: string } | { ok: false }> {
  let result;
  try {
    result = await saveConfigChange(systemConfigWriter(project.accountId), project, { files, removes, base: head, message }, rootPath);
  } catch (err) {
    if (err instanceof ManifestWriteRefusedError) {
      throw invalidAfterSplit(err.message, err.issues);
    }
    throw err;
  }
  if (result.ok) return { ok: true, versionId: result.version.id };
  if (result.conflict) return { ok: false };
  throw new AgentSplitRefusedError(result.code ?? 'agent_split_save_refused', result.status === 202 ? 409 : result.status, result.error, result.body);
}
