import { expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

const win = new Window();
Object.assign(globalThis, { window: win, document: win.document, IS_REACT_ACT_ENVIRONMENT: true });
const params = { id: 'project-a' };
const router = { replace: mock((_href: string) => {}) };
const bots = { enabled: false, isLoading: true };
const chat = { enabled: true, isLoading: false };
mock.module('next/navigation', () => ({
  useParams: () => params,
  useRouter: () => router,
}));
const t = Object.assign((key: string) => key, { raw: (key: string) => key });
mock.module('@/i18n/use-translations', () => ({ useTranslations: () => t }));
mock.module('@kortix/ui/customize/shared/feature-gate-screen', () => ({
  FeatureGateScreen: ({ featureKey }: { featureKey: string }) => `disabled:${featureKey}`,
}));
mock.module('@kortix/sdk/react', () => ({
  useFeatureFlag: (_id: string, key: string) => (key === 'chat' ? chat : bots),
}));
mock.module('@kortix/ui', () => ({
  uiRoutes: () => ({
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
  target: { agentName: string };
  beforeSend: () => Promise<void>;
  renderFile: (value: { path: string }) => ReactNode;
  renderFolder: (value: { path: string }) => ReactNode;
};
mock.module('@kortix/ui/workspace', () => ({
  SpaceView: ({ target, beforeSend, renderFile, renderFolder }: Chat) => {
    if (tab === 'file') return renderFile({ path: '/note.md' });
    if (tab === 'folder') return renderFolder({ path: '/docs' });
    return <button onClick={beforeSend}>{target.agentName}</button>;
  },
}));
const { default: Page } = await import('./page');

test('Chat redirect, gate and first usable render need neither Drive viewer; each tab loads its own', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = () =>
    act(async () => {
      root.render(<Page />);
    });
  await render();
  expect(router.replace).not.toHaveBeenCalled();
  expect(host.textContent).toBe('');
  bots.isLoading = false;
  bots.enabled = true;
  await render();
  expect(router.replace).toHaveBeenLastCalledWith('/b/project-a/mykortix');
  bots.enabled = false;
  chat.isLoading = true;
  await render();
  expect(host.textContent).toBe('');
  chat.isLoading = false;
  chat.enabled = false;
  await render();
  expect(host.textContent).toBe('disabled:channels');
  chat.enabled = true;
  await render();
  expect(host.textContent).toBe('mykortix');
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
