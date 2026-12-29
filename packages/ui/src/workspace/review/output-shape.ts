/**
 * The shape of what a change made, which decides how its page shows it. The
 * page never lists every file the same way: one document is the page itself,
 * images are a small grid, a video is one player, a code change is its diff,
 * a large code change is a summary with the risky files first, and thousands
 * of outputs are counted by kind with a way to browse them.
 */

import { isPreviewableOutput } from './change-output-tiles';

export type OutputKind = 'document' | 'page' | 'image' | 'video' | 'code';

export type OutputShape =
  /** No files: the agent's text is the content. */
  | { kind: 'text' }
  /** One document, sheet, deck, Markdown file or web page: shown as itself. */
  | { kind: 'single'; main: string }
  /** Only images (at most `MANY`): a grid of up to four, the last "+N". */
  | { kind: 'images'; paths: string[] }
  /** One video (with side files such as captions): one player. */
  | { kind: 'video'; main: string; rest: string[] }
  /** A few code or text files with a small diff: the diff, inline. */
  | { kind: 'code-small'; paths: string[] }
  /** Many code files or a big diff: a summary, the risky files, the rest by folder. */
  | { kind: 'code-large'; paths: string[] }
  /** More outputs than a page can list: counts by kind, a sample, Browse. */
  | { kind: 'many'; paths: string[] }
  /** Different outputs: the main one shown, the rest as a short list. */
  | { kind: 'mixed'; main: string; rest: string[] };

/** Past this many outputs the page counts them by kind instead of listing them. */
export const MANY = 40;
/** A code change this small shows its diff inline. */
const SMALL_FILES = 3;
export const SMALL_LINES = 400;

const VIDEO = /\.(mp4|mov|webm|m4v|mkv|avi)$/i;
const AUDIO = /\.(mp3|wav|m4a|ogg|flac|aac)$/i;
const IMAGE = /\.(png|jpe?g|gif|webp|avif|svg|heic|bmp)$/i;
const PAGE = /\.html?$/i;
const SIDE_FILE = /\.(srt|vtt|txt|json)$/i;

/** What one output is, by its extension. */
export function outputKind(path: string): OutputKind {
  if (VIDEO.test(path) || AUDIO.test(path)) return 'video';
  if (IMAGE.test(path)) return 'image';
  if (PAGE.test(path)) return 'page';
  if (isPreviewableOutput(path) && !/\.txt$/i.test(path)) return 'document';
  return 'code';
}

/** A video a page or an app carries, not one the change was made for. */
const PAGE_ASSET = /(^|\/)(assets|public|static)\//i;
const MARKDOWN = /\.(md|markdown)$/i;

/**
 * Which output the page shows large, lowest first: a video, a document, a web
 * page, an image, sound, a page's own video, and Markdown last. Notes and a
 * README describe the work; they lead only when nothing else can.
 */
function mainRank(path: string): number {
  if (VIDEO.test(path)) return PAGE_ASSET.test(path) ? 5 : 0;
  if (MARKDOWN.test(path)) return 6;
  if (AUDIO.test(path)) return 4;
  return { document: 1, page: 2, image: 3, video: 0, code: 7 }[outputKind(path)];
}

/** True for an output that opens as itself: a player, a document, a page or an image. Code opens as its diff. */
export function opensAsItself(path: string): boolean {
  const kind = outputKind(path);
  return kind === 'video' || (kind !== 'code' && isPreviewableOutput(path));
}

/**
 * True when a change is read by what it made, not by its diff: it leaves
 * something to look at that is not only notes beside code.
 */
export function leadsWithOutputs(paths: string[]): boolean {
  const shown = paths.filter((p) => outputKind(p) !== 'code');
  return shown.length > 0 && (shown.length === paths.length || shown.some((p) => !MARKDOWN.test(p)));
}

export interface ShapeFile {
  path: string;
  additions?: number;
  deletions?: number;
}

/**
 * The shape of a change's outputs: the files it leaves at its head (deleted
 * files excluded by the caller), in the order the agent reported them.
 */
export function outputShape(files: ShapeFile[]): OutputShape {
  const paths = files.map((f) => f.path);
  if (paths.length === 0) return { kind: 'text' };
  const kinds = paths.map(outputKind);
  const code = kinds.filter((k) => k === 'code').length;
  // All code, or mostly code with a README or an asset: a code change.
  if (code === paths.length || code / paths.length > 0.5) {
    const lines = files.reduce((sum, f) => sum + (f.additions ?? 0) + (f.deletions ?? 0), 0);
    return paths.length <= SMALL_FILES && lines <= SMALL_LINES
      ? { kind: 'code-small', paths }
      : { kind: 'code-large', paths };
  }
  if (paths.length > MANY) return { kind: 'many', paths };
  if (kinds.every((k) => k === 'image')) {
    return paths.length === 1 ? { kind: 'single', main: paths[0] } : { kind: 'images', paths };
  }
  const videos = paths.filter((_, i) => kinds[i] === 'video');
  if (videos.length === 1 && paths.every((p, i) => kinds[i] === 'video' || SIDE_FILE.test(p))) {
    return { kind: 'video', main: videos[0], rest: paths.filter((p) => p !== videos[0]) };
  }
  if (paths.length === 1) return { kind: 'single', main: paths[0] };
  // The first of the best rank: the agent's own order breaks a tie.
  const main = paths.reduce((best, p) => (mainRank(p) < mainRank(best) ? p : best));
  return { kind: 'mixed', main, rest: paths.filter((p) => p !== main) };
}

/** Outputs counted by kind, largest group first. */
export function countByKind(paths: string[]): { kind: OutputKind; count: number }[] {
  const counts = new Map<OutputKind, number>();
  for (const path of paths) {
    const kind = outputKind(path);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return [...counts].map(([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count);
}

export interface FolderGroup {
  folder: string;
  files: ShapeFile[];
  additions: number;
  deletions: number;
}

/**
 * Files grouped by their top folder (two levels when one folder holds
 * everything), largest group first. A file at the root sits in the "" group.
 */
export function groupByFolder(files: ShapeFile[]): FolderGroup[] {
  const top = (path: string, depth: number) => {
    const parts = path.split('/');
    return parts.length > depth ? `${parts.slice(0, depth).join('/')}/` : '';
  };
  const single = new Set(files.map((f) => top(f.path, 1))).size === 1;
  const depth = single && files.some((f) => f.path.split('/').length > 2) ? 2 : 1;
  const groups = new Map<string, FolderGroup>();
  for (const file of files) {
    const folder = top(file.path, depth);
    const group = groups.get(folder) ?? { folder, files: [], additions: 0, deletions: 0 };
    group.files.push(file);
    group.additions += file.additions ?? 0;
    group.deletions += file.deletions ?? 0;
    groups.set(folder, group);
  }
  return [...groups.values()].sort((a, b) => b.files.length - a.files.length);
}
