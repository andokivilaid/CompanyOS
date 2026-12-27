import { artifacts, projectSessions, reviewItems } from '@kortix/db';
import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { accountMembersAmong } from '../iam/membership-read';
import { resolveAndAuthorizeAgentAs } from './lib/agent-access';
import { deliveredAgent } from './session-lifecycle/delivery-agent-grant';
import { ACCOUNT_ACTIONS, PROJECT_ACTIONS } from '../iam/actions';
import { actorForUser } from '../iam/actor';
import { authorize } from '../iam/authorize';
import { callerKortixSessionId } from '../middleware/caller-session';
import { db } from '../shared/db';
import { isUuid } from '../shared/validate';
import type { AppEnv } from '../types';
import { mayPromptSessions } from '../notifications/access';
import { fileRiskReason, RISK_MAX_LINES } from './change-request-risk';
import { scanFilePatches } from './secret-scan';
import { refreshMirror, runGit } from './git/mirror';
import { resolveServedCommit } from './git/files';
import { configSourceFor } from './config-source';
import { withProjectGitAuth } from './lib/git';
import { assertConfigRead, type loadProjectForUser } from './lib/http-project-access';
import { projectReadView, type ProjectReadView } from './lib/project-read-view';
import { resourceDeniersAtRefs, resourceScopeApplies } from './lib/project-resources';
import { loadVisibleSession, sessionIsTombstoned } from './lib/session-visibility';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { resolveArtifactKind, type ArtifactKind } from '../artifacts/formats';
import { movedArtifact } from '../artifacts/moved';
import { artifactVersionOpens, pinArtifactVersion, reviewArtifactPath, reviewerSight } from '../artifacts/review';
import { ArtifactError, contentTypeFor, getArtifact, isTextType, listFiles, mayView, personViewer, publisherReads, readArtifactFile, type Viewer } from '../artifacts/service';
import { artifactReaderOf, loadArtifactForCaller } from './lib/artifact-access';
import { presentWork, reviewPath, WorkError, type ReviewWork, type ReviewWorkFile, type Submission } from './review-work';

type Project = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

// As in the eval job list, resourceDeniersAtRefs fails closed for a version
// outside the read budget or whose config is unavailable.
const MAX_REVIEW_REFS = 100;
type Files = ReviewWork['files'];
type DenyAt = (ref: string) => { isDenied(path: string): boolean } | null;
/** The files a repository path rule applies to. An artifact keeps its own sharing: opening it checks that. */
const repositoryFiles = (files: Files) => files.filter((file) => !file.artifact_id);
const artifactIdsOf = (files: Files) => [...new Set(files.flatMap((file) => file.artifact_id ?? []))];
export const readable = (files: Files, at: DenyAt) =>
  files.length > 0 && repositoryFiles(files).every(({ path, ref }) => !at(ref)?.isDenied(path));

/** Outputs that never named a repository file: they need no file read. */
const artifactsOnly = sql`(
  not jsonb_path_exists(${reviewItems.metadata}, '$.work.files[*] ? (!exists(@.artifact_id))')
  and not jsonb_path_exists(${reviewItems.metadata}, '$.work.events[*].files[*] ? (!exists(@.artifact_id))')
)`;

export function evidenceOf(work: ReviewWork): Files {
  return [...work.files, ...work.events.flatMap((event) => event.files ?? [])];
}

// Read paths and refs only. An earlier revision can still be named in a note,
// so a hidden file hides the entire discussion. Bind the result to the revision
// checked: a concurrent resubmission cannot inherit the previous file check.
/** The newest work rows a path-scoped reader is checked against per request. */
const SCOPED_WORK_ROWS = 300;

export async function scopedWorkWhere(
  projectId: string,
  view: Pick<ProjectReadView, 'where'>,
  deniers: (refs: string[]) => Promise<DenyAt>,
  itemId?: string,
): Promise<SQL> {
  const rows = await db
    .select({
      id: reviewItems.reviewItemId,
      revision: sql<string>`${reviewItems.metadata} #>> '{work,revision}'`,
      files: sql<Files>`(${reviewItems.metadata} #> '{work,files}') ||
      jsonb_path_query_array(${reviewItems.metadata}, '$.work.events[*].files[*]')`,
    })
    .from(reviewItems)
    .where(
      and(
        eq(reviewItems.projectId, projectId),
        itemId ? eq(reviewItems.reviewItemId, itemId) : undefined,
        sql`${reviewItems.metadata} -> 'work' is not null`,
        view.where(reviewItems.originSessionId),
      ),
    )
    .orderBy(desc(reviewItems.updatedAt), desc(reviewItems.reviewItemId))
    // Bounded per request. A path-scoped reader does not see older outputs past
    // this window: hidden, never shown unchecked.
    .limit(itemId ? 1 : SCOPED_WORK_ROWS);
  if (!rows.length) return sql`false`;
  const refs = [...new Set(rows.flatMap((row) => repositoryFiles(row.files).map((file) => file.ref)))];
  const at = await deniers(refs);
  const approved = Object.fromEntries(
    rows.filter((row) => readable(row.files, at)).map((row) => [row.id, row.revision]),
  );
  return sql`(${JSON.stringify(approved)}::jsonb ->> ${reviewItems.reviewItemId}::text) = (${reviewItems.metadata} #>> '{work,revision}')`;
}

export async function reviewReadView(
  c: Context<AppEnv>,
  loaded: Project,
  id?: string,
): Promise<ProjectReadView & { workWhere?: SQL }> {
  const view = await projectReadView(c, loaded);
  if (id && !isUuid(id)) return { ...view, workWhere: sql`false` };
  const { row, actor, userId } = loaded;
  const projectId = row.projectId;
  const ctx = { actor, row, projectId };
  // A repository file needs the whole file read, not a path level. An artifact does not.
  const fileRead = await assertConfigRead(c, row.accountId, projectId, { row, paths: [''], under: true }).then(
    (verdict) => verdict.fileRead,
    () => false,
  );
  if (!fileRead) return { ...view, workWhere: artifactsOnly };
  if (!(await resourceScopeApplies(ctx))) return view;
  const workWhere = await scopedWorkWhere(
    projectId,
    view,
    (refs) => resourceDeniersAtRefs(ctx, refs, MAX_REVIEW_REFS),
    id,
  );
  return { ...view, workWhere };
}

/** Whether the session that submitted an output still exists. A deleted one takes no answer. */
export async function workSessionLive(projectId: string, sessionId: string): Promise<boolean> {
  if (!sessionId) return false;
  const [origin] = await db
    .select({ status: projectSessions.status, metadata: projectSessions.metadata })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, projectId)))
    .limit(1);
  return !!origin && !sessionIsTombstoned(origin);
}

export async function promptableWorkSessions(
  loaded: Project,
  view: ProjectReadView,
  items: { origin_session_id?: string | null; metadata: Record<string, unknown> }[],
) {
  const ids = items.flatMap((item) => (item.metadata?.work && item.origin_session_id ? [item.origin_session_id] : []));
  const openable = await view.openableSessionIds(ids);
  return mayPromptSessions(loaded.userId, loaded.row.accountId, [...openable]);
}

/**
 * `low`: text the automated reviewer may decide. `none`: something to look at,
 * so a person decides, with nothing to warn about. `high`: a file that changes
 * how the workspace runs, or that failed a check.
 */
export type WorkRisk = 'none' | 'low' | 'high';
const LOOKED_AT = /\.(png|jpe?g|gif|webp|avif|svg|mp4|webm|mov|mp3|wav|m4a|ogg|pdf|pptx?|docx?|xlsx?|html?)$/i;

// Only bounded, passive text at the submitted commit can go to an automated reviewer.
// Missing mode, unreadable text and incomplete checks all require a person.
async function lowRiskDocument(
  project: Awaited<ReturnType<typeof withProjectGitAuth>>,
  manifest: string,
  path: string,
  ref: string,
  bytes: Buffer,
): Promise<boolean> {
  if (!/\.(txt|md|markdown|csv|tsv)$/i.test(path) || bytes.length > 60000 || bytes.includes(0)) return false;
  try {
    const mirror = await refreshMirror(project, false, { freshRef: ref });
    const { stdout } = await runGit(['--literal-pathspecs', 'ls-tree', '-z', ref, '--', path], mirror, false);
    const mode = /^([0-9]+) blob [0-9a-f]+\t/.exec(stdout)?.[1];
    if (mode !== '100644' || fileRiskReason({ path, status: 'A', oldMode: '000000', newMode: mode }, manifest))
      return false;
    const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\n');
    if (lines.length > RISK_MAX_LINES) return false;
    const scan = scanFilePatches([
      { path, lines: [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => '+' + line)] },
    ]);
    return scan.total === 0 && !scan.unscanned;
  } catch {
    return false;
  }
}

/** An artifact error as the review route answers it. */
function workErrorOf(error: unknown): never {
  if (error instanceof ArtifactError) {
    throw new WorkError(error.status === 403 || error.status === 404 ? error.status : 409, error.message);
  }
  if (error instanceof HTTPException && error.status === 403) throw new WorkError(403, 'You cannot open artifacts in this workspace.');
  throw error;
}

/** The artifact, when the caller may open its files. */
async function openArtifact(c: Context<AppEnv>, projectId: string, artifactId: string) {
  const access = await loadArtifactForCaller(c, projectId, artifactId, 'content').catch(workErrorOf);
  if (!access.ok) throw new WorkError(404, 'Artifact not found.');
  return access.row;
}

/** The submission's files, each at an exact version: an artifact id becomes its name and the version it has now. */
export async function resolveReviewFiles(c: Context<AppEnv>, loaded: Project, files: Submission['files']): Promise<ReviewWorkFile[]> {
  const pinned: ReviewWorkFile[] = [];
  // One at a time: each pin can take a commit of the same volume.
  for (const file of files) {
    if (!('artifact_id' in file)) {
      pinned.push({ path: file.path, ref: file.ref });
      continue;
    }
    const row = await openArtifact(c, loaded.row.projectId, file.artifact_id);
    const path = reviewPath.safeParse(reviewArtifactPath(row));
    if (!path.success) throw new WorkError(400, 'Rename this artifact in Files: its name cannot be shown in a review.');
    const ref = await pinArtifactVersion(row, file.version).catch(workErrorOf);
    pinned.push({ path: path.data, ref, artifact_id: row.artifactId, title: row.title });
  }
  if (new Set(pinned.map((file) => file.path)).size !== pinned.length) {
    throw new WorkError(400, 'Two of these files have the same name. Rename one, or submit them in separate reviews.');
  }
  return pinned;
}

/** Check that the caller can open every file at its pinned version, and rate them. */
export async function verifyReviewFiles(
  c: Context<AppEnv>,
  loaded: Project,
  files: Files,
): Promise<WorkRisk> {
  for (const file of files) {
    if (!file.artifact_id) continue;
    const row = await openArtifact(c, loaded.row.projectId, file.artifact_id);
    if (!(await artifactVersionOpens(row, file.ref))) {
      throw new WorkError(409, 'Could not open the submitted version. The artifact or this version of it is gone.');
    }
  }
  const repository = repositoryFiles(files);
  const rated = repository.length ? await verifyRepositoryFiles(c, loaded, repository) : 'none';
  // The automated reviewer reads repository documents only: an artifact needs a person.
  return rated === 'high' || repository.length === files.length ? rated : 'none';
}

async function verifyRepositoryFiles(c: Context<AppEnv>, loaded: Project, files: Files) {
  const { row, actor } = loaded;
  const { fileRead } = await assertConfigRead(c, row.accountId, row.projectId, { row, paths: files.map((f) => f.path) });
  if (!fileRead) throw new WorkError(404, 'Review file not found.');
  const at = await resourceDeniersAtRefs(
    { actor, projectId: row.projectId, row },
    files.map((f) => f.ref),
    MAX_REVIEW_REFS,
  );
  if (!readable(files, at)) throw new WorkError(404, 'Review file not found.');
  const project = await withProjectGitAuth(row);
  let risk: WorkRisk = 'low';
  // Read sequentially so the file reader's size limit also bounds peak memory.
  for (const { ref, path } of files) {
    try {
      if ((await resolveServedCommit(project, ref, { freshOnMiss: true, path })) !== ref)
        throw new WorkError(404, 'Commit not found.');
      const bytes = Buffer.from(await configSourceFor(row).readFileBytes(path, { at: ref }));
      if (LOOKED_AT.test(path)) risk = risk === 'high' ? risk : 'none';
      else if (!(await lowRiskDocument(project, row.manifestPath ?? 'kortix.yaml', path, ref, bytes))) risk = 'high';
    } catch {
      throw new WorkError(409, 'Could not open the submitted version. Check the file and commit.');
    }
  }
  return risk;
}

export async function reviewOrigin(
  c: Context<AppEnv>,
  loaded: Project,
  sessionId: string,
  files: ReviewWork['files'],
  named?: string,
  resubmission = false,
) {
  const bound = callerKortixSessionId(c);
  if (bound && bound !== sessionId) throw new WorkError(404, 'Session not found.');
  const session = await loadVisibleSession(loaded, sessionId, c.get('sessionId') ?? null, bound);
  if (!session || sessionIsTombstoned(session.row) || (!bound && !session.isOwner)) {
    throw new WorkError(404, 'Session not found.');
  }
  const row = session.row;
  const requester = row.initiatorType === 'member' ? row.initiatorId : row.createdBy;
  if (!named && row.initiatorType === 'trigger') throw new WorkError(400, 'Choose a reviewer for scheduled work.');
  if (!resubmission && named && row.initiatorType === 'member' && named !== requester) {
    throw new WorkError(400, 'Send this review to the requester.');
  }
  const reviewerId = named ?? requester;
  if (!reviewerId) throw new WorkError(400, 'Choose a reviewer.');
  await checkReviewerAccess(loaded, sessionId, files, reviewerId);
  const sharer = artifactIdsOf(files).length ? await artifactReaderOf(c, loaded.row.projectId) : null;
  return { reviewerId, agent: row.agentName, shareArtifactIds: await artifactShares(loaded, files, reviewerId, sharer) };
}

/** The new reviewer, with the workspace's access flags. */
async function viewerOf(project: Project['row'], userId: string): Promise<Viewer | null> {
  const viewer = await personViewer(project, userId, { peopleGrants: resolveFeatureFlag(project.metadata, 'path_access') });
  if (!viewer) return null;
  // With one tree the workspace's own folders follow the repository: never shared from here.
  return resolveFeatureFlag(project.metadata, 'config_one_tree') ? { ...viewer, movedLevel: async () => 'none' } : viewer;
}

/**
 * The artifacts the reviewer cannot open yet and gets a view share on. Changes
 * nothing: the submit or the handoff writes it. Throws 403 when one cannot be
 * shared. An artifact that no longer exists (an older version's) is skipped.
 * `sharer` is the caller: a review never shares more than they could themselves.
 */
async function artifactShares(loaded: Pick<Project, 'row'>, files: Files, reviewerId: string, sharer: Viewer | null): Promise<string[]> {
  const ids = artifactIdsOf(files);
  if (!ids.length) return [];
  const { accountId, projectId } = loaded.row;
  const [grant, reviewer] = await Promise.all([
    authorize(actorForUser(reviewerId, accountId), PROJECT_ACTIONS.PROJECT_ARTIFACT_READ, { type: 'project', id: projectId }),
    viewerOf(loaded.row, reviewerId),
  ]);
  if (!grant.allowed || !reviewer) throw new WorkError(403, 'Choose a reviewer who can open artifacts in this workspace.');
  const shares: string[] = [];
  for (const id of ids) {
    const stored = await getArtifact(projectId, id);
    if (!stored) continue;
    const row = reviewer.movedLevel ? movedArtifact(stored, reviewer.movedLevel) : stored;
    // With no sharer none can be made: the reviewer must see it already.
    if ((await reviewerSight(row, reviewer, sharer ?? reviewer).catch(workErrorOf)) === 'share') shares.push(id);
  }
  return shares;
}

/** The view shares the person needs whom the caller hands the review to. The caller makes them, so only on what they may share. */
export async function handoffShares(c: Context<AppEnv>, loaded: Project, work: ReviewWork, reviewerId: string): Promise<string[]> {
  const files = evidenceOf(work);
  return artifactIdsOf(files).length ? artifactShares(loaded, files, reviewerId, await artifactReaderOf(c, loaded.row.projectId)) : [];
}

/** Taking a review over shares nothing: the caller must see every artifact in it already. */
export async function assertTakeoverSight(loaded: Project, work: ReviewWork, userId: string): Promise<void> {
  await artifactShares(loaded, evidenceOf(work), userId, null).catch((error) => {
    if (error instanceof WorkError && error.status === 403)
      throw new WorkError(403, 'You cannot open every artifact in this review. Ask its creator to share it with you first.');
    throw error;
  });
}

/** Text an agent reads of one artifact, and the files it cannot read. */
export interface AgentReading {
  documents: { path: string; text: string }[];
  unseen: string[];
}

const AGENT_READS_BYTES = 60_000;
const AGENT_READS_FILES = 30;

/**
 * Markup as words: no styles and no embedded pictures, which say nothing in
 * text and fill the whole budget. A mark stays where styles were: a reader
 * that finds none reports a page without styling.
 */
export function textForAgent(text: string): { text: string; pictures: boolean } {
  let pictures = false;
  const read = text
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '<style>[styles not shown to you]</style>')
    .replace(/data:(?:image|video|audio|font|application)\/[a-z0-9.+-]+(?:;[a-z0-9=-]+)*,[^"'()\s<>]+/gi, (uri) => {
      if (/^data:(image|video|audio)/i.test(uri)) pictures = true;
      return '[embedded file]';
    });
  return { text: read, pictures };
}

/**
 * The submitted version of an artifact as an agent can judge it, read with the
 * reviewer's own access. Pictures, video and other binary files are named in
 * `unseen`, never skipped in silence.
 */
export async function readForAgent(project: Project['row'], userId: string, file: ReviewWorkFile): Promise<AgentReading> {
  const [stored, viewer] = await Promise.all([getArtifact(project.projectId, file.artifact_id!), viewerOf(project, userId)]);
  if (!stored || !viewer) throw new WorkError(404, 'Artifact not found.');
  const row = viewer.movedLevel ? movedArtifact(stored, viewer.movedLevel) : stored;
  if (!(await mayView(row, viewer))) throw new WorkError(404, 'Artifact not found.');
  const listed = row.folder ? await listFiles(row, file.ref) : [{ path: row.entry, size: 0, content_type: contentTypeFor(row.entry) }];
  // The page itself first: it is what the person opens.
  const files = [...listed].sort((a, b) => Number(b.path === row.entry) - Number(a.path === row.entry));
  const reading: AgentReading = { documents: [], unseen: [] };
  let left = AGENT_READS_BYTES;
  for (const [index, entry] of files.entries()) {
    if (/\.css$/i.test(entry.path)) continue;
    if (index >= AGENT_READS_FILES || !isTextType(entry.content_type) || /\.svg$/i.test(entry.path)) {
      reading.unseen.push(entry.path);
      continue;
    }
    const raw = Buffer.from(await (await readArtifactFile(row, entry.path, file.ref)).arrayBuffer());
    const { text, pictures } = textForAgent(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    if (text.length > left) {
      reading.unseen.push(entry.path);
      continue;
    }
    left -= text.length;
    reading.documents.push({ path: row.folder ? `${file.title ?? row.title}/${entry.path}` : file.path, text });
    if (pictures) reading.unseen.push(`Pictures inside ${entry.path}`);
    if (/<(?:img|video|iframe|canvas|script)\b/i.test(text)) reading.unseen.push(`What ${entry.path} draws on screen`);
  }
  return reading;
}

type PresentedItem = Parameters<typeof presentWork>[0][number] & { created_by?: string | null };

/** The work with the name and place of each hidden artifact replaced: a review never tells more than Artifacts would. */
export function maskArtifacts(work: ReviewWork, hidden: ReadonlySet<string>): ReviewWork {
  const names = new Map<string, string>();
  for (const file of evidenceOf(work)) {
    if (!file.artifact_id || !hidden.has(file.artifact_id) || names.has(file.path)) continue;
    names.set(file.path, `Private artifact${names.size ? ` ${names.size + 1}` : ''}`);
  }
  if (!names.size) return work;
  const mask = (files: Files): Files =>
    files.map((file) => {
      const name = file.artifact_id && hidden.has(file.artifact_id) ? names.get(file.path) : undefined;
      return name ? { ...file, path: name, title: name } : file;
    });
  return {
    ...work,
    files: mask(work.files),
    events: work.events.map((event) => ({
      ...event,
      ...(event.files && { files: mask(event.files) }),
      ...(event.anchor && names.has(event.anchor.path) && { anchor: { path: names.get(event.anchor.path)! } }),
    })),
  };
}

/** The work with each artifact's kind on its files. */
function nameKinds(work: ReviewWork, kinds: ReadonlyMap<string, ArtifactKind>): ReviewWork {
  const named = (files: Files): Files =>
    files.map((file) => {
      const kind = file.artifact_id && kinds.get(file.artifact_id);
      return kind ? { ...file, kind } : file;
    });
  return { ...work, files: named(work.files), events: work.events.map((event) => ({ ...event, ...(event.files && { files: named(event.files) }) })) };
}

/** `presentWork`, with the artifacts the caller cannot find in Artifacts unnamed. */
export async function presentWorkTo(
  c: Context<AppEnv>,
  loaded: Project,
  items: PresentedItem[],
  ...present: Parameters<typeof presentWork> extends [unknown, ...infer Rest] ? Rest : never
): Promise<void> {
  const { projectId } = loaded.row;
  const withArtifacts = items.flatMap((item) => {
    const work = item.metadata?.work as ReviewWork | undefined;
    const ids = work ? artifactIdsOf(evidenceOf(work)) : [];
    return work && ids.length ? [{ item, work, ids }] : [];
  });
  if (withArtifacts.length) {
    const ids = [...new Set(withArtifacts.flatMap((entry) => entry.ids))];
    const [viewer, rows] = await Promise.all([
      artifactReaderOf(c, projectId),
      db.select().from(artifacts).where(and(eq(artifacts.projectId, projectId), inArray(artifacts.artifactId, ids))),
    ]);
    const publishers = publisherReads();
    const seen = new Set<string>();
    for (const stored of viewer ? rows : []) {
      const row = viewer!.movedLevel ? movedArtifact(stored, viewer!.movedLevel) : stored;
      if (await mayView(row, viewer!, publishers)) seen.add(row.artifactId);
    }
    const stored = new Set(rows.map((row) => row.artifactId));
    const kinds = new Map(rows.flatMap((row) => (seen.has(row.artifactId) ? [[row.artifactId, resolveArtifactKind(row)] as const] : [])));
    for (const { item, work, ids: own } of withArtifacts) {
      // Who sent it or decides it was shown the names. A deleted artifact keeps its name for them only.
      const party = loaded.userId === work.reviewer_id || loaded.userId === item.created_by;
      const hidden = new Set(own.filter((id) => !seen.has(id) && !(party && !stored.has(id))));
      item.metadata = { ...item.metadata, work: nameKinds(maskArtifacts(work, hidden), kinds) };
    }
  }
  await presentWork(items, ...present);
}

async function checkReviewerAccess(loaded: Project, sessionId: string, files: Files, reviewerId: string) {
  const row = loaded.row;
  const actor = actorForUser(reviewerId, row.accountId);
  const grants = await Promise.all(
    [
      PROJECT_ACTIONS.PROJECT_REVIEW_ACT,
      PROJECT_ACTIONS.PROJECT_REVIEW_READ,
      ...(repositoryFiles(files).length ? [PROJECT_ACTIONS.PROJECT_FILE_READ] : []),
    ].map((action) => authorize(actor, action, { type: 'project', id: row.projectId })),
  );
  const session = await loadVisibleSession({ row, userId: reviewerId, actor }, sessionId, null, null);
  if (grants.some((g) => !g.allowed) || !session || sessionIsTombstoned(session.row)) {
    throw new WorkError(403, 'Choose a reviewer who can open this work.');
  }
  const at = await resourceDeniersAtRefs(
    { actor, projectId: row.projectId, row: loaded.row },
    repositoryFiles(files).map((f) => f.ref),
    MAX_REVIEW_REFS,
  );
  if (!readable(files, at)) throw new WorkError(403, 'The reviewer cannot open these files.');
  return { actor, session: session.row };
}

// A handoff grants at most a view share the caller could make (`handoffShares`). Check the entire history and the agent the next response will run.
export async function eligibleReviewers(c: Context<AppEnv>, loaded: Project, sessionId: string, work: ReviewWork, ids: string[]) {
  const { row, userId } = loaded;
  if (
    !ids.length ||
    work.reviewer_id !== userId ||
    !(await authorize(loaded.actor, ACCOUNT_ACTIONS.MEMBER_READ)).allowed
  )
    return [];
  const candidates = await accountMembersAmong(row.accountId, ids);
  const files = evidenceOf(work);
  const agent = await deliveredAgent(sessionId, undefined);
  const eligible: string[] = [];
  for (const { userId: candidate } of candidates) {
    if (candidate === userId) continue;
    try {
      const { actor, session } = await checkReviewerAccess(loaded, sessionId, files, candidate);
      await handoffShares(c, loaded, work, candidate);
      if (!(await mayPromptSessions(candidate, row.accountId, [sessionId])).has(sessionId)) continue;
      await resolveAndAuthorizeAgentAs(
        actor,
        undefined,
        { row, userId: candidate },
        row.projectId,
        agent ?? null,
        session.agentName,
        'project.session.start',
        session.spaceId,
        sessionId,
      );
      eligible.push(candidate);
    } catch (error) {
      if (!(error instanceof WorkError || (error instanceof HTTPException && error.status === 403))) throw error;
    }
  }
  return eligible;
}
