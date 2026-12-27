import { afterEach, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act, Activity, useEffect, useState } from 'react';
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
  projectProviderModalTab: (tab: string) => tab,
  resolveGateProjectId: (id: string | null | undefined) => id ?? null,
}));

const { Editor } = await import('@tiptap/core');
const { IntlTestProvider } = await import('../../test-utils/intl');
const { TestUiHost } = await import('../../test-utils/ui-host');
const { TooltipProvider } = await import('../../primitives/tooltip');
const { Composer } = await import('./composer');
const { writeDraft } = await import('./draft/composer-draft-store');

const VIEWER = 'synthetic-viewer';
const PROJECT = 'synthetic-project';
const SCOPE: import('./draft/composer-draft').DraftScope = { kind: 'project', projectId: PROJECT };

const DRAFT = 'Synthetic unsent text';
// Stable, as the chat passes them: the view returns without a new editor handle.
const CHAT: SessionChatInputProps = {
  onSend: async () => {},
  models: [],
  selectedModel: { providerID: 'synthetic', modelID: 'synthetic-model' },
  projectId: PROJECT,
  draftScope: SCOPE,
};

let root: Root | null = null;
afterEach(async () => act(async () => root?.unmount()));

const text = () => document.querySelector('[role="textbox"]')?.textContent;

type View = { shown: boolean; asking: boolean };

/** The chat locks the composer one effect after it has the question, so also after it mounts or shows. */
function Chat({ asking }: { asking: boolean }) {
  const [locked, setLocked] = useState(false);
  useEffect(() => setLocked(asking), [asking]);
  return <Composer {...CHAT} lockForQuestion={locked} />;
}

/** A chat with a stored draft, kept as the session layout keeps it: hiding it destroys its editor. */
async function openChat(asking = false) {
  localStorage.clear();
  writeDraft(SCOPE, {
    v: 1,
    u: VIEWER,
    doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: DRAFT }] }] },
    files: [],
    uploads: [],
  });
  const settle = async (change: () => void) => {
    await act(async () => change());
    // Tiptap destroys the editor of a hidden view 1 ms later.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const app = createRoot(document.body.appendChild(document.createElement('div')));
  root = app;
  const show = (view: View) =>
    settle(() =>
      app.render(
        <IntlTestProvider locale="en" onError={() => {}}>
          <TestUiHost viewerId={VIEWER}>
            <QueryClientProvider client={queryClient}>
              <TooltipProvider>
                <Activity mode={view.shown ? 'visible' : 'hidden'}>
                  <Chat asking={view.asking} />
                </Activity>
              </TooltipProvider>
            </QueryClientProvider>
          </TestUiHost>
        </IntlTestProvider>,
      ),
    );
  await show({ shown: true, asking });
  expect(text()).toBe(DRAFT);
  return { settle, show };
}

test.each<[string, View[]]>([
  ['answered after coming back', [{ shown: true, asking: true }, { shown: true, asking: false }]],
  ['answered on coming back', [{ shown: true, asking: false }]],
  ['answered while hidden', [{ shown: false, asking: false }, { shown: true, asking: false }]],
])('leaving a chat with an open question keeps the unsent draft: %s', async (_case, views) => {
  const { show } = await openChat();
  await show({ shown: true, asking: true });
  expect(text()).toBe('');
  await show({ shown: false, asking: true });
  for (const view of views) {
    await show(view);
    if (view.shown) expect(text()).toBe(view.asking ? '' : DRAFT);
  }
});

async function typeAnswer(settle: (change: () => void) => Promise<void>) {
  const editor: unknown = Reflect.get(document.querySelector('[role="textbox"]') ?? {}, 'editor');
  if (!(editor instanceof Editor)) throw new Error('The composer editor is not mounted');
  await settle(() => editor.commands.insertContent('Half an answer'));
}

test('leaving a chat with a half-typed answer keeps the answer, then the draft', async () => {
  const { settle, show } = await openChat();
  await show({ shown: true, asking: true });
  await typeAnswer(settle);
  await show({ shown: false, asking: true });
  await show({ shown: true, asking: true });
  expect(text()).toBe('Half an answer');
  await show({ shown: true, asking: false });
  expect(text()).toBe(DRAFT);
});

test.each<[string, View[]]>([
  ['while the chat is hidden', [{ shown: false, asking: false }, { shown: false, asking: true }]],
  ['as the chat comes back', [{ shown: false, asking: false }]],
])('a question that arrives %s does not take the unsent draft as its answer', async (_case, views) => {
  const { settle, show } = await openChat();
  for (const view of views) await show(view);
  await show({ shown: true, asking: true });
  expect(text()).toBe('');
  await typeAnswer(settle);
  await show({ shown: false, asking: true });
  await show({ shown: true, asking: true });
  expect(text()).toBe('Half an answer');
  await show({ shown: true, asking: false });
  expect(text()).toBe(DRAFT);
});

test('a question that arrives and ends while the chat is hidden leaves the unsent draft', async () => {
  const { show } = await openChat();
  await show({ shown: false, asking: false });
  await show({ shown: false, asking: true });
  await show({ shown: false, asking: false });
  await show({ shown: true, asking: false });
  expect(text()).toBe(DRAFT);
});

// The stored text can be a half-typed answer.
test('a chat that loads with its question open keeps the stored text in the answer', async () => {
  const { show } = await openChat(true);
  await show({ shown: false, asking: true });
  await show({ shown: true, asking: true });
  expect(text()).toBe(DRAFT);
});
