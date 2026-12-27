import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

// A real React editor pane in a DOM, as in the app: the doc's mode, its links and its menus.
const browser = new Window({ url: 'http://localhost' });
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Text', 'Document', 'MutationObserver', 'DOMParser', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'Range', 'DOMRect', 'NodeFilter', 'ShadowRoot', 'getComputedStyle', 'ClipboardEvent'] as const) {
  const value = key === 'window' ? browser : key === 'document' ? browser.document : key === 'getComputedStyle' ? browser.getComputedStyle.bind(browser) : browser[key];
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, 'ResizeObserver', { value: class { observe() {} unobserve() {} disconnect() {} }, configurable: true });

// A diagram's picture needs a real browser: here it is its actions only (Edit / Done).
mock.module('../../primitives/mermaid-renderer', () => ({
  MermaidRenderer: ({ actions }: { actions?: ReactNode }) => <div className="kx-diagram-picture">{actions}</div>,
}));

const { MarkdownDoc } = await import('./markdown-doc');
const { useFilePreviewStore } = await import('../../internal/stores/file-preview-store');

// Synthetic: a front matter block, every block kind the acceptance names, a web link and a file link.
const HEAD = '---\ntitle: Synthetic plan\ntags: demo\n---\n';
const BODY = [
  '# Launch plan',
  '',
  'Intro with a [web link](https://example.com/docs) and a [sibling file](notes/other.md).',
  '',
  '- first item',
  '- second item',
  '',
  '| Name | Value |',
  '| --- | --- |',
  '| alpha | 1 |',
  '',
  '```ts',
  'const answer = 42;',
  '```',
  '',
  'Closing paragraph.',
  '',
].join('\n');
const FILE = HEAD + BODY;

let root: Root | null = null;
let host: HTMLElement;
let opened: string[] = [];

beforeEach(() => {
  opened = [];
  Object.defineProperty(browser, 'open', { value: (url: string) => void opened.push(url), configurable: true, writable: true });
  useFilePreviewStore.setState({ isOpen: false, filePath: null });
  host = document.createElement('div');
  document.body.append(host);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host.remove();
});

async function mount(props: { value: string; onChange?: (next: string) => void; documentPath?: string }) {
  root = createRoot(host);
  await act(async () => root!.render(<MarkdownDoc {...props} />));
  // `immediatelyRender: false`: the editor mounts after the first commit.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  const editor = host.querySelector('.ProseMirror') as HTMLElement;
  expect(editor).not.toBeNull();
  return editor;
}

/** A key pressed with the page's caret after `text` in the doc. */
async function typeAfter(text: string, init: KeyboardEventInit) {
  const node = [...host.querySelectorAll('.ProseMirror *')].flatMap((el) => [...el.childNodes]).find((n) => n.nodeType === 3 && n.textContent?.includes(text));
  expect(node).toBeDefined();
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.collapse(node!, node!.textContent!.indexOf(text) + text.length);
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  await act(async () => void document.body.dispatchEvent(event));
  return event;
}

/**
 * A click; true when the doc took it (opened the link itself). The browser's own
 * activation is then cancelled: happy-dom follows a link inside contenteditable,
 * which a browser never does.
 */
async function click(element: Element, init: MouseEventInit = {}) {
  let took = false;
  const after = (event: Event) => {
    took = event.defaultPrevented;
    event.preventDefault();
  };
  document.addEventListener('click', after, { once: true });
  await act(async () => void element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init })));
  return took;
}

const tabs = () => [...host.querySelectorAll('[role="tab"]')].map((tab) => `${tab.textContent}:${tab.getAttribute('aria-selected')}`);

describe('MarkdownDoc: a Markdown file read and edited as a doc', () => {
  test('renders the front matter as a card and headings, lists, a table, code and links as the doc', async () => {
    const editor = await mount({ value: FILE, onChange: () => {} });
    expect(host.textContent).toContain('Synthetic plan');
    expect(editor.querySelector('h1')?.textContent).toBe('Launch plan');
    expect([...editor.querySelectorAll('ul li')].map((li) => li.textContent)).toEqual(['first item', 'second item']);
    expect([...editor.querySelectorAll('table td')].map((td) => td.textContent)).toEqual(['alpha', '1']);
    expect(editor.querySelector('pre code')?.textContent).toBe('const answer = 42;');
    expect([...editor.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['https://example.com/docs', 'notes/other.md']);
    // The front matter is the card, never a heading or a rule in the doc.
    expect(editor.textContent).not.toContain('title:');
  });

  test('a file opens in Viewing: not editable, and a click on a link opens it in a new tab', async () => {
    const changes: string[] = [];
    const editor = await mount({ value: FILE, onChange: (next) => changes.push(next) });
    expect(tabs()).toEqual(['Viewing:true', 'Editing:false']);
    expect(editor.getAttribute('contenteditable')).toBe('false');
    expect(await click(editor.querySelector('a[href^="https"]')!)).toBe(true);
    expect(opened).toEqual(['https://example.com/docs']);
    expect(changes).toEqual([]);
  });

  test('a link to a workspace file opens that file, relative to the document', async () => {
    const editor = await mount({ value: FILE, onChange: () => {}, documentPath: '/workspace/plans/launch.md' });
    await click(editor.querySelector('a[href="notes/other.md"]')!);
    expect(useFilePreviewStore.getState().filePath).toBe('/workspace/plans/notes/other.md');
    expect(opened).toEqual([]);
  });

  test("an agent's file link (sandbox:, file:, computer:) opens that file; outside the sandbox roots it is no link", async () => {
    for (const href of ['sandbox:/workspace/notes.md', 'file:///workspace/notes.md', 'computer:/workspace/notes.md']) {
      useFilePreviewStore.setState({ filePath: null });
      const editor = await mount({ value: `[sibling](${href})\n`, onChange: () => {}, documentPath: '/workspace/plans/launch.md' });
      expect(editor.querySelector('a')?.getAttribute('href')).toBe(href);
      await click(editor.querySelector('a')!);
      expect(useFilePreviewStore.getState().filePath).toBe('/workspace/notes.md');
      await act(async () => root?.unmount());
    }
    // `sandbox:workspace/notes.md` names no absolute path: it would open beside the document, not at the root.
    for (const href of ['sandbox:/etc/passwd', 'file:///workspace/../etc/passwd', 'sandbox:workspace/notes.md', 'javascript:alert(1)']) {
      const editor = await mount({ value: `[outside](${href})\n`, onChange: () => {}, documentPath: '/workspace/plans/launch.md' });
      expect(editor.querySelector('a')).toBeNull();
      await act(async () => root?.unmount());
    }
    expect(opened).toEqual([]);
  });

  test('typing while reading switches to Editing and types there; the rest of the file keeps its bytes', async () => {
    const changes: string[] = [];
    const editor = await mount({ value: FILE, onChange: (next) => changes.push(next) });
    const event = await typeAfter('Closing paragraph', { key: '!' });
    expect(event.defaultPrevented).toBe(true);
    expect(tabs()).toEqual(['Viewing:false', 'Editing:true']);
    expect(editor.getAttribute('contenteditable')).toBe('true');
    expect(changes.at(-1)).toBe(FILE.replace('Closing paragraph.', 'Closing paragraph!.'));
  });

  test('a bold, italic or struck URL keeps its formatting when the line around it is edited', async () => {
    const line = '[**https://example.com/a**](https://example.com/a), [*https://example.com/b*](https://example.com/b) and [~~https://example.com/c~~](https://example.com/c) nearby.\n';
    const changes: string[] = [];
    await mount({ value: line, onChange: (next) => changes.push(next) });
    await typeAfter('nearby', { key: '!' });
    expect(changes.at(-1)).toBe(line.replace('nearby.', 'nearby!.'));
  });

  test('a URL with text right after it keeps its link when the line around it is edited', async () => {
    const line = '[https://example.com/guide](https://example.com/guide)Suffix nearby.\n';
    const changes: string[] = [];
    await mount({ value: line, onChange: (next) => changes.push(next) });
    await typeAfter('nearby', { key: '!' });
    expect(changes.at(-1)).toBe(line.replace('nearby.', 'nearby!.'));
  });

  test('⌘/Ctrl+number, other shortcuts and Space (scroll) pass through to the browser: no switch, nothing typed', async () => {
    const changes: string[] = [];
    const editor = await mount({ value: FILE, onChange: (next) => changes.push(next) });
    for (const init of [{ key: '1', metaKey: true }, { key: '2', ctrlKey: true }, { key: 'c', metaKey: true }, { key: '3', altKey: true }, { key: ' ' }]) {
      const event = await typeAfter('Closing paragraph', init);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(tabs()).toEqual(['Viewing:true', 'Editing:false']);
    expect(editor.getAttribute('contenteditable')).toBe('false');
    expect(changes).toEqual([]);
  });

  test('Editing: a click on a link places the caret; ⌘-click opens it', async () => {
    const editor = await mount({ value: FILE, onChange: () => {} });
    await click(host.querySelectorAll('[role="tab"]')[1]!);
    expect(tabs()).toEqual(['Viewing:false', 'Editing:true']);
    expect(editor.getAttribute('contenteditable')).toBe('true');
    const link = editor.querySelector('a[href^="https"]')!;
    expect(await click(link)).toBe(false);
    expect(opened).toEqual([]);
    expect(await click(link, { metaKey: true })).toBe(true);
    expect(await click(link, { ctrlKey: true })).toBe(true);
    expect(opened).toEqual(['https://example.com/docs', 'https://example.com/docs']);
    // And back to Viewing: a plain click opens again.
    await click(host.querySelectorAll('[role="tab"]')[0]!);
    expect(editor.getAttribute('contenteditable')).toBe('false');
    expect(await click(link)).toBe(true);
  });

  test("a code block's controls follow the mode: its language is a field in Editing, a caption in Viewing", async () => {
    const changes: string[] = [];
    const editor = await mount({ value: FILE, onChange: (next) => changes.push(next) });
    const caption = () => editor.querySelector('.kx-code figcaption')!;
    expect(caption().querySelector('input')).toBeNull();
    expect(caption().textContent).toContain('ts');
    await click(host.querySelectorAll('[role="tab"]')[1]!);
    expect((caption().querySelector('input') as HTMLInputElement | null)?.value).toBe('ts');
    await click(host.querySelectorAll('[role="tab"]')[0]!);
    expect(caption().querySelector('input')).toBeNull();
    // Typing while reading lands in Editing with the controls on too.
    await typeAfter('Closing paragraph', { key: '!' });
    expect((caption().querySelector('input') as HTMLInputElement | null)?.value).toBe('ts');
    // Switching modes changes no byte of the file.
    expect(changes).toEqual([FILE.replace('Closing paragraph.', 'Closing paragraph!.')]);
  });

  test("a diagram's source, opened to edit it, closes in Viewing", async () => {
    const editor = await mount({ value: '```mermaid\ngraph TD; A-->B\n```\n', onChange: () => {} });
    const source = () => editor.querySelector('.kx-code') as HTMLElement;
    expect(editor.querySelector('.kx-diagram button')).toBeNull();
    await click(host.querySelectorAll('[role="tab"]')[1]!);
    await click(editor.querySelector('.kx-diagram button')!);
    expect(source().hidden).toBe(false);
    await click(host.querySelectorAll('[role="tab"]')[0]!);
    expect(source().hidden).toBe(true);
    expect(editor.querySelector('.kx-diagram button')).toBeNull();
  });

  test('Editing: the caret in a link shows its menu: Open opens it, Remove keeps the text without the link', async () => {
    const changes: string[] = [];
    const editor = await mount({ value: FILE, onChange: (next) => changes.push(next) });
    await click(host.querySelectorAll('[role="tab"]')[1]!);
    const tiptap = (editor as HTMLElement & { editor: import('@tiptap/core').Editor }).editor;
    let inLink = -1;
    tiptap.state.doc.descendants((node, pos) => {
      if (inLink < 0 && node.isText && node.text === 'web link') inLink = pos + 2;
    });
    await act(async () => void tiptap.chain().focus().setTextSelection(inLink).run());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const menuButton = (label: string) => document.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement;
    expect(menuButton('Edit link')).not.toBeNull();
    await act(async () => menuButton('Open link').click());
    expect(opened).toEqual(['https://example.com/docs']);
    await act(async () => menuButton('Remove link').click());
    expect(changes.at(-1)).toBe(FILE.replace('[web link](https://example.com/docs)', 'web link'));
  });

  test('read-only: readable, links open, and no mode, edit or typing can change it', async () => {
    const editor = await mount({ value: FILE });
    expect(tabs()).toEqual([]);
    expect(editor.getAttribute('contenteditable')).toBe('false');
    expect(editor.querySelector('h1')?.textContent).toBe('Launch plan');
    const event = await typeAfter('Closing paragraph', { key: 'x' });
    expect(event.defaultPrevented).toBe(false);
    expect(editor.getAttribute('contenteditable')).toBe('false');
    expect(editor.textContent).toContain('Closing paragraph.');
    expect(await click(editor.querySelector('a[href^="https"]')!)).toBe(true);
    expect(opened).toEqual(['https://example.com/docs']);
  });

  test('an empty file opens in Editing, to write in', async () => {
    const editor = await mount({ value: '', onChange: () => {} });
    expect(tabs()).toEqual(['Viewing:false', 'Editing:true']);
    expect(editor.getAttribute('contenteditable')).toBe('true');
  });
});
