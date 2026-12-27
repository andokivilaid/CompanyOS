/**
 * A Word document (.docx, and a Google Docs export) → a Kortix doc: one Markdown file plus its
 * pictures in `media/`. Mammoth reads the document's structure (headings, lists, tables, links,
 * bold, italic, underline, pictures); the doc editor's own HTML → Markdown turns that into the
 * Markdown the editor writes, so the first save of an imported doc changes nothing.
 */
import mammoth from 'mammoth';

import {
  cleanImportedHtml,
  finishDoc,
  type DocImport,
  type HtmlToMarkdown,
} from './doc-import-shared';

/** Word styles Mammoth does not map on its own. */
const STYLE_MAP = [
  "p[style-name='Title'] => h1:fresh",
  "p[style-name='Subtitle'] => h2:fresh",
  "p[style-name='Quote'] => blockquote > p:fresh",
  "p[style-name='Intense Quote'] => blockquote > p:fresh",
  "r[style-name='Code'] => code",
  "p[style-name='Code'] => pre:separator('\\n')",
  'u => u',
  'strike => s',
];

const IMAGE_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
};

export async function docxToDoc(
  bytes: ArrayBuffer | Uint8Array,
  options: { title?: string | null; htmlToMarkdown: HtmlToMarkdown },
): Promise<DocImport> {
  const media: Record<string, Uint8Array> = {};
  let skippedPictures = 0;
  let n = 0;
  const arrayBuffer = bytes instanceof Uint8Array ? bytes.slice().buffer : bytes;
  // The browser build reads `arrayBuffer`, the Node build (tests) reads `buffer`.
  const input = { arrayBuffer, buffer: arrayBuffer } as unknown as { arrayBuffer: ArrayBuffer };
  const result = await mammoth.convertToHtml(input, {
    styleMap: STYLE_MAP,
    convertImage: mammoth.images.imgElement(async (image) => {
      const ext = IMAGE_EXT[image.contentType];
      if (!ext) {
        // EMF and WMF drawings do not show in a browser.
        skippedPictures++;
        return { src: '' };
      }
      const data = new Uint8Array(await image.readAsArrayBuffer());
      n += 1;
      const path = `media/image-${String(n).padStart(2, '0')}.${ext}`;
      media[path] = data;
      return { src: path };
    }),
  });
  const html = cleanImportedHtml(result.value);
  return finishDoc({
    html,
    media,
    title: options.title ?? null,
    htmlToMarkdown: options.htmlToMarkdown,
    skipped: skippedPictures ? { picture: skippedPictures } : {},
  });
}
