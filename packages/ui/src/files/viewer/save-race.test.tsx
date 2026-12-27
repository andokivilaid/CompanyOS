import { afterAll, afterEach, expect, jest, mock, spyOn, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { EditorView } from '@codemirror/view';

import type { FileSource } from './file-source';

/**
 * Two writers and one open editor (KRTX-5936): the real viewer and CodeMirror
 * editor over a file that takes a write only at the revision it names. The
 * other writer's text is shown, or the next save is refused; it is never
 * overwritten. Every case runs on a plain source and on the repository's own
 * (`useProjectFileSource`), over its real client and an API that answers here.
 */

const browser = new Window({ url: 'http://localhost/' });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browser, document: browser.document, navigator: browser.navigator,
  HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node, Range: browser.Range,
  MutationObserver: browser.MutationObserver, getComputedStyle: browser.getComputedStyle.bind(browser),
  requestAnimationFrame: browser.requestAnimationFrame.bind(browser), cancelAnimationFrame: browser.cancelAnimationFrame.bind(browser),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

const { EditorView: View } = await import('@codemirror/view');
// The member may write files: the permission answer this test does not fetch.
const permissions = await import('../../internal/lib/use-project-can');
mock.module('../../internal/lib/use-project-can', () => ({ ...permissions, useProjectCan: () => ({ allowed: true, isLoading: false }) }));
const { useProjectFileSource } = await import('../project/file-source');
const { ProjectFilesProvider } = await import('../project/context');
const { FileSourceProvider } = await import('./file-source');
const { FileContentRenderer } = await import('./file-content-renderer');
const { FilePreviewModal } = await import('./file-preview-modal');
await import('../editor/code-editor');

/** The file both writers edit, as its store answers a read and a write. */
interface Store {
  read: () => { content: string; revision: string };
  write: (content: string, expected: string | undefined) => { revision: string };
}
let api: Store | null = null;
const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (!api || !url.pathname.endsWith('/workspaces/p1/files/content')) return new Response('{}', { status: 500 });
  if (init?.method !== 'PUT') return Response.json({ path: 'notes.yaml', ref: 'main', ...api.read() });
  const body = JSON.parse(String(init.body)) as { content: string; expected_revision: string };
  try {
    return Response.json({ commit_sha: 'c'.repeat(40), ...api.write(body.content, body.expected_revision) });
  } catch (error) {
    return Response.json({ error: String(error) }, { status: 409 });
  }
}) as typeof fetch);
configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

function RepositorySource({ children }: { children: ReactNode }) {
  return <FileSourceProvider value={useProjectFileSource()}>{children}</FileSourceProvider>;
}

// The clock stands still but for `advanceTimersByTime`: no 2 s wait, and the editor never leaves the 200 ms after a key.
const nextTick = setImmediate;
const settle = () => act(async () => {
  for (let i = 0; i < 20; i++) {
    jest.advanceTimersByTime(0);
    await new Promise((resolve) => nextTick(resolve));
  }
});

let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  jest.useRealTimers();
});
afterAll(async () => {
  fetchSpy.mockRestore();
  await browser.happyDOM.abort();
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

type SourceName = 'plain source' | 'repository' | 'preview modal';

/** An open editor on a file that starts as `text`, and the other writer. */
async function openEditor(text: string, from: SourceName = 'plain source') {
  jest.useFakeTimers();
  let version = 1;
  let saves = 0;
  let file = { content: text, revision: 'r1' };
  const write = (content: string) => { file = { content, revision: `r${++version}` }; };
  /** What the next reads answer, when they are not the file's current text. */
  let stale: typeof file | null = null;
  let afterSave: (() => void) | undefined;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const store: Store = {
    read: () => stale ?? file,
    write: (content, expected) => {
      saves++;
      if (expected !== file.revision) throw new Error('409 file_changed');
      write(content);
      const written = { revision: file.revision };
      afterSave?.();
      return written;
    },
  };
  api = store;
  // A second file, nobody else writes it.
  let other = { content: 'other', revision: 'o1' };
  let hold: Promise<void> | undefined;
  let holdAnswer: Promise<void> | undefined;
  const plain: FileSource = {
    id: 'plain',
    useFileContent: (path) => useQuery({
      queryKey: ['file', path],
      // `signal`: a read ends when nobody shows its file any more.
      queryFn: async ({ signal }) => { await hold; signal.throwIfAborted(); return { type: 'text' as const, ...(path === 'other.yaml' ? other : store.read()) }; },
      enabled: !!path,
      staleTime: Infinity,
    }),
    useBinaryBlob: () => ({ blobUrl: null, blob: null, isLoading: false, error: null }),
    download: async () => undefined,
    upload: async () => undefined,
    save: async (path, saved, revision) => {
      const next = await saved.text();
      if (path !== 'other.yaml') {
        const written = store.write(next, revision);
        await holdAnswer;
        return written;
      }
      if (revision !== other.revision) throw new Error('409 file_changed');
      other = { content: next, revision: 'o2' };
      return { revision: 'o2' };
    },
  };
  const container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  /** Where the preview asked to go. */
  let stepTo: string | null = null;
  const open = async (path: string) => {
    stepTo = null;
    const viewer = from !== 'preview modal' ? <FileContentRenderer filePath={path} showHeader /> : (
      <FilePreviewModal
        embedded
        selectedFilePath={path}
        panelMode="viewer"
        filePathList={['notes.yaml', 'other.yaml']}
        currentFileIndex={path === 'other.yaml' ? 1 : 0}
        onClose={() => undefined}
        onNext={() => { stepTo = 'other.yaml'; }}
        onPrev={() => { stepTo = 'notes.yaml'; }}
        source={{ ...plain, editablePreview: true }}
        renderFileIcon={() => null}
      />
    );
    await act(async () => root?.render(
      <QueryClientProvider client={queryClient}>
        {from === 'repository' ? (
          <ProjectFilesProvider value={{ projectId: 'p1', ref: 'main', defaultBranch: 'main' }}>
            <RepositorySource>{viewer}</RepositorySource>
          </ProjectFilesProvider>
        ) : (
          <FileSourceProvider value={plain}>{viewer}</FileSourceProvider>
        )}
      </QueryClientProvider>,
    ));
    await settle();
  };
  await open('notes.yaml');
  const view = (): EditorView => {
    const found = View.findFromDOM(container.querySelector<HTMLElement>('.cm-editor') ?? container);
    if (!found) throw new Error('the editor did not render');
    return found;
  };
  const keys = (next: string) => view().dispatch({ changes: { from: 0, to: view().state.doc.length, insert: next } });
  const refetch = async () => { await act(async () => { await queryClient.refetchQueries(); }); await settle(); };
  return {
    file: () => file.content,
    other: () => other.content,
    open,
    /** Holds every read from now on until the returned call. */
    holdReads: () => { const gate = Promise.withResolvers<void>(); hold = gate.promise; return async () => { hold = undefined; gate.resolve(); await settle(); }; },
    /** The next save lands, its answer waits for the returned call. */
    holdAnswer: () => { const gate = Promise.withResolvers<void>(); holdAnswer = gate.promise; return async () => { holdAnswer = undefined; gate.resolve(); await settle(); }; },
    /** A read and the next key, in one render. */
    readThenKeys: async (next: string) => {
      await act(async () => {
        queryClient.setQueryData(['file', 'notes.yaml'], { type: 'text', ...file });
        jest.advanceTimersByTime(0);
        keys(next);
      });
      await settle();
    },
    unsaved: () => [...container.querySelectorAll('button')].some((node) => node.title.startsWith('Save')),
    /** Save requests sent, refused ones included. */
    saves: () => saves,
    shown: () => view().state.doc.toString(),
    otherWriter: write,
    onceSaved: (run: () => void) => { afterSave = () => { afterSave = undefined; run(); }; },
    refetch,
    /** A read that still answers `old`: a cache, or a read that left before the save. */
    staleRefetch: async (old: string, revision: string) => { stale = { content: old, revision }; await refetch(); stale = null; },
    staleReads: (old: string, revision: string) => { stale = { content: old, revision }; },
    freshReads: () => { stale = null; },
    /** A click on the preview's "Next file" or "Previous file". */
    step: async (to: 'Next' | 'Previous') => {
      const button = [...container.querySelectorAll('button')].find((node) => node.getAttribute('aria-label') === `${to} file`);
      if (!button) throw new Error(`no ${to} button`);
      await act(async () => button.click());
      if (stepTo) await open(stepTo);
    },
    /** The keys alone, for a moment that is already inside `act`. */
    keys,
    type: async (next: string) => { await act(async () => keys(next)); await settle(); },
    discard: async () => {
      const button = [...container.querySelectorAll('button')].find((node) => node.getAttribute('aria-label')?.startsWith('Discard'));
      if (!button) throw new Error('no Discard button');
      await act(async () => button.click());
      await settle();
    },
    save: {
      button: async () => {
        const button = [...container.querySelectorAll('button')].find((node) => node.title.startsWith('Save'));
        if (!button) throw new Error('no Save button: the editor reads as saved');
        await act(async () => button.click());
        await settle();
      },
      keyboard: async () => {
        await act(async () => { document.dispatchEvent(new browser.KeyboardEvent('keydown', { key: 's', metaKey: true }) as unknown as Event); });
        await settle();
      },
    },
  };
}

for (const [from, how] of [['plain source', 'button'], ['plain source', 'keyboard'], ['repository', 'button'], ['repository', 'keyboard']] as const) {
  test(`${from}, ${how}: another writer's text that arrives right after a save is shown`, async () => {
    const editor = await openEditor('original', from);
    await editor.type('mine');
    await editor.save[how]();
    expect(editor.saves()).toBe(1);
    editor.otherWriter('theirs');
    await editor.refetch();
    expect(editor.shown()).toBe('theirs');
  });

  test(`${from}, ${how}: a file that was empty shows another writer's text right after its first save`, async () => {
    const editor = await openEditor('', from);
    await editor.type('mine');
    await editor.save[how]();
    expect(editor.file()).toBe('mine');
    editor.otherWriter('theirs');
    await editor.refetch();
    expect(editor.shown()).toBe('theirs');
  });

  test(`${from}, ${how}: a write between the save and its read-back is shown`, async () => {
    const editor = await openEditor('original', from);
    await editor.type('mine');
    editor.onceSaved(() => editor.otherWriter('theirs'));
    await editor.save[how]();
    expect(editor.shown()).toBe('theirs');
  });

  test(`${from}, ${how}: a stale read right after a save keeps the saved text, and the next save goes through`, async () => {
    const editor = await openEditor('original', from);
    await editor.type('mine');
    await editor.save[how]();
    await editor.staleRefetch('original', 'r1');
    expect(editor.shown()).toBe('mine');
    await editor.type('mine again');
    await editor.save[how]();
    expect(editor.file()).toBe('mine again');
    // Two saves in a row: a read from before the first one is as old.
    await editor.staleRefetch('original', 'r1');
    expect(editor.shown()).toBe('mine again');
  });

  test(`${from}, ${how}: another writer who restores the text from before the save is not overwritten`, async () => {
    const editor = await openEditor('original', from);
    await editor.type('mine');
    await editor.save[how]();
    editor.otherWriter('original');
    await editor.refetch();
    await editor.type('mine again');
    await editor.save[how]();
    expect(editor.file()).toBe('original');
  });

  test(`${from}, ${how}: a stale read-back of the save keeps the saved text`, async () => {
    const editor = await openEditor('original', from);
    await editor.type('mine');
    editor.onceSaved(() => editor.staleReads('original', 'r1'));
    await editor.save[how]();
    expect(editor.shown()).toBe('mine');
    editor.freshReads();
    await editor.type('mine again');
    await editor.save[how]();
    expect(editor.file()).toBe('mine again');
  });
}

test('the text another writer restored shows once a stale read is ruled out', async () => {
  const editor = await openEditor('original');
  await editor.type('mine');
  await editor.save.button();
  editor.otherWriter('original');
  await editor.refetch();
  expect(editor.shown()).toBe('mine');
  await act(async () => { jest.advanceTimersByTime(2000); });
  await settle();
  expect(editor.shown()).toBe('original');
  await editor.type('mine again');
  await editor.save.button();
  expect(editor.file()).toBe('mine again');
});

test('a draft typed while a save runs is refused when another writer saved after it', async () => {
  const editor = await openEditor('original');
  await editor.type('mine');
  editor.onceSaved(() => { editor.otherWriter('theirs'); editor.keys('mine, still typing'); });
  await editor.save.button();
  expect(editor.shown()).toBe('mine, still typing');
  await editor.save.button();
  expect(editor.file()).toBe('theirs');
});

test('a file the person empties right after a save stays empty, and saves', async () => {
  const editor = await openEditor('original');
  await editor.type('mine');
  await editor.save.button();
  await editor.type('');
  await act(async () => { jest.advanceTimersByTime(400); });
  await settle();
  expect(editor.shown()).toBe('');
  await editor.save.button();
  expect(editor.file()).toBe('');
});

for (const how of ['button', 'keyboard'] as const) {
  test(`${how}: a key in the same render as another writer's text keeps the draft, and its save is refused`, async () => {
    const editor = await openEditor('original');
    await editor.type('mine');
    await editor.save[how]();
    editor.otherWriter('theirs');
    await editor.readThenKeys('mine, typing on');
    expect(editor.shown()).toBe('mine, typing on');
    await editor.save[how]();
    expect(editor.file()).toBe('theirs');
  });
}

test('another file opened before the read-back of a save keeps its own revision', async () => {
  const editor = await openEditor('original');
  await editor.open('other.yaml');
  await editor.open('notes.yaml');
  await editor.type('mine');
  const release = editor.holdReads();
  await editor.save.button();
  await editor.open('other.yaml');
  await release();
  await editor.type('other, edited');
  await editor.save.button();
  expect(editor.other()).toBe('other, edited');
  expect(editor.file()).toBe('mine');
});

for (const [from, away] of [['plain source', 0], ['plain source', 5000], ['repository', 0], ['repository', 5000]] as const) {
  test(`${from}, ${away} ms in another file: a save whose read-back was stale still shows on the way back, and the next save goes through`, async () => {
    const editor = await openEditor('original', from);
    await editor.type('mine');
    editor.onceSaved(() => editor.staleReads('original', 'r1'));
    await editor.save.button();
    await editor.open('other.yaml');
    editor.freshReads();
    await act(async () => { jest.advanceTimersByTime(away); });
    await settle();
    await editor.open('notes.yaml');
    expect(editor.shown()).toBe('mine');
    expect(editor.unsaved()).toBe(false);
    await editor.type('mine again');
    await editor.save.button();
    expect(editor.file()).toBe('mine again');
  });
}

test('a save in the next file does not forget the save before it', async () => {
  const editor = await openEditor('original');
  await editor.type('mine');
  editor.onceSaved(() => editor.staleReads('original', 'r1'));
  await editor.save.button();
  await editor.open('other.yaml');
  await editor.type('other, edited');
  await editor.save.button();
  await editor.open('notes.yaml');
  expect(editor.shown()).toBe('mine');
});

test('a save answered while another file is open shows on the way back', async () => {
  const editor = await openEditor('original');
  await editor.type('mine');
  editor.onceSaved(() => editor.staleReads('original', 'r1'));
  const answer = editor.holdAnswer();
  await editor.save.button();
  await editor.open('other.yaml');
  await answer();
  expect(editor.shown()).toBe('other');
  await editor.open('notes.yaml');
  expect(editor.shown()).toBe('mine');
});

test('a save stays known when the person leaves during the read that would confirm it', async () => {
  const editor = await openEditor('original');
  await editor.type('mine');
  editor.onceSaved(() => editor.staleReads('original', 'r1'));
  await editor.save.button();
  editor.freshReads();
  const release = editor.holdReads();
  await act(async () => { jest.advanceTimersByTime(2000); });
  await settle();
  await editor.open('other.yaml');
  await release();
  await editor.open('notes.yaml');
  expect(editor.shown()).toBe('mine');
});

test('on the way back, the text another writer restored shows once a stale read is ruled out', async () => {
  const editor = await openEditor('original');
  await editor.type('mine');
  await editor.save.button();
  editor.otherWriter('original');
  await editor.refetch();
  await editor.open('other.yaml');
  await editor.open('notes.yaml');
  await act(async () => { jest.advanceTimersByTime(2000); });
  await settle();
  expect(editor.shown()).toBe('original');
  await editor.type('mine again');
  await editor.save.button();
  expect(editor.file()).toBe('mine again');
});

for (const cached of [true, false]) {
  test(`a draft is dropped with its file: the next file, ${cached ? 'read before' : 'not read yet'}, opens on its own text and stays as it is`, async () => {
    const editor = await openEditor('original');
    if (cached) {
      await editor.open('other.yaml');
      await editor.open('notes.yaml');
    }
    await editor.type('mine');
    await editor.open('other.yaml');
    expect(editor.shown()).toBe('other');
    expect(editor.unsaved()).toBe(false);
    await editor.save.keyboard();
    expect(editor.other()).toBe('other');
    await editor.type('other, edited');
    await editor.save.button();
    expect(editor.other()).toBe('other, edited');
    await editor.open('notes.yaml');
    expect(editor.shown()).toBe('original');
    expect(editor.unsaved()).toBe(false);
  });
}

for (const cached of [true, false]) {
  test(`the preview asks before it drops a draft, then the next file, ${cached ? 'read before' : 'not read yet'}, is its own`, async () => {
    const editor = await openEditor('original', 'preview modal');
    if (cached) {
      await editor.step('Next');
      await editor.step('Previous');
    }
    await editor.type('mine');
    const confirm = mock((_question?: string) => false);
    Object.defineProperty(browser, 'confirm', { configurable: true, value: confirm });
    await editor.step('Next');
    expect(confirm).toHaveBeenCalledWith('Discard unsaved changes?');
    expect(editor.shown()).toBe('mine');
    expect(editor.unsaved()).toBe(true);
    confirm.mockReturnValue(true);
    await editor.step('Next');
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(editor.shown()).toBe('other');
    expect(editor.unsaved()).toBe(false);
    await editor.save.keyboard();
    expect(editor.other()).toBe('other');
    // Nothing is unsaved: the way back asks nothing.
    await editor.step('Previous');
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(editor.shown()).toBe('original');
  });
}

test('an edit undone right after a save reads as saved', async () => {
  const editor = await openEditor('original');
  await editor.type('mine');
  await editor.save.keyboard();
  await editor.type('mine x');
  expect(editor.unsaved()).toBe(true);
  await editor.type('mine');
  expect(editor.unsaved()).toBe(false);
  expect(editor.shown()).toBe('mine');
});

for (const end of ['save', 'discard'] as const) {
  test(`an edit of several keys, then ${end}: the next text and the next file save at their own revision`, async () => {
    const editor = await openEditor('original');
    await editor.open('other.yaml');
    await editor.open('notes.yaml');
    for (const text of ['m', 'mi', 'mine']) await editor.type(text);
    await (end === 'save' ? editor.save.button() : editor.discard());
    await act(async () => { jest.advanceTimersByTime(2500); });
    editor.otherWriter('theirs');
    await editor.refetch();
    expect(editor.shown()).toBe('theirs');
    for (const text of ['theirs+', 'theirs++']) await editor.type(text);
    await editor.save.button();
    expect(editor.file()).toBe('theirs++');
    await editor.open('other.yaml');
    await editor.type('other, edited');
    await editor.save.button();
    expect(editor.other()).toBe('other, edited');
  });
}

for (const typing of ['after', 'before'] as const) {
  test(`a save answered after two later reads: an edit typed ${typing} the answer saves over the text on screen`, async () => {
    const editor = await openEditor('original');
    await editor.type('mine');
    const answer = editor.holdAnswer();
    await editor.save.button();
    await editor.refetch();
    editor.otherWriter('theirs');
    await editor.refetch();
    expect(editor.shown()).toBe('theirs');
    if (typing === 'before') await editor.type('theirs+');
    await answer();
    if (typing === 'after') await editor.type('theirs+');
    expect(editor.shown()).toBe('theirs+');
    await editor.save.button();
    expect(editor.file()).toBe('theirs+');
  });
}
