import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import React, { act } from 'react';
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
 * A pasted text and a page reload. A paste too large to send inline goes out as
 * a `.txt` upload, and a reload used to bring back its name only: the card
 * opened nothing, an unfinished upload vanished, and a chat that needs the File
 * itself refused the send. The composer, its editor, its draft store and the
 * SDK's upload controller are real; the server and IndexedDB are in memory.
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
const { fakeIndexedDB } = await import('../../test-utils/indexed-db');
const { TooltipProvider } = await import('../../primitives/tooltip');
const { Composer } = await import('./composer');
const { takeUnsentUploadFile } = await import('./draft/draft-uploads');
const { configureKortix } = await import('@kortix/sdk');

const VIEWER = 'synthetic-viewer';
const SCOPE = { kind: 'session' as const, sessionId: 'synthetic-session' };
const MODEL = { providerID: 'synthetic', modelID: 'synthetic-model' };
/** About `kb` KB with emoji, so a cut or a re-encoding shows. */
const large = (kb: number, last: string) =>
  `${'Synthetic pasted line with an emoji 🧪 in it.\n'.repeat(Math.ceil((kb * 1024) / 47))}${last}`;

let root: Root | null = null;
let host: HTMLElement | null = null;
let rows: Map<string, unknown>;
let created = 0;
/** Holds every upload short of done while true. */
let stallUploads = false;
/** How long the server keeps an upload, ms. */
let ttl = 60 * 60 * 1000;
let dbDelay = 0;
const opened = mock((_id: string, _text: string) => {});
const onSend = mock(async (..._args: Parameters<SessionChatInputProps['onSend']>) => {});

const settle = (ms = 10) => act(async () => await new Promise((resolve) => setTimeout(resolve, ms)));
const editor = () => host?.querySelector<HTMLElement>('[role="textbox"]') ?? null;
const cards = () => [...(host?.querySelectorAll<HTMLElement>('li [title^="pasted-"], li [title^="Pasted"]') ?? [])];
const texts = () => [...rows].filter(([key]) => !key.endsWith(':index')).map(([, value]) => value);

async function until(what: () => unknown) {
  for (let i = 0; i < 100 && !what(); i++) await settle();
  expect(what()).toBeTruthy();
}

async function open(viewerId = VIEWER, props: Partial<SessionChatInputProps> = {}) {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() =>
    root?.render(
      <IntlTestProvider locale="en" onError={() => {}}>
        <TestUiHost viewerId={viewerId}>
          <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <TooltipProvider>
              <Composer
                onSend={onSend}
                models={[]}
                selectedModel={MODEL}
                projectId="synthetic-project"
                draftScope={SCOPE}
                onOpenPastedContent={opened}
                {...props}
              />
            </TooltipProvider>
          </QueryClientProvider>
        </TestUiHost>
      </IntlTestProvider>,
    ),
  );
  await until(editor);
  await settle();
}

function close() {
  window.dispatchEvent(new window.Event('pagehide'));
  act(() => root?.unmount());
  host?.remove();
  root = null;
}

/** Leaves the page, forgets what only this tab's memory held, and opens it again. */
async function reload(viewerId?: string, props?: Partial<SessionChatInputProps>) {
  close();
  for (let i = 1; i <= created; i++) takeUnsentUploadFile(`upload-${i}`);
  await settle();
  await open(viewerId, props);
}

async function paste(text: string) {
  const event = new window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { files: [], items: [], getData: (type: string) => (type === 'text/plain' ? text : '') },
  });
  await act(async () => void editor()?.dispatchEvent(event));
  await settle(30);
}

async function pressCard(index = 0) {
  await act(async () => cards()[index]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true })));
  await settle();
}

beforeEach(() => {
  localStorage.clear();
  opened.mockClear();
  onSend.mockClear();
  created = 0;
  stallUploads = false;
  ttl = 60 * 60 * 1000;
  dbDelay = 0;
  const db = fakeIndexedDB(() => dbDelay);
  rows = db.rows;
  Object.assign(globalThis, { indexedDB: db.factory });
  const files = new Map<string, { filename: string; mime: string; size: number }>();
  configureKortix({
    backendUrl: 'https://api.test',
    getToken: async () => 'token',
    fetch: async (url, init) => {
      const id = /\/attachments\/([^/]+)/.exec(String(url))?.[1];
      if (init?.method === 'PUT') {
        if (stallUploads) return new Promise<Response>(() => {});
        const { size } = files.get(id!)!;
        const index = Number(/chunks\/(\d+)/.exec(String(url))![1]);
        return Response.json({ received_bytes: Math.min(size, (index + 1) * 50_000_000), size });
      }
      if (!/\/attachments/.test(String(url)) || init?.method === 'DELETE') return Response.json([]);
      const attachment_id = id ?? `upload-${++created}`;
      if (!id) files.set(attachment_id, JSON.parse(String(init?.body)));
      return Response.json({
        attachment_id,
        ...files.get(attachment_id),
        expires_at: new Date(Date.now() + ttl).toISOString(),
        ...(id ? {} : { upload: { kind: 'chunked', chunk_size: 50_000_000 } }),
      });
    },
  });
});

afterEach(() => {
  if (root) close();
});

test('a pasted text too large to send inline opens in full after a reload, and is sent as its File', async () => {
  const text = large(200, 'the last line 🏁');
  await open();
  await paste(text);
  await reload();
  await until(() => cards().length === 1);
  await until(() => cards()[0]?.tagName === 'BUTTON');
  await pressCard();
  expect(opened.mock.calls[0]?.[1]).toBe(text);

  // The finished upload is reused, and the host gets the File back.
  await act(async () => {
    editor()?.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  await until(() => onSend.mock.calls.length === 1);
  const file = onSend.mock.calls[0]![1]![0]!;
  expect(file.kind === 'local' && (await file.file.text())).toBe(text);
  expect((await onSend.mock.calls[0]![3]!.whenReady())[0]?.attachment_id).toBe('upload-1');
  expect(created).toBe(1);
  // Sent: the device keeps no copy.
  await until(() => texts().length === 0);
});

test('a paste whose upload did not finish before the reload comes back and uploads again', async () => {
  const text = large(120, 'unfinished');
  stallUploads = true;
  await open();
  await paste(text);
  stallUploads = false;
  await reload();
  await until(() => cards()[0]?.tagName === 'BUTTON');
  await pressCard();
  expect(opened.mock.calls[0]?.[1]).toBe(text);
  expect(created).toBe(2);
});

test('a paste whose upload expired comes back and uploads again', async () => {
  ttl = 400;
  await open();
  await paste(large(120, 'expired'));
  close();
  await settle(450);
  ttl = 60 * 60 * 1000;
  await reload();
  await until(() => cards()[0]?.tagName === 'BUTTON');
  await until(() => created === 2);
});

test('inline pastes too long for the stored draft survive a reload, in order', async () => {
  // No device files: every paste stays a tile, whatever its size.
  const first = large(200, 'first');
  const second = large(30, 'second');
  await open(VIEWER, { hideUpload: true });
  await paste(first);
  await paste(second);
  await reload(VIEWER, { hideUpload: true });
  await until(() => cards().filter((card) => card.tagName === 'BUTTON').length === 2);
  await pressCard(0);
  await pressCard(1);
  expect(opened.mock.calls.map(([, text]) => text)).toEqual([first, second]);
});

test('removing one of several cards removes its stored copy only', async () => {
  await open();
  await paste(large(120, 'one'));
  await paste(large(130, 'two'));
  await until(() => texts().length === 2);
  await act(async () => host?.querySelector<HTMLElement>('[aria-label="Remove pasted-text-1.txt"]')?.click());
  await until(() => texts().length === 1);
  await reload();
  await until(() => cards()[0]?.tagName === 'BUTTON');
  expect(cards()).toHaveLength(1);
  await pressCard();
  expect(opened.mock.calls[0]?.[1]).toEndWith('two');
});

test('a paste whose text is gone says so, blocks Send, and can be removed', async () => {
  stallUploads = true;
  await open();
  await paste(large(120, 'gone'));
  close();
  rows.clear();
  await open();
  await until(() => host?.textContent?.includes('Text lost. Paste it again.'));
  await act(async () => {
    editor()?.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  expect(onSend).not.toHaveBeenCalled();
  await act(async () => host?.querySelector<HTMLElement>('[aria-label="Remove pasted-text-1.txt"]')?.click());
  expect(cards()).toHaveLength(0);
  await reload();
  expect(cards()).toHaveLength(0);
});

test('another user on this browser gets neither the card nor the text', async () => {
  await open();
  await paste(large(120, 'private'));
  await reload('another-viewer');
  await settle(50);
  expect(cards()).toHaveLength(0);
});

test('Enter pressed before the text is back sends the message with it', async () => {
  const text = large(120, 'early');
  await open();
  await paste(text);
  dbDelay = 60;
  await reload();
  await until(() => cards().length === 1);
  expect(cards()[0]?.tagName).toBe('SPAN');
  await act(async () => {
    editor()?.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  expect(onSend).not.toHaveBeenCalled();
  await until(() => onSend.mock.calls.length === 1);
  const file = onSend.mock.calls[0]![1]![0]!;
  expect(file.kind === 'local' && (await file.file.text())).toBe(text);
});

test('a composer that keeps the sent paste on screen drops its copy when it goes away', async () => {
  await open(VIEWER, { clearOnSend: false });
  await paste(large(120, 'sent'));
  await until(() => texts().length === 1);
  await act(async () => {
    editor()?.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  await until(() => onSend.mock.calls.length === 1);
  await settle(30);
  close();
  await until(() => texts().length === 0);
});
