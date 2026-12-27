/**
 * A file's type as one small coloured page: the colour names the family
 * (PDF red, documents blue, sheets green, slides orange, web pages amber,
 * images purple, text and code neutral) and the mark on the page names the
 * shape of its content (lines, a grid, a slide, a picture, brackets).
 *
 * One SVG, 16 × 16, sized by `className`. The page is `currentColor` from a
 * `kortix-*` accent token; the mark is `--destructive-foreground`, the
 * theme's near-white that stays light in both themes, so it reads on every
 * accent.
 */

import type { SVGProps } from 'react';

export type FileTypeKind = 'pdf' | 'doc' | 'sheet' | 'slides' | 'web' | 'image' | 'text' | 'code';

const KIND_BY_EXTENSION: Record<string, FileTypeKind> = {
  pdf: 'pdf',
  doc: 'doc',
  docx: 'doc',
  odt: 'doc',
  rtf: 'doc',
  pages: 'doc',
  xls: 'sheet',
  xlsx: 'sheet',
  ods: 'sheet',
  csv: 'sheet',
  tsv: 'sheet',
  numbers: 'sheet',
  ppt: 'slides',
  pptx: 'slides',
  odp: 'slides',
  key: 'slides',
  html: 'web',
  htm: 'web',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  avif: 'image',
  svg: 'image',
  heic: 'image',
  bmp: 'image',
  md: 'text',
  mdx: 'text',
  markdown: 'text',
  txt: 'text',
  log: 'text',
};

/** The tone of each family, as a text colour: the page fills with it. */
export const FILE_TYPE_TONE: Record<FileTypeKind, string> = {
  pdf: 'text-kortix-red',
  doc: 'text-kortix-blue',
  sheet: 'text-kortix-green',
  slides: 'text-kortix-orange',
  web: 'text-kortix-yellow',
  image: 'text-kortix-purple',
  text: 'text-muted-foreground',
  code: 'text-muted-foreground',
};

/** The family a file name belongs to: no extension reads as text, an unknown one as code. */
export function fileTypeKind(name: string): FileTypeKind {
  const base = name.slice(name.lastIndexOf('/') + 1).toLowerCase();
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return 'text';
  return KIND_BY_EXTENSION[base.slice(dot + 1)] ?? 'code';
}

const PAGE = 'M4 1h5.5L13.5 5v8.5a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5v-11A1.5 1.5 0 0 1 4 1Z';
const FOLD = 'M9.5 1v2.5A1.5 1.5 0 0 0 11 5h2.5';
const MARK = 'var(--destructive-foreground)';

function Mark({ kind }: { kind: FileTypeKind }) {
  switch (kind) {
    case 'sheet':
      return (
        <g fill="none" stroke={MARK} strokeWidth="1">
          <rect x="5" y="7.5" width="6" height="5" rx="0.5" />
          <path d="M8 7.5v5M5 10h6" />
        </g>
      );
    case 'slides':
      return <rect x="5" y="8" width="6" height="4" rx="0.75" fill={MARK} />;
    case 'image':
      return (
        <g fill={MARK}>
          <circle cx="6.5" cy="8.5" r="1" />
          <path d="M4.75 13 7 10.25l1.5 1.5 1.75-2.25L11.5 13Z" />
        </g>
      );
    case 'web':
    case 'code':
      return (
        <path
          d="M7 8 5.5 10.25 7 12.5M9 8l1.5 2.25L9 12.5"
          fill="none"
          stroke={MARK}
          strokeWidth="1.1"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );
    default:
      return (
        <g fill={MARK}>
          <rect x="5" y="7.25" width="6" height="1" rx="0.5" />
          <rect x="5" y="9.5" width="6" height="1" rx="0.5" />
          <rect x="5" y="11.75" width="4" height="1" rx="0.5" />
        </g>
      );
  }
}

export function FileTypeIcon({
  name,
  className,
  ...props
}: { name: string } & Omit<SVGProps<SVGSVGElement>, 'name'>) {
  const kind = fileTypeKind(name);
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden
      data-file-kind={kind}
      className={[FILE_TYPE_TONE[kind], 'shrink-0', className].filter(Boolean).join(' ')}
      {...props}
    >
      <path d={PAGE} fill="currentColor" />
      <path d={FOLD} fill="none" stroke={MARK} strokeOpacity="0.45" strokeWidth="1" />
      <Mark kind={kind} />
    </svg>
  );
}
