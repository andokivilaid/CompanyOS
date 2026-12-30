import { expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

const win = new Window();
Object.assign(globalThis, { window: win, document: win.document, IS_REACT_ACT_ENVIRONMENT: true });
const params = { id: 'project-a', agent: 'meta' };
const router = { replace: mock((_href: string) => {}) };
const bots = { enabled: true, isLoading: true };
const channels = { enabled: true, isLoading: false };
mock.module('next/navigation', () => ({
  useParams: () => params,
  useRouter: () => router,
  notFound: () => {
    throw new Error('not found');
  },
}));
mock.module('@kortix/sdk/react', () => ({
  useFeatureFlag: (_id: string, key: string) => (key === 'channels' ? channels : bots),
}));
mock.module('@kortix/ui', () => ({
  uiRoutes: () => ({
    project: (id: string) => `/p/${id}`,
    bots: (id: string, name: string) => `/b/${id}/${name}`,
  }),
}));
const send = mock(async () => {});
mock.module('@/hooks/projects/use-project-send-gate', () => ({ useProjectSendGate: () => send }));
const loaded: string[] = [];
for (const kind of ['file', 'folder']) {
  mock.module(`@/features/drives/space-${kind}-view`, () => {
    loaded.push(kind);
    const view = ({ projectId, path }: { projectId: string; path: string }) =>
      `${projectId}:${path}`;
    return kind === 'file' ? { SpaceFileView: view } : { SpaceFolderView: view };
  });
}
let tab = 'chat';
type Chat = {
  agentName: string;
  beforeSend: () => Promise<void>;
  renderFile: (value: { path: string }) => ReactNode;
  renderFolder: (value: { path: string }) => ReactNode;
};
mock.module('@kortix/ui/workspace', () => ({
  AgentChatView: ({ agentName, beforeSend, renderFile, renderFolder }: Chat) => {
    if (tab === 'file') return renderFile({ path: '/note.md' });
    if (tab === 'folder') return renderFolder({ path: '/docs' });
    return <button onClick={beforeSend}>{agentName}</button>;
  },
}));
const { default: Page } = await import('./page');

test('DM redirects and first chat commit need neither Drive viewer; each tab loads its own', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = () =>
    act(async () => {
      root.render(<Page />);
    });
  await render();
  expect(router.replace).not.toHaveBeenCalled();
  bots.isLoading = false;
  await render();
  expect(router.replace).toHaveBeenLastCalledWith('/b/project-a/mykortix');
  bots.enabled = false;
  await render();
  expect(router.replace).toHaveBeenLastCalledWith('/p/project-a/chat');
  params.agent = 'Sales%20Ops';
  await render();
  expect(host.textContent).toBe('Sales Ops');
  host.querySelector('button')?.click();
  expect(send).toHaveBeenCalledTimes(1);
  expect(loaded).toEqual([]);
  tab = 'file';
  await render();
  expect(host.textContent).toBe('project-a:/note.md');
  expect(loaded).toEqual(['file']);
  tab = 'folder';
  await render();
  expect(host.textContent).toBe('project-a:/docs');
  expect(loaded).toEqual(['file', 'folder']);
  await act(async () => root.unmount());
});
