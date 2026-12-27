import { afterEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { ArtifactDetail } from '@kortix/sdk';

// The doc page: it opens a doc to read (Viewing), typing starts Editing, links open while reading.
const browser = new Window({ url: 'http://localhost' });
for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Element', 'Node', 'Text', 'Document', 'MutationObserver', 'DOMParser', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'InputEvent', 'Range', 'DOMRect', 'NodeFilter', 'ShadowRoot'] as const) {
  Object.defineProperty(globalThis, key, { value: key === 'window' ? browser : key === 'document' ? browser.document : browser[key], configurable: true, writable: true });
}
Object.assign(globalThis, { getComputedStyle: browser.getComputedStyle.bind(browser), requestAnimationFrame: browser.requestAnimationFrame.bind(browser), cancelAnimationFrame: browser.cancelAnimationFrame.bind(browser), IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(globalThis, 'ResizeObserver', { value: class { observe() {} unobserve() {} disconnect() {} }, configurable: true });
browser.HTMLElement.prototype.scrollIntoView = () => {};

const DOC = '# Synthetic doc\n\nRead the [guide](https://example.com/guide) first.\n\nLast line.\n';
let markdown = DOC;
const saved: string[] = [];
const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useArtifactText: () => ({ data: markdown }),
  useArtifactMutations: () => ({
    save: {
      mutateAsync: async ({ files }: { files: Record<string, { content: string }> }) => {
        saved.push(files['note.md']!.content);
        return { entry_version: `saved-${saved.length}` };
      },
    },
  }),
}));
const { DocEditor } = await import('./doc-editor');

const opened: string[] = [];
Object.defineProperty(browser, 'open', { value: (url: string) => void opened.push(url), configurable: true, writable: true });
const container = browser.document.createElement('div');
browser.document.body.append(container);
let root = createRoot(container as unknown as HTMLElement);
afterEach(async () => {
  browser.document.getSelection()?.removeAllRanges();
  await act(async () => root.unmount());
  container.replaceChildren();
  root = createRoot(container as unknown as HTMLElement);
  saved.length = 0;
  opened.length = 0;
  markdown = DOC;
});
const artifact = (id: string) => ({ artifact_id: id, type: 'doc', entry: 'note.md', path: '/workspace/note.md', entry_version: 'entry', version: { id: 'commit', view_url: 'https://example.test/note.md' } }) as ArtifactDetail;

async function open(id: string, editable: boolean) {
  await act(async () => root.render(<DocEditor projectId="project" artifact={artifact(id)} editable={editable} page={{}} onStatus={() => {}} onReload={() => {}} />));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 25)));
  return container.querySelector('.ProseMirror') as unknown as HTMLElement;
}
const tabs = () => [...container.querySelectorAll('[role="tab"]')].map((tab) => `${tab.textContent}:${tab.getAttribute('aria-selected')}`);

/** A click; true when the doc took it. happy-dom follows a link inside contenteditable, which a browser never does: cancelled. */
type Keys = { metaKey?: boolean; ctrlKey?: boolean };
async function click(element: Element, init: Keys = {}) {
  let took = false;
  browser.document.addEventListener('click', (event) => {
    took = event.defaultPrevented;
    event.preventDefault();
  }, { once: true });
  await act(async () => void element.dispatchEvent(new browser.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init }) as never));
  return took;
}

async function press(init: Keys & { key: string }, after = 'Last line') {
  const node = [...container.querySelectorAll('.ProseMirror p')].flatMap((p) => [...p.childNodes]).find((n) => n.textContent?.includes(after))!;
  const selection = browser.document.getSelection()!;
  selection.removeAllRanges();
  selection.collapse(node as never, node.textContent!.indexOf(after) + after.length);
  const event = new browser.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  await act(async () => void browser.document.body.dispatchEvent(event));
  return event;
}

test('a doc opens in Viewing; a click on a link opens it in a new tab', async () => {
  const editor = await open('view', true);
  expect(tabs()).toEqual(['Viewing:true', 'Editing:false']);
  expect(editor.getAttribute('contenteditable')).toBe('false');
  expect(await click(editor.querySelector('a')!)).toBe(true);
  expect(opened).toEqual(['https://example.com/guide']);
  expect(saved).toEqual([]);
});

test('typing while reading switches to Editing, and ⌘S saves the doc with only that change', async () => {
  const editor = await open('type', true);
  expect((await press({ key: '!' })).defaultPrevented).toBe(true);
  expect(tabs()).toEqual(['Viewing:false', 'Editing:true']);
  expect(editor.getAttribute('contenteditable')).toBe('true');
  // Editing: a plain click on a link is the caret's, ⌘-click opens it.
  expect(await click(editor.querySelector('a')!)).toBe(false);
  expect(await click(editor.querySelector('a')!, { metaKey: true })).toBe(true);
  expect(opened).toEqual(['https://example.com/guide']);
  await act(async () => {
    browser.dispatchEvent(new browser.KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  expect(saved).toEqual([DOC.replace('Last line.', 'Last line!.')]);
});

test('⌘/Ctrl+number keys reach the browser: the doc stays in Viewing and unchanged', async () => {
  const editor = await open('shortcut', true);
  for (const init of [{ key: '1', metaKey: true }, { key: '4', ctrlKey: true }]) expect((await press(init)).defaultPrevented).toBe(false);
  expect(tabs()).toEqual(['Viewing:true', 'Editing:false']);
  expect(editor.getAttribute('contenteditable')).toBe('false');
});

test('a doc the person may not edit reads only: no mode, and typing changes nothing', async () => {
  const editor = await open('read-only', false);
  expect(tabs()).toEqual([]);
  expect(editor.getAttribute('contenteditable')).toBe('false');
  expect((await press({ key: 'x' })).defaultPrevented).toBe(false);
  expect(editor.textContent).toContain('Last line.');
  expect(await click(editor.querySelector('a')!)).toBe(true);
  expect(opened).toEqual(['https://example.com/guide']);
});

test('a new, empty doc opens in Editing', async () => {
  markdown = '';
  const editor = await open('empty', true);
  expect(tabs()).toEqual(['Viewing:false', 'Editing:true']);
  expect(editor.getAttribute('contenteditable')).toBe('true');
});

test("a code block's controls follow the mode, and switching modes saves nothing", async () => {
  markdown = `${DOC}\n\`\`\`ts\nconst answer = 42;\n\`\`\`\n`;
  const editor = await open('code', true);
  const languageField = () => editor.querySelector('.kx-code figcaption input') as HTMLInputElement | null;
  expect(languageField()).toBeNull();
  await click(editor.ownerDocument.querySelectorAll('[role="tab"]')[1]!);
  expect(languageField()?.value).toBe('ts');
  await click(editor.ownerDocument.querySelectorAll('[role="tab"]')[0]!);
  expect(languageField()).toBeNull();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 25)));
  expect(saved).toEqual([]);
});
