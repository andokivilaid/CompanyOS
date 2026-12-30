import { uiRoutes } from '../../lib/routes';

const WORKSPACE = '/workspace/';

/** The full path in the agent's computer: `/workspace/out/q3.pdf`. A Drive path is already full. Pure. */
export function absoluteFilePath(path: string): string {
  const trimmed = path.trim().replace(/^\.\//, '');
  if (trimmed.startsWith('/')) return trimmed;
  return trimmed.startsWith('workspace/') || trimmed.startsWith('drives/') ? `/${trimmed}` : `${WORKSPACE}${trimmed}`;
}

/** The path from the top folder that holds the file: the workspace (`out/q3.pdf`) or its drive (`/drives/agent/Files/q3.pdf` is `Files/q3.pdf`). Null for any other place. Pure. */
export function relativeFilePath(path: string): string | null {
  const full = absoluteFilePath(path);
  return /^\/(?:workspace|drives\/[^/]+)\/(.+)$/.exec(full)?.[1] ?? null;
}

/** The session page's parameter that opens a file beside the chat. */
export const SESSION_FILE_PARAM = 'file';

/** A link that opens the file in the panel of the session that holds it. It grants nothing: the reader signs in. */
export function sessionFileLink(owner: { projectId: string; sessionId: string }, path: string): string {
  const href = uiRoutes().session(owner.projectId, owner.sessionId);
  const query = new URLSearchParams({ [SESSION_FILE_PARAM]: absoluteFilePath(path) });
  return `${href}${href.includes('?') ? '&' : '?'}${query}`;
}

export type PrintKind = 'markdown' | 'image' | 'pdf' | 'html' | 'table' | 'text' | 'app';

const PRINT_KINDS: Record<PrintKind, string> = {
  markdown: 'md markdown',
  image: 'png jpg jpeg gif webp svg avif bmp',
  pdf: 'pdf',
  html: 'html htm',
  table: 'csv tsv',
  text: 'txt log json jsonl yaml yml toml xml ini conf css scss js mjs cjs jsx ts mts cts tsx py rb go rs java kt swift c h cc cpp hpp cs php sh bash zsh ps1 sql r lua vue svelte tex diff patch',
  // An office file has its layout in its own app: Print opens it there.
  app: 'doc docx odt rtf pages xls xlsx xlsm ods numbers ppt pptx odp key',
};

const KIND_OF = new Map(Object.entries(PRINT_KINDS).flatMap(([kind, list]) => list.split(' ').map((extension) => [extension, kind as PrintKind])));

/** How Print puts a file on paper. Null: nothing to print (a video, an archive, an unknown type). Pure. */
export function printKind(name: string): PrintKind | null {
  return KIND_OF.get(name.slice(name.lastIndexOf('.') + 1).toLowerCase()) ?? null;
}
