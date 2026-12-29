import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

// A Markdown file in the two full viewers (the Files viewer, the session panel's FileViewer) is the doc:
// read and edited in place, saved through the file's own source, its links open.
const browser = new Window({ url: 'http://localhost' });
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Text', 'Document', 'MutationObserver', 'DOMParser', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'Range', 'DOMRect', 'NodeFilter', 'ShadowRoot', 'getComputedStyle', 'ClipboardEvent', 'Blob', 'File'] as const) {
  const value = key === 'window' ? browser : key === 'document' ? browser.document : key === 'getComputedStyle' ? browser.getComputedStyle.bind(browser) : browser[key];
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, 'ResizeObserver', { value: class { observe() {} unobserve() {} disconnect() {} }, configurable: true });

const { FileContentRenderer } = await import('./file-content-renderer');
const { FileSourceProvider } = await import('./file-source');
const { FileViewer } = await import('./file-viewer');
const { TooltipProvider } = await import('../../primitives/tooltip');
const { useFilePreviewStore } = await import('../../internal/stores/file-preview-store');
type FileSource = import('./file-source').FileSource;

const PATH = '/workspace/notes/plan.md';
const FILE = '---\nowner: synthetic\n---\n# Plan\n\nSee [the site](https://example.com).\n\nLast line.\n';
let fileText = FILE;
let writes: { path: string; text: string }[] = [];

// One object per file text, as a query cache returns: a new object is a new revision of the file.
let read = { type: 'text' as const, content: fileText };
const current = () => (read.content === fileText ? read : (read = { type: 'text', content: fileText }));
const source: FileSource = {
  id: 'markdown-doc',
  useFileContent: () => ({ data: current(), isLoading: false, error: null, refetch: async () => ({ data: current() }) }),
  useBinaryBlob: () => ({ blobUrl: null, blob: null, isLoading: false, error: null }),
  download: async () => undefined,
  upload: async () => undefined,
  save: async (path, file) => {
    const text = await file.text();
    writes.push({ path, text });
    fileText = text;
  },
};

let root: Root | null = null;
let host: HTMLElement;
beforeEach(() => {
  fileText = FILE;
  writes = [];
  host = document.createElement('div');
  document.body.append(host);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host.remove();
});

async function mount(props: { filePath?: string; readOnly?: boolean; docMarkdown?: boolean }) {
  root ??= createRoot(host);
  await act(async () => root!.render(<FileSourceProvider value={source}><FileContentRenderer filePath={PATH} docMarkdown {...props} /></FileSourceProvider>));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  return host.querySelector('.ProseMirror') as HTMLElement | null;
}

async function typeAfter(text: string, key: string) {
  const node = [...host.querySelectorAll('.ProseMirror p')].flatMap((p) => [...p.childNodes]).find((n) => n.textContent?.includes(text))!;
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.collapse(node, node.textContent!.indexOf(text) + text.length);
  await act(async () => void document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
}

const saveButton = () => host.querySelector('button[title="Save (⌘S)"]') as HTMLButtonElement | null;
const tabs = () => [...host.querySelectorAll('[role="tab"]')].map((tab) => `${tab.textContent}:${tab.getAttribute('aria-selected')}`);

describe('a Markdown file in the Files viewer is the doc editor', () => {
  test('edit, Save, reopen: the file holds the change and nothing else moved', async () => {
    const editor = (await mount({}))!;
    expect(tabs()).toEqual(['Viewing:true', 'Editing:false']);
    expect(saveButton()).toBeNull();
    await typeAfter('Last line', '!');
    expect(tabs()).toEqual(['Viewing:false', 'Editing:true']);
    expect(editor.getAttribute('contenteditable')).toBe('true');
    await act(async () => {
      saveButton()!.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(writes).toEqual([{ path: PATH, text: FILE.replace('Last line.', 'Last line!.') }]);
    expect(saveButton()).toBeNull();

    await act(async () => root!.unmount());
    root = null;
    const reopened = (await mount({}))!;
    expect(reopened.textContent).toContain('Last line!.');
    expect(tabs()).toEqual(['Viewing:true', 'Editing:false']);
  });

  test('a read-only file reads as the doc with no mode, no Save, and typing changes nothing', async () => {
    const editor = (await mount({ readOnly: true }))!;
    expect(editor.querySelector('h1')?.textContent).toBe('Plan');
    expect(tabs()).toEqual([]);
    expect(editor.getAttribute('contenteditable')).toBe('false');
    await typeAfter('Last line', 'x');
    expect(editor.getAttribute('contenteditable')).toBe('false');
    expect(saveButton()).toBeNull();
    expect(writes).toEqual([]);
  });

  test('Source stays selected for this file, and the next file opens in Preview', async () => {
    const choice = (label: 'Preview' | 'Source') =>
      host.querySelector<HTMLButtonElement>(`button[role="radio"][aria-label="${label}"]`);
    expect(await mount({})).not.toBeNull();
    expect(choice('Preview')?.getAttribute('aria-checked')).toBe('true');
    const sourceChoice = choice('Source');
    expect(sourceChoice?.getAttribute('aria-checked')).toBe('false');
    await act(async () => sourceChoice?.click());

    expect(await mount({})).toBeNull();
    expect(choice('Source')?.getAttribute('aria-checked')).toBe('true');
    expect(choice('Preview')?.getAttribute('aria-checked')).toBe('false');

    expect(await mount({ filePath: '/workspace/notes/next.md' })).not.toBeNull();
    expect(choice('Preview')?.getAttribute('aria-checked')).toBe('true');
    expect(choice('Source')?.getAttribute('aria-checked')).toBe('false');
  });

  test('an embedded render (no docMarkdown) keeps the light Markdown renderer', async () => {
    expect(await mount({ docMarkdown: false })).toBeNull();
    expect(host.querySelector('.kortix-markdown h1')?.textContent).toBe('Plan');
  });
});

describe("the session panel's FileViewer reads a Markdown file as the doc", () => {
  test('read-only doc: no mode, and a sibling link opens the sibling file', async () => {
    useFilePreviewStore.setState({ isOpen: false, filePath: null });
    root = createRoot(host);
    await act(async () => root!.render(<TooltipProvider><FileViewer docMarkdown fileName="plan.md" path={PATH} content={'---\nowner: synthetic\n---\n# Plan\n\nSee [the notes](notes.md).\n'} /></TooltipProvider>));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const editor = host.querySelector('.ProseMirror')!;
    expect(editor.querySelector('h1')?.textContent).toBe('Plan');
    expect(editor.getAttribute('contenteditable')).toBe('false');
    expect(tabs()).toEqual([]);
    await act(async () => void editor.querySelector('a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })));
    expect(useFilePreviewStore.getState().filePath).toBe('/workspace/notes/notes.md');
  });
});
