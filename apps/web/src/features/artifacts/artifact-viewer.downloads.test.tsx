import { afterEach, expect, mock, test } from 'bun:test';
import type { ArtifactDetail } from '@kortix/sdk';
import {
  FileHtmlIcon,
  FileImageIcon,
  FileMdIcon,
  FilePdfIcon,
  FilePptIcon,
  FileZipIcon,
  type Icon,
} from '@phosphor-icons/react';
import { Window } from 'happy-dom';
import { NextIntlClientProvider } from 'next-intl';
import { act, useEffect, type PropsWithChildren } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';

import enMessages from '../../../translations/en.json';
import type { DeckExportApi } from './deck/deck-export-formats';

const win = new Window({ url: 'http://localhost', width: 1440, height: 900 });
Object.assign(globalThis, { window: win, document: win.document, navigator: win.navigator, IS_REACT_ACT_ENVIRONMENT: true });
for (const name of ['Element', 'HTMLElement', 'Node', 'ShadowRoot', 'DocumentFragment', 'MutationObserver', 'ResizeObserver', 'Event', 'CustomEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'] as const) {
  Object.defineProperty(globalThis, name, { value: Reflect.get(win, name), configurable: true, writable: true });
}

// The viewer's reads, its editors and the browser's save are substituted; the header and its menus are real.
let artifact: ArtifactDetail;
let deck: DeckExportApi | null = null;
const actions: string[] = [];
let zipDone = () => {};
const none = { data: undefined, isLoading: false, isError: false };
const sdkReact = { ...(await import('@kortix/sdk/react')) };
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useArtifact: () => ({ ...none, data: artifact }),
  useArtifacts: () => none,
  useArtifactVersions: () => none,
  useArtifactMutations: () => ({ remove: {}, restore: {} }),
  useFeatureFlag: () => ({ enabled: false, isLoading: false }),
}));
mock.module('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));
mock.module('next/link', () => ({ default: ({ children }: PropsWithChildren) => <a>{children}</a> }));
mock.module('next/dynamic', () => ({
  default: () =>
    function Editor({ onExport, open }: { open?: boolean; onExport?: (api: DeckExportApi | null) => void }) {
      useEffect(() => onExport?.(deck), [onExport]);
      return open === undefined ? null : <span data-chat={String(open)} />;
    },
}));
mock.module('./ask-agent-sheet', () => ({ AskAgentSheet: ({ open }: { open: boolean }) => <span data-chat={String(open)} /> }));
mock.module('./artifact-folder-tree', () => ({ ArtifactFolderPath: () => null }));
const uiArtifacts = { ...(await import('@kortix/ui/artifacts')) };
mock.module('@kortix/ui/artifacts', () => ({
  ...uiArtifacts,
  ArtifactFileView: () => null,
  downloadArtifactFile: (_url: string, path: string) => actions.push(`file ${path}`),
  downloadArtifactZip: (_url: string, files: unknown[]) => {
    actions.push(`zip ${files.length}`);
    return new Promise<void>((resolve) => {
      zipDone = resolve;
    });
  },
  printArtifact: () => actions.push('print'),
}));
const { TooltipProvider } = await import('@kortix/ui/tooltip');
const { ArtifactViewer } = await import('./artifact-viewer');

const labels = enMessages.artifacts;
const deckLabels = labels.deck.export.menu;

function fixture(type: ArtifactDetail['type'], entry: string, paths: string[], kind: ArtifactDetail['kind']): ArtifactDetail {
  return {
    artifact_id: 'art-1', project_id: 'project', title: 'Launch plan', description: null, type, kind,
    path: '/workspace/launch', entry, visibility: 'project', shared_with_user_ids: [], pinned: false,
    created_by: { user_id: 'u1', name: 'Synthetic Person', email: null, avatar_url: null }, created_by_session_id: null,
    can_manage: false, can_edit: false, entry_version: 'v1',
    version: { id: null, view_url: 'https://files.example.test/launch', files: paths.map((path) => ({ path, size: 10, content_type: 'text/plain' })) },
    view_url: 'https://files.example.test/launch', web_url: 'https://app.example.test/a/art-1',
    public_url: null, public_content_url: null, created_at: '2026-10-07T00:00:00.000Z', updated_at: '2026-10-07T00:00:00.000Z',
  };
}

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  actions.length = 0;
  deck = null;
});

async function open(next: ArtifactDetail) {
  artifact = next;
  const mounted = createRoot(document.body.appendChild(document.createElement('div')));
  root = mounted;
  await act(async () =>
    mounted.render(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={enMessages}>
        <TooltipProvider>
          <ArtifactViewer projectId="project" artifactId="art-1" />
        </TooltipProvider>
      </NextIntlClientProvider>,
    ),
  );
}

function named(selector: string, name: string): HTMLElement {
  const found = [...document.querySelectorAll<HTMLElement>(selector)].find((el) => (el.getAttribute('aria-label') ?? el.textContent.trim()) === name);
  if (!found) throw new Error(`no ${selector} named "${name}"`);
  return found;
}
const click = (el: HTMLElement) => act(async () => el.click());

const GLYPHS = Object.entries({ FileHtmlIcon, FileImageIcon, FileMdIcon, FilePdfIcon, FilePptIcon, FileZipIcon }).map(
  ([name, Glyph]: [string, Icon]) => {
    const host = document.createElement('div');
    host.innerHTML = renderToStaticMarkup(<Glyph />);
    return [name, host.querySelector('svg')?.innerHTML] as const;
  },
);

/** The open menu's rows: glyph, label, and whether it is disabled. */
const rows = () => {
  const menu = [...document.querySelectorAll('[role="menu"]')].at(-1);
  return [...(menu?.querySelectorAll('[role="menuitem"]') ?? [])].map((item) => [
    GLYPHS.find(([, path]) => path === item.querySelector('svg')?.innerHTML)?.[0],
    item.textContent.trim(),
    item.getAttribute('aria-disabled') === 'true',
  ]);
};
const openHeaderMenu = () => click(named('button', labels.download));
const openPageMenu = async () => {
  await click(named('button', labels.actions));
  await click(named('[role="menuitem"]', labels.download));
};
const pick = (label: string) => click(named('[role="menuitem"]', label));

const file = fixture('file', 'Pitch.pptx', ['Pitch.pptx', 'Pitch.pdf'], 'slides');
const doc = fixture('doc', 'index.md', ['index.md', 'media/a.png'], 'doc');
const slides = fixture('html', 'index.html', ['index.html'], 'slides');

test('Ask Agent mounts on demand and stays mounted to follow turns after close', async () => {
  await open({ ...doc, can_edit: true });
  expect(document.querySelector('[data-chat]')).toBeNull();
  await click(named('button', labels.docPage.chat));
  const chat = document.querySelector('[data-chat]');
  expect(chat?.getAttribute('data-chat')).toBe('true');
  await click(named('button', labels.docPage.chat));
  expect(document.querySelector('[data-chat]')).toBe(chat);
  expect(chat?.getAttribute('data-chat')).toBe('false');
});

test('the header menu of a file lists each download, and each row saves its own file', async () => {
  await open(file);
  await openHeaderMenu();
  expect(rows()).toEqual([
    ['FilePptIcon', labels.downloadAs.pptx, false],
    ['FilePdfIcon', labels.downloadAs.pdf, false],
    ['FileZipIcon', labels.downloadZip, false],
  ]);
  await pick(labels.downloadAs.pptx);
  await openHeaderMenu();
  await pick(labels.downloadAs.pdf);
  expect(actions).toEqual(['file Pitch.pptx', 'file Pitch.pdf']);
});

test('the ⋯ menu of a doc lists its downloads: the Markdown, the printed PDF, the zip', async () => {
  await open(doc);
  await openPageMenu();
  expect(rows()).toEqual([
    ['FileMdIcon', labels.downloadAs.md, false],
    ['FilePdfIcon', labels.downloadAs.pdf, false],
    ['FileZipIcon', labels.downloadZip, false],
  ]);
  await pick(labels.downloadAs.md);
  await openPageMenu();
  await pick(labels.downloadAs.pdf);
  expect(actions).toEqual(['file index.md', 'print']);
});

for (const [layout, item, openMenu] of [
  ['header', file, openHeaderMenu],
  ['⋯', doc, openPageMenu],
] as const) {
  test(`the zip row of the ${layout} menu waits while its zip builds`, async () => {
    await open(item);
    await openMenu();
    await pick(labels.downloadZip);
    await openMenu();
    expect(rows().filter(([, , disabled]) => disabled)).toEqual([['FileZipIcon', labels.downloadZip, true]]);
    await act(async () => zipDone());
    expect(rows().some(([, , disabled]) => disabled)).toBe(false);
    expect(actions).toEqual(['zip 2']);
  });
}

for (const htmlZip of [false, true]) {
  test(`a deck lists its own exports (${htmlZip ? 'HTML as a zip' : 'one HTML file'})`, async () => {
    deck = { run: (format) => actions.push(`deck ${format}`), busy: false, htmlZip };
    await open(slides);
    await openPageMenu();
    expect(rows()).toEqual([
      ['FilePptIcon', deckLabels.pptx, false],
      ['FilePdfIcon', deckLabels.pdf, false],
      ['FilePdfIcon', deckLabels.pdfNotes, false],
      ['FileImageIcon', deckLabels.png, false],
      htmlZip ? ['FileZipIcon', deckLabels.htmlZip, false] : ['FileHtmlIcon', deckLabels.html, false],
    ]);
    await pick(deckLabels.pdfNotes);
    expect(actions).toEqual(['deck pdfNotes']);
  });
}

test('every deck row waits while an export runs', async () => {
  deck = { run: () => {}, busy: true, htmlZip: false };
  await open(slides);
  await openPageMenu();
  expect(rows().map(([, , disabled]) => disabled)).toEqual([true, true, true, true, true]);
});

test('one download is a button that saves at once, with no menu', async () => {
  await open(fixture('file', 'Report.pdf', ['Report.pdf'], 'pdf'));
  await openHeaderMenu();
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(actions).toEqual(['file Report.pdf']);
});
