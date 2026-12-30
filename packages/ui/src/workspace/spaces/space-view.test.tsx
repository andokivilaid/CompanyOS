import { expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const Container = ({ children }: { children: ReactNode }) => children;
const win = new Window();
Object.assign(globalThis, { window: win, document: win.document, IS_REACT_ACT_ENVIRONMENT: true });
const params = new URLSearchParams();
const enqueue = mock(async (_project: string, _session: string, _input: unknown) => ({ message_id: 'reply' }));
const sdk = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdk,
  useProjectSpaces: () => ({ data: [{ kind: 'dm', dm_agent_name: 'atlas', space_id: 'space-a', tabs: [] }] }),
  useFeatureFlag: () => ({ enabled: false }),
  useOpenProjectDm: () => ({}),
  useUpdateProjectSpace: () => ({}),
  useProjectSpaceMembers: () => ({}),
  useProjectSession: () => ({}),
  useSession: (projectId: string, sessionId: string) => ({ projectId, sessionId, messages: [] }),
  useSessionChildren: () => ({ sessions: [] }),
  useSessionPrompts: (project: string, session: string) => ({
    prompts: [], enqueue: (input: unknown) => enqueue(project, session, input),
  }),
  readStartStash: () => ({ prompt: 'Original prompt' }),
}));
const ui = await import('../../providers/ui-provider');
mock.module('../../providers/ui-provider', () => ({
  ...ui,
  useUiRouter: () => ({}), useUiPathname: () => '/dm/atlas', useUiSearchParams: () => params, useUiViewerId: () => 'viewer',
}));
mock.module('../../internal/project-scope', () => ({ ProjectScope: Container }));
mock.module('../../internal/layout/sidebar-toggle', () => ({ SidebarToggle: () => null }));
const drive = await import('../../internal/files/session-drive-files');
mock.module('../../internal/files/session-drive-files', () => ({ ...drive, SessionDriveFilesScope: () => null }));
mock.module('../../primitives/resizable', () => ({ ResizablePanelGroup: Container, ResizablePanel: Container, ResizableHandle: () => null }));
mock.module('./space-timeline-view', () => ({ useSpaceThreads: () => ({ sessions: [] }), SpaceTimeline: () => 'Timeline' }));
mock.module('./space-avatar', () => ({ SpaceAvatar: () => null }));
mock.module('./space-mention-source', () => ({ useSpaceMentionSource: () => null }));
mock.module('./space-people', () => ({ useOtherPerson: () => null }));
mock.module('./use-personal-space-name', () => ({ usePersonalSpaceName: () => 'Personal' }));
mock.module('./space-tabs', () => ({ AddTabMenu: () => null, StoredTabPanel: () => null, StoredTabTrigger: () => null, useSpaceTabs: () => ({ tabs: [] }) }));
mock.module('./message-reactions', () => ({ MessageReactions: () => null, QuickReactions: () => null, SessionReactionsProvider: Container }));
mock.module('../../session/panel/panel-fallback', () => ({ SessionPanelFallback: () => null }));
mock.module('../../session/composer/composer-chat-input', () => ({
  ComposerChatInput: ({ onSend, placeholder }: { onSend: (text: string, files: undefined, options: object) => Promise<void>; placeholder: string }) => (
    <button onClick={() => onSend('A reply', undefined, {})}>{placeholder}</button>
  ),
}));
// SessionThread statically imports its runtime chat even when showing the boot composer.
let loaded = false;
mock.module('../../session/thread/session-chat', () => {
  loaded = true;
  return { SessionChat: () => null };
});
const { SpaceView } = await import('./space-view');

test('a DM loads thread detail only on selection and queues a reply for that session', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const client = new QueryClient();
  const render = () => act(async () => {
    root.render(<QueryClientProvider client={client}>
      <SpaceView projectId="project-b" target={{ kind: 'dm', agentName: 'atlas' }} chat composer="New message" />
    </QueryClientProvider>);
  });
  try {
    await render();
    expect(host.textContent).toContain('Timeline');
    expect(loaded).toBe(false);
    params.set('thread', 'session-c');
    await render();
    expect(loaded).toBe(true);
    await act(async () => { await import('../../session/thread/session-thread'); });
    const reply = host.querySelector<HTMLButtonElement>('[data-slot="session-thread"] button');
    expect(reply).toBeTruthy();
    await act(async () => reply?.click());
    expect(enqueue).toHaveBeenCalledWith('project-b', 'session-c', expect.objectContaining({ parts: [{ type: 'text', text: 'A reply' }] }));
  } finally {
    await act(async () => root.unmount());
    client.clear();
  }
});
