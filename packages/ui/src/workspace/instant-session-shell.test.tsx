import { afterEach, expect, mock, test } from 'bun:test';
import type { SessionPrompt } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import type { ReactNode } from 'react';

const window = new Window({ url: 'http://localhost' });
for (const [key, value] of Object.entries({
  window,
  document: window.document,
  localStorage: window.localStorage,
  sessionStorage: window.sessionStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  Object.defineProperty(globalThis, key, { value, configurable: true });
}

let prompts: SessionPrompt[] = [];
const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useSessionPrompts: () => ({ prompts, sent: [], paired: [], refetch: async () => {} }),
  useProjectSession: () => ({ data: undefined }),
  useRuntimeAgents: () => ({ data: [] }),
}));
// The layout's resizable panels need a real layout, and the composer has its own tests.
mock.module('./session-workspace', () => ({ SessionLayout: ({ children }: { children: ReactNode }) => <>{children}</> }));
mock.module('../session/header/session-site-header', () => ({ SessionSiteHeader: () => null }));
mock.module('../session/composer/composer-chat-input', () => ({ ComposerChatInput: () => null }));

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { UiProvider } = await import('../providers/ui-provider');
const { useFirstPromptPreviewStore } = await import('../session/composer/stores/session-composer-handoff-store');
const { InstantSessionShell } = await import('./instant-session-shell');

const ID = 'synthetic-session';
const { setFirstPromptPreview, clearFirstPromptPreview } = useFirstPromptPreviewStore.getState();
const host = document.createElement('div');
let root = createRoot(host);
const client = new QueryClient();
async function show(hasTranscript: boolean) {
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <UiProvider><InstantSessionShell projectId="synthetic-project" sessionId={ID} stage="ready" hasTranscript={hasTranscript} /></UiProvider>
    </QueryClientProvider>,
  ));
  return host.textContent?.match(/synthetic prompt|Starting…/g) ?? [];
}

afterEach(async () => {
  await act(async () => root.unmount());
  root = createRoot(host);
  clearFirstPromptPreview(ID);
  prompts = [];
});

// The shell stays opaque over the chat until the chat is ready. The transcript can land first, and the chat then clears the preview.
test('the shell keeps Starting under the first prompt until it leaves', async () => {
  setFirstPromptPreview(ID, 'synthetic prompt', []);
  expect(await show(false)).toEqual(['synthetic prompt', 'Starting…']);
  await act(async () => clearFirstPromptPreview(ID));
  expect(await show(true)).toEqual(['synthetic prompt', 'Starting…']);
});

test('a prompt read back from the inbox after a reload shows no Starting', async () => {
  prompts = [{
    prompt_id: 'first', client_message_id: `pending:${ID}`, message_id: 'msg-first', text: 'synthetic prompt', placement: 'transcript',
    state: 'queued', reason: null, attempts: 0, last_error: null, created_at: '', available_at: '',
  }];
  expect(await show(false)).toEqual(['synthetic prompt']);
});

test('a chat that already has its transcript shows no Starting when it opens', async () => {
  setFirstPromptPreview(ID, 'synthetic prompt', []);
  expect(await show(true)).toEqual(['synthetic prompt']);
});
