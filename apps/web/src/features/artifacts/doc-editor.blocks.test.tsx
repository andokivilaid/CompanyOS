import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import type { ArtifactDetail } from '@kortix/sdk';
import type { Editor } from '@tiptap/core';

// The toolbar at the foot of a doc and the `/` menu insert the same 12 blocks. This drives both
// through the real DocEditor and reads the document each one leaves.

// happy-dom's window under the DOM's own type.
const win = new Window({ url: 'http://localhost' }) as unknown as globalThis.Window & typeof globalThis;
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Element', 'Node', 'Text', 'Document', 'MutationObserver', 'DOMParser', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'InputEvent', 'Range', 'DOMRect', 'NodeFilter', 'ShadowRoot'] as const) {
  Object.defineProperty(globalThis, key, { value: win[key], configurable: true, writable: true });
}
Object.assign(globalThis, {
  window: win,
  getComputedStyle: win.getComputedStyle.bind(win),
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
});
win.HTMLElement.prototype.scrollIntoView = () => {};
const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useArtifactText: () => ({ data: 'Start.\n' }),
  useArtifactMutations: () => ({ save: { mutateAsync: async () => ({ entry_version: 'saved' }) } }),
}));
const { createRoot } = await import('react-dom/client');
const { DocEditor } = await import('./doc-editor');

const artifact = {
  artifact_id: 'blocks', type: 'doc', entry: 'note.md', path: '/workspace/note.md', entry_version: 'entry',
  version: { id: 'commit', view_url: 'https://example.test/note.md' },
} as ArtifactDetail;

let root: Root;
let host: HTMLElement;
let editor: Editor;
let picked: number;

beforeEach(async () => {
  host = win.document.createElement('div');
  win.document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(<DocEditor projectId="project" artifact={artifact} editable onStatus={() => {}} onReload={() => {}} page={{}} />),
  );
  // A doc page opens in Viewing: the toolbar shows while Editing.
  await act(async () => {
    host.querySelector('[role="tab"][id$="-trigger-editing"]')!.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true, button: 0 }));
  });
  editor = host.querySelector<HTMLElement & { editor: Editor }>('.tiptap')!.editor;
  picked = 0;
  host.querySelector('input[type="file"]')!.addEventListener('click', (e) => {
    e.preventDefault();
    picked++;
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  win.document.body.replaceChildren();
});

/** Put the caret at the end of the first text block of `html`. */
const start = (html: string) =>
  act(async () => {
    editor.view.focus();
    editor.commands.setContent(html);
    const first = editor.state.doc.firstChild!;
    editor.commands.setTextSelection(first.content.size + 1);
  });
const toolbar = () => [...host.querySelectorAll<HTMLButtonElement>('[role="toolbar"] button')];
const tool = (label: string) => toolbar().find((b) => b.getAttribute('aria-label') === label)!;
const menu = () => win.document.querySelector('[role="listbox"]');
const options = () => [...(menu()?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
const optionLabels = () => options().map((o) => o.querySelector('span')!.textContent);
const option = (label: string) => options().find((o) => o.querySelector('span')!.textContent === label)!;
const press = (key: string) =>
  act(async () => {
    editor.view.dom.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
const click = (el: HTMLElement) => act(async () => el.click());

const row = (type: string) => ({ type: 'tableRow', content: [{ type }, { type }, { type }] });
const list = (type: string, item: string) => ({ type, content: [{ type: item, content: [{ type: 'paragraph' }] }] });
/** `first`: what the document starts with after the block goes into an empty line; none: the file picker opens. */
const BLOCKS: { tool: string; slash: string; alias: string; first?: object }[] = [
  { tool: 'Heading 1', slash: 'Heading 1', alias: 'title', first: { type: 'heading', attrs: { level: 1 } } },
  { tool: 'Heading 2', slash: 'Heading 2', alias: 'subtitle', first: { type: 'heading', attrs: { level: 2 } } },
  { tool: 'Heading 3', slash: 'Heading 3', alias: 'h3', first: { type: 'heading', attrs: { level: 3 } } },
  { tool: 'Bulleted list', slash: 'Bulleted list', alias: 'unordered', first: list('bulletList', 'listItem') },
  { tool: 'Numbered list', slash: 'Numbered list', alias: 'ordered', first: list('orderedList', 'listItem') },
  { tool: 'Checklist', slash: 'Task list', alias: 'todo', first: list('taskList', 'taskItem') },
  { tool: 'Image or video', slash: 'Image or video…', alias: 'photo' },
  { tool: 'Table', slash: 'Table', alias: 'grid', first: { type: 'table', content: [row('tableHeader'), row('tableCell'), row('tableCell')] } },
  { tool: 'Code block', slash: 'Code block', alias: 'snippet', first: { type: 'codeBlock' } },
  { tool: 'Diagram', slash: 'Diagram', alias: 'mermaid', first: { type: 'codeBlock', attrs: { language: 'mermaid' }, content: [{ type: 'text', text: 'flowchart LR\n  A[Start] --> B[Finish]' }] } },
  { tool: 'Quote', slash: 'Quote', alias: 'citation', first: { type: 'blockquote', content: [{ type: 'paragraph' }] } },
  { tool: 'Divider', slash: 'Divider', alias: 'separator', first: { type: 'horizontalRule' } },
];

test('both list the same 12 blocks in four groups, each with its own labels', async () => {
  expect(toolbar().map((b) => b.getAttribute('aria-label'))).toEqual(BLOCKS.map((b) => b.tool));
  expect(host.querySelectorAll('[role="toolbar"] > span[aria-hidden]')).toHaveLength(3);
  await start('<p>/</p>');
  expect(optionLabels()).toEqual(BLOCKS.map((b) => b.slash));
  expect(menu()!.querySelectorAll('[role="separator"]')).toHaveLength(3);
  expect(options().map((o) => o.querySelector('kbd')?.textContent ?? null)).toEqual([
    'Ctrl+Alt+1', 'Ctrl+Alt+2', 'Ctrl+Alt+3', 'Ctrl+Shift+8', 'Ctrl+Shift+7', 'Ctrl+Shift+9', null, null, 'Ctrl+Alt+C', null, 'Ctrl+Shift+B', null,
  ]);
});

describe.each(BLOCKS)('$slash', ({ tool: toolLabel, slash, alias, first }) => {
  test('the toolbar and the slash menu leave the same document and caret', async () => {
    await start('<p></p>');
    await click(tool(toolLabel));
    const fromToolbar = editor.getJSON();
    const caret = editor.state.selection.toJSON();
    const pickedByToolbar = picked;

    await start('<p>/</p>');
    await click(option(slash));
    expect(options().length).toBe(0);
    expect(editor.getJSON()).toEqual(fromToolbar);
    expect(editor.state.selection.toJSON()).toEqual(caret);
    if (first) {
      expect(fromToolbar.content![0]).toMatchObject(first);
      expect(picked).toBe(0);
    } else {
      // Media: the file picker opens, the document only loses the typed slash.
      expect([pickedByToolbar, picked]).toEqual([1, 2]);
      expect(editor.getText().trim()).toBe('');
    }
  });

  test('the slash menu finds it by another word; ↓ and Enter pick it and remove only what was typed', async () => {
    await start('<p>Keep x</p>');
    await act(async () => editor.commands.deleteRange({ from: 6, to: 7 }));
    await click(tool(toolLabel));
    const fromToolbar = editor.getJSON();

    await start(`<p>Keep /${alias}</p>`);
    const at = optionLabels().indexOf(slash);
    expect(at).toBeGreaterThanOrEqual(0);
    for (let i = 0; i < at; i++) await press('ArrowDown');
    expect(options()[at].getAttribute('aria-selected')).toBe('true');
    await press('Enter');
    expect(editor.getJSON()).toEqual(fromToolbar);
  });
});

test.each([1, 2, 3])('on a heading %i line the toolbar turns it back into text, the slash menu keeps it', async (level) => {
  const label = `Heading ${level}`;
  await start(`<h${level}>Name</h${level}>`);
  expect(tool(label).getAttribute('aria-pressed')).toBe('true');
  await click(tool(label));
  expect(editor.state.doc.firstChild!.type.name).toBe('paragraph');
  expect(editor.state.doc.firstChild!.textContent).toBe('Name');

  await start(`<h${level}>Name /</h${level}>`);
  await click(option(label));
  expect(editor.state.doc.firstChild!.type.name).toBe('heading');
  expect(editor.state.doc.firstChild!.attrs.level).toBe(level);
  expect(editor.state.doc.firstChild!.textContent).toBe('Name ');
});

test('the toolbar presses the buttons of the blocks the caret is in, and blocks a table in a table', async () => {
  const pressed = () => toolbar().filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.getAttribute('aria-label'));
  for (const [html, want] of [
    ['<p>Text</p>', []],
    ['<h2>Text</h2>', ['Heading 2']],
    ['<ul><li><p>Text</p></li></ul>', ['Bulleted list']],
    ['<ol><li><p>Text</p></li></ol>', ['Numbered list']],
    ['<ul data-type="taskList"><li data-type="taskItem"><p>Text</p></li></ul>', ['Checklist']],
    ['<pre><code>Text</code></pre>', ['Code block']],
    ['<pre><code class="language-mermaid">Text</code></pre>', ['Code block']],
    ['<blockquote><p>Text</p></blockquote>', ['Quote']],
    ['<table><tbody><tr><td><p>Text</p></td></tr></tbody></table>', ['Table']],
  ] as const) {
    await act(async () => {
      editor.commands.setContent(html);
      let at = 0;
      editor.state.doc.descendants((node, pos) => {
        if (node.isText && !at) at = pos;
      });
      editor.commands.setTextSelection(at);
    });
    expect(pressed()).toEqual([...want]);
    expect(tool('Table').disabled).toBe(want[0] === 'Table');
  }
});

test('a toolbar click gives the keyboard back to the document', async () => {
  await start('<p>Text</p>');
  const button = tool('Quote');
  await act(async () => button.focus());
  expect(editor.view.hasFocus()).toBe(false);
  await click(button);
  await act(() => new Promise<void>((resolve) => win.requestAnimationFrame(() => resolve())));
  expect(editor.view.hasFocus()).toBe(true);
});

test('a toolbar block applies to every selected paragraph', async () => {
  await act(async () => {
    editor.commands.setContent('<p>One</p><p>Two</p>');
    editor.commands.selectAll();
  });
  await click(tool('Bulleted list'));
  const [bullets] = editor.getJSON().content!;
  expect(bullets.type).toBe('bulletList');
  expect(bullets.content).toHaveLength(2);
});
