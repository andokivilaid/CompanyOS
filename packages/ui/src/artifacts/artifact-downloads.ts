import { artifactFileUrl } from '@kortix/sdk';

/** A format a person downloads an artifact as. */
export type ArtifactDownloadFormat = 'pptx' | 'pdf' | 'xlsx' | 'csv' | 'docx' | 'md' | 'html';

export interface ArtifactDownload {
  /** The file's path in the artifact. */
  path: string;
  format: ArtifactDownloadFormat;
}

/** Formats in menu order: the deliverable first, its copies after. */
const ORDER: readonly ArtifactDownloadFormat[] = ['pptx', 'xlsx', 'docx', 'csv', 'pdf', 'md', 'html'];
const FORMAT_OF: Record<string, ArtifactDownloadFormat> = {
  pptx: 'pptx', ppt: 'pptx', xlsx: 'xlsx', xls: 'xlsx', csv: 'csv', tsv: 'csv',
  docx: 'docx', pdf: 'pdf', md: 'md', markdown: 'md', html: 'html', htm: 'html',
};

const formatOf = (path: string): ArtifactDownloadFormat | undefined =>
  FORMAT_OF[/\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? ''];

/**
 * What an artifact offers to download, one row per file people want as it
 * is: the entry first, then the other documents at the top of its folder (a
 * deck's PDF copy). A page bundle's `index.html` is offered only when it is
 * the only file: alone in a folder of assets it opens broken, so the zip of
 * all files stands for it.
 */
export function artifactDownloads(artifact: { entry: string; files: ReadonlyArray<{ path: string }> }): ArtifactDownload[] {
  const paths = artifact.files.map((file) => file.path);
  if (!paths.includes(artifact.entry)) paths.unshift(artifact.entry);
  const rows: ArtifactDownload[] = [];
  for (const path of paths) {
    const format = formatOf(path);
    if (!format || (path !== artifact.entry && path.includes('/'))) continue;
    if (format === 'html' && (path !== artifact.entry || paths.length > 1)) continue;
    rows.push({ path, format });
  }
  const rank = (row: ArtifactDownload) => (row.path === artifact.entry ? -1 : ORDER.indexOf(row.format));
  return rows.sort((a, b) => rank(a) - rank(b));
}

/** The zip is built in the tab's memory: above this, the files stay one by one. */
const ZIP_MAX_BYTES = 200 * 1024 * 1024;

/** More than one file, within what a tab can hold: offer them all as one zip. */
export const offersZip = (files: ReadonlyArray<{ size: number }>) =>
  files.length > 1 && files.reduce((total, file) => total + file.size, 0) <= ZIP_MAX_BYTES;

/**
 * Every file of the artifact in one zip named after it, built in the browser
 * from the signed content URL (no second request to the API).
 */
export async function downloadArtifactZip(viewUrl: string, files: ReadonlyArray<{ path: string }>, name: string): Promise<void> {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  // Four reads at a time; the first failure stops the rest.
  const abort = new AbortController();
  const queue = [...files];
  const read = async () => {
    for (let file = queue.shift(); file; file = queue.shift()) {
      // `download`: the stored bytes (a doc's Markdown, not the page it renders).
      const response = await fetch(artifactFileUrl(viewUrl, file.path, { download: true }), { credentials: 'omit', signal: abort.signal });
      if (!response.ok) throw new Error(`Could not read ${file.path} (${response.status})`);
      zip.file(file.path, await response.blob());
    }
  };
  await Promise.all(Array.from({ length: 4 }, read)).catch((err: unknown) => {
    abort.abort();
    throw err;
  });
  const blob = await zip.generateAsync({ type: 'blob' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${name.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'artifact'}.zip`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
