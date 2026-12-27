import type { SVGProps } from 'react';

import type { ImportKind } from './import-source';

/**
 * The Google Docs, Sheets and Slides file marks in their own colours, as Google Drive shows
 * them. Product logos keep their brand colours, so these are the one place the import UI
 * carries a hue. Each is 12 × 16 by default; pass width/height to change it.
 */
type MarkProps = SVGProps<SVGSVGElement>;

function Page({ paper, fold, children, ...props }: MarkProps & { paper: string; fold: string }) {
  return (
    <svg viewBox="0 0 47 65" width={12} height={16} aria-hidden {...props}>
      <path
        d="M29.375 0H4.406A4.42 4.42 0 0 0 0 4.406v56.188A4.42 4.42 0 0 0 4.406 65h38.188A4.42 4.42 0 0 0 47 60.594V17.625L29.375 0Z"
        fill={paper}
      />
      <path d="M30.664 16.336 47 32.668V17.625l-16.336-1.289Z" fill="black" fillOpacity={0.12} />
      {children}
      <path d="M29.375 0v13.219a4.406 4.406 0 0 0 4.406 4.406H47L29.375 0Z" fill={fold} />
    </svg>
  );
}

const INK = '#F1F1F1'; // audit:allow Google brand mark colour, not UI
const DOCS = { paper: '#4285F4', fold: '#A1C2FA' }; // audit:allow Google brand mark colours, not UI
const SHEETS = { paper: '#0F9D58', fold: '#87CEAC' }; // audit:allow Google brand mark colours, not UI
const SLIDES = { paper: '#F4B400', fold: '#FADA80' }; // audit:allow Google brand mark colours, not UI

export function GoogleDocsMark(props: MarkProps) {
  return (
    <Page {...DOCS} {...props}>
      <path
        d="M11.75 47.734h23.5v-2.937h-23.5v2.937Zm0 5.875h17.625v-2.937H11.75v2.937Zm0-20.562v2.937h23.5v-2.937h-23.5Zm0 8.812h23.5v-2.937h-23.5v2.937Z"
        fill={INK}
      />
    </Page>
  );
}

export function GoogleSheetsMark(props: MarkProps) {
  return (
    <Page {...SHEETS} {...props}>
      <path
        d="M11.75 31.844v21.297h23.5V31.844h-23.5Zm10.281 18.359h-7.344v-3.672h7.344v3.672Zm0-5.875h-7.344v-3.672h7.344v3.672Zm0-5.875h-7.344V34.78h7.344v3.672Zm10.281 11.75h-7.343v-3.672h7.343v3.672Zm0-5.875h-7.343v-3.672h7.343v3.672Zm0-5.875h-7.343V34.78h7.343v3.672Z"
        fill={INK}
      />
    </Page>
  );
}

export function GoogleSlidesMark(props: MarkProps) {
  return (
    <Page {...SLIDES} {...props}>
      <path
        fillRule="evenodd"
        d="M32.313 30.11H14.688a2.946 2.946 0 0 0-2.938 2.937v16.156a2.946 2.946 0 0 0 2.938 2.938h17.625a2.946 2.946 0 0 0 2.937-2.938V33.047a2.946 2.946 0 0 0-2.937-2.937Zm-.735 16.89H15.422V34.516h16.156V47Z"
        fill={INK}
      />
    </Page>
  );
}

/** The Google app that edits each artifact kind. */
export const GOOGLE_MARK: Record<ImportKind, (props: MarkProps) => React.JSX.Element> = {
  doc: GoogleDocsMark,
  sheet: GoogleSheetsMark,
  slides: GoogleSlidesMark,
};
