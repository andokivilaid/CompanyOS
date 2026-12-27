import type { ApiReviewFile, ApiReviewItem, ArtifactKind } from '@kortix/sdk';
import { parseArtifactUrl } from '@kortix/sdk';

/**
 * The Review tab's folders: the outputs agents handed in for review
 * (`listReviewItems`, kind `output`), one folder per session that made them.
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
  | 'dismissed';

export interface ReviewOutput {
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

/**
 * One folder per session. A walk of the paged list can return an item twice:
 * the last copy read wins. `fallbackName` names a session whose title the
 * reader may not see (its agent and day); `noSessionName` the outputs with none.
 */
export function groupReviewOutputs(
  items: readonly ApiReviewItem[],
  names: { fallbackName: (agent: string, created: string) => string; noSessionName: string },
): ReviewFolder[] {
  const bySession = new Map<string, ApiReviewItem[]>();
  for (const item of new Map(items.map((i) => [i.review_item_id, i])).values()) {
    if (item.kind !== 'output') continue;
    const key = item.origin_session_id ?? NO_SESSION;
    const group = bySession.get(key);
    if (group) group.push(item);
    else bySession.set(key, [item]);
  }
  return [...bySession].map(([key, group]) => {
    const latest = group.reduce((a, b) => (b.updated_at > a.updated_at ? b : a));
    const first = group.reduce((a, b) => (b.created_at < a.created_at ? b : a));
    const outputs = group.map((item) => ({
      id: item.review_item_id,
      title: item.title,
      summary: item.summary,
      state: stateOf(item),
      version: item.metadata?.work?.revision ?? null,
      files: filesOf(item),
      created: item.created_at,
      updated: item.updated_at,
    }));
    const title = group.find((i) => i.origin_session_title?.trim())?.origin_session_title?.trim();
    return {
      key,
      agent: latest.agent,
      // The day the session's first output came: it stays the same as more arrive.
      name: key === NO_SESSION ? names.noSessionName : title || names.fallbackName(latest.agent, first.created_at),
      needsYou: group.filter((i) => i.status === 'needs_you').length,
      created: group.map((i) => i.created_at).reduce(newest),
      updated: latest.updated_at,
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

function hasKind(output: ReviewOutput, tab: ReviewKindTab): boolean {
  return tab === 'all' || output.files.some((file) => {
    const kind = reviewFileKind(file.path);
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
