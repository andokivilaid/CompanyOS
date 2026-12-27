import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';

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
 * KRTX-5751: the instant shell's first send (a new session's first prompt, typed
 * in the session's own hero composer) waits for its uploads in that composer.
 * The stubbed collaborator is the start POST; the send flow is the real one.
 */
const started: { parts: unknown[] }[] = [];
const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  startSessionWithPrompt: async (_projectId: string, _sessionId: string, input: { parts: unknown[] }) => {
    started.push(input);
    return { message_id: `synthetic-message-${started.length}` };
  },
}));
const toasts: string[] = [];
mock.module('../../primitives/toast', () => ({
  errorToast: (message: string) => toasts.push(message),
  infoToast: () => {},
}));
mock.module('../../internal/lib/sounds', () => ({ playSound: () => {} }));

const { IntlTestProvider } = await import('../../test-utils/intl');
const { useInstantSessionSend } = await import('./use-instant-session-send');
const { useFirstPromptPreviewStore } = await import('./stores/session-composer-handoff-store');
type AttachmentSubmission = import('./attachment-submission').AttachmentSubmission;
type AttachedFile = import('./types').AttachedFile;
type PromptInbox = import('@kortix/sdk/react').UseSessionPromptsResult;

const SESSION = 'synthetic-session';
const TEXT = 'Synthetic prompt: summarize the attached archive';
const FILE = new File([new Uint8Array(1024)], 'synthetic-archive.zip', { type: 'application/zip' });
const FILES: AttachedFile[] = [
  { kind: 'local', uploadId: 'upload-1', file: FILE, localUrl: 'blob:synthetic', isImage: false },
];
const PART = { type: 'file' as const, attachment_id: 'synthetic-attachment', filename: FILE.name, mime: FILE.type };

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

const onSubmit = mock(() => {});
// A first send never touches the inbox: every method refuses.
const unused = () => Promise.reject(new Error('A first send does not use the prompt inbox'));
const promptInbox: PromptInbox = {
  prompts: [],
  sent: [],
  paired: [],
  isLoading: false,
  enqueue: unused,
  remove: unused,
  retry: unused,
  edit: unused,
  interrupt: unused,
  hold: unused,
  refetch: unused,
};
let renderer: ReactTestRenderer | undefined;
function mount() {
  let hook: ReturnType<typeof useInstantSessionSend> | undefined;
  function Probe() {
    hook = useInstantSessionSend({ projectId: 'synthetic-project', sessionId: SESSION, hydrated: true, onSubmit, promptInbox });
    return null;
  }
  act(() => {
    renderer = create(
      <IntlTestProvider locale="en" onError={() => {}}>
        <Probe />
      </IntlTestProvider>,
    );
  });
  return () => {
    if (!hook) throw new Error('useInstantSessionSend did not mount');
    return hook;
  };
}
const flush = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

beforeEach(() => {
  started.length = 0;
  toasts.length = 0;
  onSubmit.mockClear();
  useFirstPromptPreviewStore.getState().clearFirstPromptPreview(SESSION);
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

test('a first send with a running upload paints nothing until the upload and the POST succeed', async () => {
  const current = mount();
  const first = runningUpload();
  let refusal: unknown;
  await act(async () => {
    void current()
      .handleSend(TEXT, FILES, {}, first.submission)
      .catch((error: unknown) => (refusal = error));
  });
  await flush();
  // The composer holds the draft, locked: no bubble, no chat, no POST yet.
  expect(onSubmit).not.toHaveBeenCalled();
  expect(current().submitted).toBeNull();
  expect(started).toHaveLength(0);
  expect(current().firstSending).toBe(true);

  first.fail(new Error('Network error during attachment upload'));
  await flush();
  // The refusal is what returns the draft and the failed tile to the composer.
  expect(refusal).toBeInstanceOf(Error);
  expect(current().firstSending).toBe(false);
  expect(current().submitted).toBeNull();
  expect(useFirstPromptPreviewStore.getState().previewBySession[SESSION]).toBeUndefined();
  expect(onSubmit).not.toHaveBeenCalled();
  expect(started).toHaveLength(0);

  // Retry, then Send again: one POST, with the text and the file.
  const retried = runningUpload();
  let sent = false;
  await act(async () => {
    void current()
      .handleSend(TEXT, FILES, {}, retried.submission)
      .then(() => (sent = true));
  });
  retried.finish();
  await flush();
  expect(sent).toBe(true);
  expect(started).toHaveLength(1);
  expect(started[0]?.parts).toEqual([{ type: 'text', text: TEXT }, PART]);
  expect(retried.released).toHaveBeenCalledTimes(1);
  expect(current().submitted).toBe(TEXT);
  expect(useFirstPromptPreviewStore.getState().previewBySession[SESSION]?.text).toBe(TEXT);
  expect(current().firstSending).toBe(false);
  expect(onSubmit).toHaveBeenCalledTimes(1);
});

test('Cancel ends a first send that waits on its upload: nothing is painted, posted or reported', async () => {
  const current = mount();
  const upload = runningUpload();
  let refused = false;
  await act(async () => {
    void current()
      .handleSend(TEXT, FILES, {}, upload.submission)
      .catch(() => (refused = true));
  });
  await flush();
  expect(current().firstSending).toBe(true);

  act(() => current().cancelSend?.());
  await flush();
  expect(refused).toBe(true);
  expect(current().firstSending).toBe(false);
  expect(current().submitted).toBeNull();
  expect(started).toHaveLength(0);
  expect(toasts).toEqual([]);
});
