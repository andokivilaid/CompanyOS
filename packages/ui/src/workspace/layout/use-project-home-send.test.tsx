import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const window = new Window({ url: 'http://localhost' });
const originals = ['window', 'document', 'localStorage', 'sessionStorage', 'IS_REACT_ACT_ENVIRONMENT'].map(
  (key) => ({ key, descriptor: Object.getOwnPropertyDescriptor(globalThis, key) }),
);
for (const [key, value] of Object.entries({
  window,
  document: window.document,
  localStorage: window.localStorage,
  sessionStorage: window.sessionStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  Object.defineProperty(globalThis, key, { value, configurable: true });
}
afterAll(() => {
  for (const { key, descriptor } of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  window.happyDOM.abort();
});

/**
 * KRTX-5751: a new session's first prompt must not leave its composer before the
 * server holds it. The collaborator stubbed here is the session create (and the
 * navigation it ends in); the send under test is the real one.
 */
type CreateOptions = {
  create: { pending_prompt?: { text: string; parts?: unknown[] }; file_scope?: string[] | null };
  onNavigate: (sessionId: string) => void;
  onError: () => void;
};
const created: CreateOptions[] = [];
mock.module('../../internal/hooks/projects/use-new-project-session', () => ({
  useNewProjectSession: () => (options: CreateOptions) => {
    created.push(options);
    options.onNavigate(`synthetic-session-${created.length}`);
  },
}));
const toasts: string[] = [];
mock.module('../../primitives/toast', () => ({
  errorToast: (message: string) => toasts.push(message),
}));

const { IntlTestProvider } = await import('../../test-utils/intl');
const { useProjectHomeSend } = await import('./use-project-home-send');
type AttachmentSubmission = import('../../session/composer/attachment-submission').AttachmentSubmission;
type AttachedFile = import('../../session/composer/types').AttachedFile;

const TEXT = 'Synthetic prompt: summarize the attached archive';
const FILE = new File([new Uint8Array(1024)], 'synthetic-archive.zip', { type: 'application/zip' });
const FILES: AttachedFile[] = [
  { kind: 'local', uploadId: 'upload-1', file: FILE, localUrl: 'blob:synthetic', isImage: false },
];
const PART = { type: 'file' as const, attachment_id: 'synthetic-attachment', filename: FILE.name, mime: FILE.type };

/** One Send's held upload, still running at Send. `finish` settles it the way the controller would. */
function runningUpload() {
  let settle: { resolve: (parts: (typeof PART)[]) => void; reject: (error: Error) => void } | null = null;
  const released = mock(() => {});
  const submission: AttachmentSubmission = {
    submittedIds: ['upload-1'],
    readyAtSend: false,
    whenReady: ({ signal } = {}) =>
      new Promise((resolve, reject) => {
        settle = { resolve, reject };
        signal?.addEventListener('abort', () => reject(signal.reason));
      }),
    retry: () => {},
    resubmit: () => {},
    release: released,
  };
  return {
    submission,
    released,
    fail: (error: Error) => settle?.reject(error),
    finish: () => settle?.resolve([PART]),
  };
}

let renderer: ReactTestRenderer | undefined;
function mount() {
  let hook: ReturnType<typeof useProjectHomeSend> | undefined;
  function Probe() {
    hook = useProjectHomeSend('synthetic-project');
    return null;
  }
  act(() => {
    renderer = create(
      <IntlTestProvider locale="en" onError={() => {}}>
        <QueryClientProvider client={new QueryClient()}>
          <Probe />
        </QueryClientProvider>
      </IntlTestProvider>,
    );
  });
  return () => {
    if (!hook) throw new Error('useProjectHomeSend did not mount');
    return hook;
  };
}
const flush = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

beforeEach(() => {
  created.length = 0;
  toasts.length = 0;
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

test('a failed upload refuses the send before any session exists, so the composer keeps the draft', async () => {
  const current = mount();
  const upload = runningUpload();
  const settled: string[] = [];
  void current()
    .send(TEXT, FILES, {}, upload.submission)
    .then(
      () => settled.push('sent'),
      () => settled.push('refused'),
    );
  await flush();
  // Still uploading: no session, no navigation, the composer stays locked on the draft.
  expect(created).toHaveLength(0);
  expect(current().sending).toBe(true);
  expect(settled).toEqual([]);

  upload.fail(new Error('Network error during attachment upload'));
  await flush();
  // The rejection is what makes the composer restore the text and the failed tile.
  expect(settled).toEqual(['refused']);
  expect(created).toHaveLength(0);
  expect(upload.released).not.toHaveBeenCalled();
  expect(toasts).toEqual(['Network error during attachment upload']);
  expect(current().sending).toBe(false);
});

test('Cancel ends the wait for a running upload: the draft comes back, no session and no error', async () => {
  const current = mount();
  expect(current().cancelSend).toBeUndefined();
  const upload = runningUpload();
  let refused = false;
  void current()
    .send(TEXT, FILES, {}, upload.submission)
    .catch(() => (refused = true));
  await flush();
  expect(current().sending).toBe(true);

  act(() => current().cancelSend?.());
  await flush();
  // The rejection is what makes the composer unlock its text and files.
  expect(refused).toBe(true);
  expect(current().sending).toBe(false);
  expect(current().cancelSend).toBeUndefined();
  expect(created).toHaveLength(0);
  expect(toasts).toEqual([]);

  // The same draft still sends.
  const again = runningUpload();
  const sent = current().send(TEXT, FILES, {}, again.submission);
  await flush();
  again.finish();
  await flush();
  await sent;
  expect(created).toHaveLength(1);
});

test('nothing to cancel once the uploads are ready: the create is on its way', async () => {
  const current = mount();
  const upload = runningUpload();
  void current().send(TEXT, FILES, {}, upload.submission);
  await flush();
  expect(current().cancelSend).toBeDefined();
  upload.finish();
  await flush();
  expect(created).toHaveLength(1);
  expect(current().cancelSend).toBeUndefined();
});

test('a retried send creates one session whose first prompt carries the text and the file', async () => {
  const current = mount();
  const first = runningUpload();
  let refusal: unknown;
  void current()
    .send(TEXT, FILES, {}, first.submission)
    .catch((error: unknown) => (refusal = error));
  await flush();
  first.fail(new Error('Network error during attachment upload'));
  await flush();
  expect(refusal).toBeInstanceOf(Error);

  // The composer's Retry restarts the upload; the next Send hands the same file off again.
  const retried = runningUpload();
  const sent = current().send(TEXT, FILES, {}, retried.submission);
  await flush();
  expect(created).toHaveLength(0);
  retried.finish();
  await flush();
  await sent;

  expect(created).toHaveLength(1);
  expect(created[0]?.create.pending_prompt?.text).toBe(TEXT);
  expect(created[0]?.create.pending_prompt?.parts).toEqual([{ type: 'text', text: TEXT }, PART]);
  expect(retried.released).toHaveBeenCalledTimes(1);
});

test('the Your files choice reaches the create as file_scope; no choice sends no file_scope', async () => {
  // One home per send: a home holds its next send until the session it created opens.
  for (const options of [{ file_scope: ['notes', 'plan.md'] }, { file_scope: [] }, {}]) {
    const current = mount();
    await current().send(TEXT, undefined, options);
    await flush();
    act(() => renderer?.unmount());
    renderer = undefined;
  }

  expect(created).toHaveLength(3);
  expect(created[0]?.create.file_scope).toEqual(['notes', 'plan.md']);
  expect(created[1]?.create.file_scope).toEqual([]);
  // No choice: the key stays out, so the API applies the person's saved default.
  expect('file_scope' in (created[2]?.create ?? {})).toBe(false);
});
