import type { ApiReviewFile, ApiReviewItem, Artifact, ArtifactKind } from '@kortix/sdk';
import { parseArtifactUrl } from '@kortix/sdk';

/**
 * The Review tab's folders: what agents made, one folder per session. That is
 * the outputs handed in for review (`listReviewItems`, kind `output`) and the
 * artifacts a session published without asking for a review.
 * Pure: the page reads the pages of the list and draws what this returns.
 */

/** The folder of the outputs no session raised (`?session=none`). */
export const NO_SESSION = 'none';

/** Where an output stands, in the words the page shows (`artifacts.reviewState.<state>`). */
export type ReviewOutputState =
  | 'needsYou'
  | 'snoozed'
  | 'withReviewer'
  | 'waitingForChanges'
  | 'approved'
  | 'rejected'
  | 'done'
  | 'dismissed'
  /** An artifact a session published and never handed in: nobody has to decide anything. */
  | 'notSubmitted';

export interface ReviewOutput {
  /** The review's id. For `notSubmitted`, `artifact:<id>`. */
  id: string;
  title: string;
  summary: string;
  state: ReviewOutputState;
  /** The newest version. Null for an output handed in without one. */
  version: number | null;
  /** The newest version's files. Empty for an output that is only text. */
  files: ApiReviewFile[];
  created: string;
  updated: string;
}

export interface ReviewFolder {
  /** The session id, or `NO_SESSION`: the `?session=` of the folder. */
  key: string;
  name: string;
  agent: string;
  outputs: ReviewOutput[];
  /** How many things are inside: every file, and each output that is only text. */
  files: number;
  needsYou: number;
  created: string;
  updated: string;
}

export type ReviewSort = 'activity' | 'name' | 'created';
/** A kind of the page's filter. A PDF is a doc there. */
export type ReviewKindTab = 'all' | 'app' | Exclude<ArtifactKind, 'pdf'>;

function stateOf(item: ApiReviewItem): ReviewOutputState {
  switch (item.status) {
    case 'needs_you':
      return 'needsYou';
    case 'waiting': {
      // `waiting` is three things: the reader put it off, the agent revises it, or another person decides it.
      if (item.snooze) return 'snoozed';
      const work = item.metadata?.work;
      const sentBack = !work || work.events.some((e) => e.revision === work.revision && e.kind === 'changes');
      return sentBack ? 'waitingForChanges' : 'withReviewer';
    }
    case 'changes_requested':
      return 'waitingForChanges';
    case 'approved':
      return 'approved';
    case 'rejected':
      return 'rejected';
    case 'done':
      return 'done';
    default:
      return 'dismissed';
  }
}

/** The newest version's files. An older output that only links an artifact shows that artifact. */
function filesOf(item: ApiReviewItem): ApiReviewFile[] {
  const work = item.metadata?.work;
  if (work) return work.files;
  const url = item.detail?.previewUrl ?? item.detail?.preview_url;
  const link = typeof url === 'string' ? parseArtifactUrl(url) : null;
  return link && link.projectId === item.project_id ? [{ path: item.title, ref: '', artifact_id: link.artifactId }] : [];
}

const countFiles = (outputs: readonly { files: readonly unknown[] }[]) =>
  outputs.reduce((sum, output) => sum + Math.max(1, output.files.length), 0);

const newest = (a: string, b: string) => (a > b ? a : b);

/** An output, with what names its folder. */
type Entry = { output: ReviewOutput; agent: string; sessionTitle?: string };

const entryOf = (item: ApiReviewItem): Entry => ({
  agent: item.agent,
  sessionTitle: item.origin_session_title?.trim(),
  output: {
    id: item.review_item_id,
    title: item.title,
    summary: item.summary,
    state: stateOf(item),
    version: item.metadata?.work?.revision ?? null,
    files: filesOf(item),
    created: item.created_at,
    updated: item.updated_at,
  },
});

const artifactEntry = (artifact: Artifact): Entry => ({
  agent: artifact.agent ?? '',
  sessionTitle: artifact.created_by_session_title?.trim(),
  output: {
    id: `artifact:${artifact.artifact_id}`,
    title: artifact.title,
    summary: artifact.description ?? '',
    state: 'notSubmitted',
    version: null,
    files: [{ path: artifact.entry, ref: '', artifact_id: artifact.artifact_id, title: artifact.title, kind: artifact.kind }],
    created: artifact.created_at,
    updated: artifact.updated_at,
  },
});

/**
 * One folder per session. A walk of the paged list can return an item twice:
 * the last copy read wins. `fallbackName` names a session whose title the
 * reader may not see (its agent and day); `noSessionName` the outputs with none.
 * `artifacts`: the artifacts the reader may view. One a session made joins that
 * session's folder, unless an output already holds it.
 */
export function groupReviewOutputs(
  items: readonly ApiReviewItem[],
  names: { fallbackName: (agent: string, created: string) => string; noSessionName: string },
  artifacts: readonly Artifact[] = [],
): ReviewFolder[] {
  const bySession = new Map<string, Entry[]>();
  const add = (key: string, entry: Entry) => {
    const group = bySession.get(key);
    if (group) group.push(entry);
    else bySession.set(key, [entry]);
  };
  const submitted = new Set<string>();
  for (const item of new Map(items.map((i) => [i.review_item_id, i])).values()) {
    if (item.kind !== 'output') continue;
    const entry = entryOf(item);
    for (const file of entry.output.files) if (file.artifact_id) submitted.add(file.artifact_id);
    add(item.origin_session_id ?? NO_SESSION, entry);
  }
  for (const artifact of artifacts) {
    if (!artifact.created_by_session_id || submitted.has(artifact.artifact_id)) continue;
    add(artifact.created_by_session_id, artifactEntry(artifact));
  }
  return [...bySession].map(([key, group]) => {
    const outputs = group.map((entry) => entry.output);
    const updated = outputs.map((o) => o.updated).reduce(newest);
    const agent = group.find((entry) => entry.output.updated === updated)!.agent;
    const first = outputs.map((o) => o.created).reduce((a, b) => (b < a ? b : a));
    const title = group.find((entry) => entry.sessionTitle)?.sessionTitle;
    return {
      key,
      agent,
      // The day the session's first output came: it stays the same as more arrive.
      name: key === NO_SESSION ? names.noSessionName : title || names.fallbackName(agent, first),
      needsYou: outputs.filter((o) => o.state === 'needsYou').length,
      created: outputs.map((o) => o.created).reduce(newest),
      updated,
      outputs,
      files: countFiles(outputs),
    };
  });
}

const EXTENSIONS: [ArtifactKind, string][] = [
  ['doc', 'md markdown mdx doc docx odt rtf txt'],
  ['pdf', 'pdf'],
  ['slides', 'ppt pptx odp key'],
  ['sheet', 'xls xlsx ods csv tsv'],
  ['page', 'html htm'],
];
const KIND_BY_EXTENSION = new Map(EXTENSIONS.flatMap(([kind, names]) => names.split(' ').map((name) => [name, kind] as const)));

export const fileNameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** The Library kind of a file by its name. Null: an image, a video, code — listed under All only. */
export function reviewFileKind(path: string): ArtifactKind | null {
  const name = fileNameOf(path).toLowerCase();
  if (name === 'canvas.json') return 'canvas';
  return KIND_BY_EXTENSION.get(name.slice(name.lastIndexOf('.') + 1)) ?? null;
}

/** The Library kind of a file under review: the artifact's own, else by its name. */
export const reviewKindOf = (file: ApiReviewFile): ArtifactKind | null => file.kind ?? reviewFileKind(file.path);

function hasKind(output: ReviewOutput, tab: ReviewKindTab): boolean {
  return tab === 'all' || output.files.some((file) => {
    const kind = reviewKindOf(file);
    return (kind === 'pdf' ? 'doc' : kind) === tab;
  });
}

type Sortable = { name: string; created: string; updated: string; waits: boolean };

/** What needs the person first, then the picked order. */
function compare(sort: ReviewSort) {
  return (a: Sortable, b: Sortable) => {
    if (a.waits !== b.waits) return a.waits ? -1 : 1;
    if (sort === 'name') return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    return sort === 'created' ? b.created.localeCompare(a.created) : b.updated.localeCompare(a.updated);
  };
}

function sortBy<T>(list: T[], sort: ReviewSort, of: (item: T) => Sortable): T[] {
  const order = compare(sort);
  return list.map((item) => ({ item, key: of(item) })).sort((a, b) => order(a.key, b.key)).map(({ item }) => item);
}

/**
 * The folders a search and a kind leave, in order. A folder found by its name
 * or agent keeps all its outputs; otherwise it keeps the outputs that match.
 */
export function narrowReviewFolders(
  folders: readonly ReviewFolder[],
  { query, tab, sort }: { query: string; tab: ReviewKindTab; sort: ReviewSort },
): ReviewFolder[] {
  const has = (text: string) => text.toLowerCase().includes(query);
  const kept = folders.flatMap((folder) => {
    const named = !query || has(folder.name) || has(folder.agent);
    const outputs = folder.outputs.filter(
      (o) => hasKind(o, tab) && (named || has(o.title) || has(o.summary) || o.files.some((f) => has(f.title ?? '') || has(fileNameOf(f.path)))),
    );
    if (!outputs.length) return [];
    return [{
      ...folder,
      files: countFiles(outputs),
      needsYou: outputs.filter((o) => o.state === 'needsYou').length,
      outputs: sortBy(outputs, sort, (o) => ({ name: o.title, created: o.created, updated: o.updated, waits: o.state === 'needsYou' })),
    }];
  });
  return sortBy(kept, sort, (f) => ({ name: f.name, created: f.created, updated: f.updated, waits: f.needsYou > 0 }));
}
