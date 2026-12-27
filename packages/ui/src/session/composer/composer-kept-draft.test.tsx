import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import React, { act, Activity, useState } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import type { SessionChatInputProps } from './composer';

const win = new Window({ width: 1440, height: 900, url: 'http://localhost/' });
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  window: win,
  document: win.document,
  navigator: win.navigator,
  localStorage: win.localStorage,
});
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globalThis)) {
    Object.assign(globalThis, { [key]: Reflect.get(win, key) });
  }
}

/**
 * KRTX-5751: a composer that keeps the sent text on screen (`clearOnSend={false}`,
 * the new-session composer) keeps its saved draft until its host takes the send.
 * A reload while the host waits (uploads still running), or after it refuses
 * (a failed upload), finds the draft. The model gate is the stubbed collaborator;
 * the composer, its editor and its draft store are real.
 */
mock.module('../models/use-model-connection-gate', () => ({
  useModelConnectionGate: () => ({
    canConnectProvider: true,
    canWriteProviders: true,
    openConnectProvider: () => {},
    openUpgrade: () => {},
    modal: null,
    hasSelectableModels: true,
    isSelectableModel: () => true,
    showUpgradeOption: false,
  }),
  projectProviderModalTab: (tab: string) => (tab === 'models' ? 'models' : 'providers'),
  resolveGateProjectId: (id: string | null | undefined) => id ?? null,
}));

const { IntlTestProvider } = await import('../../test-utils/intl');
const { TestUiHost } = await import('../../test-utils/ui-host');
const { TooltipProvider } = await import('../../primitives/tooltip');
const { Composer } = await import('./composer');
const { readDraft, writeDraft } = await import('./draft/composer-draft-store');
const { configureKortix } = await import('@kortix/sdk');
const { usePromptAttachments } = await import('@kortix/sdk/react');
type DraftScope = import('./draft/composer-draft').DraftScope;
type Editor = import('@tiptap/core').Editor;
type JSONContent = import('@tiptap/core').JSONContent;

const VIEWER = 'synthetic-viewer';
const PROJECT = 'synthetic-project';
const SCOPE: DraftScope = { kind: 'project', projectId: PROJECT };
const DRAFT = 'Synthetic prompt: summarize the attached archive';
const MODEL = { providerID: 'synthetic', modelID: 'synthetic-model' };
const doc = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let settle: { resolve: () => void; reject: (error: Error) => void } | null = null;
const onSend = mock(
  (..._args: Parameters<SessionChatInputProps['onSend']>) =>
    new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    }),
);

const editor = () => document.querySelector<HTMLElement>('[role="textbox"]');
const tick = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 10)));
const stored = () => readDraft(SCOPE, VIEWER)?.doc ?? null;

/** A finished upload's handle, as a draft keeps it. */
const UPLOAD = {
  attachment_id: 'synthetic-attachment',
  filename: 'synthetic-notes.txt',
  mime: 'text/plain',
  size: 64,
  expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  isImage: false,
};

async function mount(
  uploads: (typeof UPLOAD)[] = [],
  mode?: 'kept' | 'shared' | 'locked',
  draft: JSONContent = doc(DRAFT),
  overrides: Partial<SessionChatInputProps> = {},
) {
  // The draft a person typed earlier on this page, as the store keeps it.
  writeDraft(SCOPE, { v: 1, u: VIEWER, doc: draft, files: [], uploads });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const created = createRoot(container);
  host = container;
  root = created;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const props: SessionChatInputProps = {
    onSend,
    models: [],
    selectedModel: MODEL,
    projectId: PROJECT,
    draftScope: SCOPE,
    clearOnSend: false,
    ...overrides,
  };
  function SharedComposer() {
    const promptAttachments = usePromptAttachments(PROJECT);
    return <Composer {...props} promptAttachments={promptAttachments} />;
  }
  /** The host's half of a waiting send: the composer locks, and Cancel unlocks it. */
  function LockedComposer() {
    const [sending, setSending] = useState(false);
    const send = (...args: Parameters<SessionChatInputProps['onSend']>) => {
      setSending(true);
      return onSend(...args);
    };
    const cancel = () => {
      setSending(false);
      settle?.reject(new DOMException('Cancelled', 'AbortError'));
    };
    return <Composer {...props} onSend={send} isSending={sending} disabled={sending} onCancelSend={cancel} />;
  }
  const render = (visibility: 'visible' | 'hidden') =>
    act(() => {
      const composer =
        mode === 'shared' ? <SharedComposer /> : mode === 'locked' ? <LockedComposer /> : <Composer {...props} />;
      created.render(
        <IntlTestProvider locale="en" onError={() => {}}>
          <TestUiHost viewerId={VIEWER}>
            <QueryClientProvider client={queryClient}>
              <TooltipProvider>
                {mode === 'kept' ? <Activity mode={visibility}>{composer}</Activity> : composer}
              </TooltipProvider>
            </QueryClientProvider>
          </TestUiHost>
        </IntlTestProvider>,
      );
    });
  render('visible');
  // TipTap mounts its editor in an effect (`immediatelyRender: false`), then the draft restores.
  for (let i = 0; i < 30 && !editor()?.textContent?.includes(DRAFT); i++) await tick();
  return render;
}

const isEditor = (value: unknown): value is Editor =>
  typeof value === 'object' && value !== null && 'commands' in value;

/** Types at the end of the live editor, as a person would: TipTap keeps itself on its DOM node. */
async function typeAtEnd(text: string) {
  const tiptap: unknown = Reflect.get(editor() ?? {}, 'editor');
  if (!isEditor(tiptap)) throw new Error('The composer editor is not mounted');
  await act(async () => {
    tiptap.chain().focus('end').insertContent(text).run();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Pastes `text` into the live editor, as the clipboard would hand it over. */
async function paste(text: string) {
  const event = new window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { files: [], items: [], getData: (type: string) => (type === 'text/plain' ? text : '') },
  });
  await act(async () => {
    editor()?.dispatchEvent(event);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function pressEnter() {
  await act(async () => {
    editor()?.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Clicks a button by its name; `count` 2 is the second click of a double-click, as the browser numbers it. */
async function click(name: string, count = 1) {
  const button = host?.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`);
  expect(button?.disabled).toBe(false);
  await act(async () => {
    button?.dispatchEvent(new window.MouseEvent('click', { bubbles: true, detail: count }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await tick();
}

beforeEach(() => {
  onSend.mockClear();
  settle = null;
  localStorage.clear();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
});

// KRTX-5912: a host that is still switching the session's agent does not take a `/` command.
test('a `/` command its host does not take stays in the composer, and the next Enter sends it', async () => {
  let takes = false;
  const onCommand = mock(() => takes);
  const draft = doc(DRAFT);
  const command = { type: 'mention', attrs: { kind: 'command', label: 'review', value: 'review' } };
  await mount(
    [],
    undefined,
    {
      ...draft,
      content: [{ type: 'paragraph', content: [command, { type: 'text', text: ` ${DRAFT}` }] }],
    },
    {
      onCommand,
      commands: [{ name: 'review', template: '', hints: [] }],
      clearOnSend: true,
    },
  );
  await pressEnter();
  expect(onCommand).toHaveBeenCalledTimes(1);
  expect(editor()?.textContent).toContain(DRAFT);
  expect(JSON.stringify(stored())).toContain(DRAFT);

  takes = true;
  await tick();
  await pressEnter();
  expect(onCommand).toHaveBeenCalledTimes(2);
  expect(editor()?.textContent).not.toContain(DRAFT);
  expect(onSend).not.toHaveBeenCalled();
});

describe('a composer that keeps the sent text on screen', () => {
  test('keeps the saved draft while its host waits, and after the host refuses', async () => {
    await mount();
    expect(editor()?.textContent).toBe(DRAFT);
    await pressEnter();
    expect(onSend).toHaveBeenCalledTimes(1);
    // The host is still waiting (its uploads run): a reload now restores the draft.
    expect(stored()).toEqual(doc(DRAFT));

    await act(async () => {
      settle?.reject(new Error('Network error during attachment upload'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await tick();
    expect(editor()?.textContent).toBe(DRAFT);
    expect(stored()).toEqual(doc(DRAFT));
  });

  test('keeps text edited while the host waited, after the host takes the original send', async () => {
    await mount();
    await pressEnter();
    // The host is still deciding (project home's billing check runs before it locks the composer).
    await typeAtEnd(' Newer synthetic edit.');
    window.dispatchEvent(new window.Event('pagehide'));
    expect(JSON.stringify(stored())).toContain('Newer synthetic edit.');

    await act(async () => {
      settle?.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await tick();
    expect(JSON.stringify(stored())).toContain('Newer synthetic edit.');
  });

  test('keeps a passage pasted while the host waited, after the host takes the original send', async () => {
    await mount();
    await pressEnter();
    // A long paste becomes a tile and leaves the editor's document as it was.
    const passage = Array.from({ length: 30 }, (_, i) => `Synthetic pasted line ${i + 1}`).join(
      '\n',
    );
    await paste(passage);
    window.dispatchEvent(new window.Event('pagehide'));
    expect(readDraft(SCOPE, VIEWER)?.pastes?.map((tile) => tile.text)).toEqual([passage]);

    await act(async () => {
      settle?.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await tick();
    expect(readDraft(SCOPE, VIEWER)?.pastes?.map((tile) => tile.text)).toEqual([passage]);
  });

  test('keeps a finished file in the saved draft while its host waits, and drops it once the host takes the send', async () => {
    await mount([UPLOAD]);
    for (let i = 0; i < 30 && !host?.textContent?.includes(UPLOAD.filename); i++) await tick();
    expect(host?.textContent).toContain(UPLOAD.filename);
    await pressEnter();
    expect(onSend).toHaveBeenCalledTimes(1);
    // The host is still waiting: a reload now restores the text AND the file.
    await tick();
    window.dispatchEvent(new window.Event('pagehide'));
    expect(stored()).toEqual(doc(DRAFT));
    expect(readDraft(SCOPE, VIEWER)?.uploads?.map((upload) => upload.attachment_id)).toEqual([
      UPLOAD.attachment_id,
    ]);

    await act(async () => {
      settle?.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await tick();
    window.dispatchEvent(new window.Event('pagehide'));
    expect(readDraft(SCOPE, VIEWER)).toBeNull();
  });

  test('keeps a file that finishes uploading after Send in the saved draft while its host waits', async () => {
    // The upload transport, with the completion answering only when the test says so.
    let complete: (() => void) | null = null;
    configureKortix({
      backendUrl: 'https://api.test',
      getToken: async () => 'token',
      fetch: async (url, init) => {
        if (init?.method === 'PUT') return Response.json({ received_bytes: 3, size: 3 });
        const answer = { ...UPLOAD, size: 3, upload: { kind: 'chunked', chunk_size: 65536 } };
        if (String(url).endsWith('/complete'))
          return new Promise<Response>((resolve) => {
            complete = () => resolve(Response.json({ ...UPLOAD, size: 3 }));
          });
        return Response.json(answer);
      },
    });
    await mount();
    const input = host?.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error('The composer has no file input');
    Object.defineProperty(input, 'files', {
      value: [new File(['abc'], UPLOAD.filename, { type: UPLOAD.mime })],
    });
    await act(async () => {
      input.dispatchEvent(new window.Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    for (let i = 0; i < 30 && !complete; i++) await tick();
    expect(complete).not.toBeNull();

    await pressEnter();
    expect(onSend).toHaveBeenCalledTimes(1);
    // The tile still shows its upload running (KRTX-5754), and cannot be removed from under the send.
    expect(host?.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(host?.querySelector(`[aria-label="Remove ${UPLOAD.filename}"]`)).toBeNull();
    // The upload finishes while the host still waits: a reload now restores the text AND the file.
    await act(async () => {
      complete?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await tick();
    window.dispatchEvent(new window.Event('pagehide'));
    expect(stored()).toEqual(doc(DRAFT));
    expect(readDraft(SCOPE, VIEWER)?.uploads?.map((upload) => upload.attachment_id)).toEqual([
      UPLOAD.attachment_id,
    ]);

    await act(async () => {
      settle?.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await tick();
    window.dispatchEvent(new window.Event('pagehide'));
    expect(readDraft(SCOPE, VIEWER)).toBeNull();
  });

  test('sends both images after hiding and showing a kept chat', async () => {
    const images = ['before.png', 'after.png'];
    const completed: string[] = [];
    configureKortix({
      backendUrl: 'https://api.test',
      getToken: async () => 'token',
      fetch: async (url, init) => {
        if (init?.method === 'PUT') return Response.json({ received_bytes: 3, size: 3 });
        const id = /\/attachments\/([^/]+)\/complete$/.exec(String(url))?.[1];
        const { filename } = id ? { filename: id } : JSON.parse(String(init?.body));
        const image = { ...UPLOAD, attachment_id: filename, filename, mime: 'image/png', size: 3 };
        if (id) {
          completed.push(filename);
          return Response.json(image);
        }
        return Response.json({ ...image, upload: { kind: 'chunked', chunk_size: 65536 } });
      },
    });
    const render = await mount([], 'kept');
    async function attach(filename: string) {
      const input = host?.querySelector<HTMLInputElement>('input[type="file"]');
      if (!input) throw new Error('The composer has no file input');
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [new File(['png'], filename, { type: 'image/png' })],
      });
      await act(async () => input.dispatchEvent(new window.Event('change', { bubbles: true })));
      for (let i = 0; i < 30 && !completed.includes(filename); i++) await tick();
      expect(completed).toContain(filename);
      await tick();
    }

    await attach(images[0]);
    render('hidden');
    await tick();
    render('visible');
    await tick();
    await attach(images[1]);
    await pressEnter();
    expect(onSend).toHaveBeenCalledTimes(1);
    const submission = onSend.mock.calls[0][3];
    if (!submission) throw new Error('Send did not hand off the images');
    expect((await submission.whenReady()).map((part) => part.attachment_id)).toEqual(images);
    submission.release();
    await act(async () => settle?.resolve());
  });

  test('a shared controller leaves a saved draft upload intact on true unmount', async () => {
    const deleted: string[] = [];
    configureKortix({
      backendUrl: 'https://api.test',
      getToken: async () => 'token',
      fetch: async (url, init) => {
        if (init?.method === 'DELETE') deleted.push(String(url));
        return Response.json([]);
      },
    });
    await mount([UPLOAD], 'shared');
    expect(host?.textContent).toContain(UPLOAD.filename);
    act(() => root?.unmount());
    root = null;
    await tick();
    expect(deleted).toEqual([]);
    expect(readDraft(SCOPE, VIEWER)?.uploads?.map((upload) => upload.attachment_id)).toEqual([
      UPLOAD.attachment_id,
    ]);
  });

  test('Cancel gives the draft back editable, with the caret in it', async () => {
    await mount([], 'locked');
    await click('Send message');
    expect(editor()?.getAttribute('contenteditable')).toBe('false');
    // Cancel takes Send's place: the second click of a double-click on Send does not take the send back.
    await click('Cancel', 2);
    expect(editor()?.getAttribute('contenteditable')).toBe('false');

    // Pressing Cancel takes the focus out of the locked editor.
    editor()?.blur();
    expect(document.activeElement === editor()).toBe(false);
    await click('Cancel');
    expect(editor()?.textContent).toBe(DRAFT);
    expect(editor()?.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement === editor()).toBe(true);
    // Nor does the second click of a double-click on Cancel send it again.
    await click('Send message', 2);
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  test('a second click sends when the first one only closed a menu', async () => {
    await mount([], 'locked');
    await click('Send message', 2);
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  test('a send still waiting when the person leaves the page keeps its finished file', async () => {
    await mount([UPLOAD]);
    for (let i = 0; i < 30 && !host?.textContent?.includes(UPLOAD.filename); i++) await tick();
    await pressEnter();
    const submission = onSend.mock.calls[0]?.[3];
    expect(submission?.submittedIds).toHaveLength(1);

    act(() => root?.unmount());
    root = null;
    await tick();
    // The host's create still carries the file: leaving releases only what no send holds.
    expect((await submission?.whenReady())?.map((part) => part.attachment_id)).toEqual([UPLOAD.attachment_id]);
  });

  test('clears the saved draft once the host takes the send', async () => {
    await mount();
    await pressEnter();
    await act(async () => {
      settle?.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await tick();
    expect(stored()).toBeNull();
  });
});
