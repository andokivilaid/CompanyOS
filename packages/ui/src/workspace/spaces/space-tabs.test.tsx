import { expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

const win = new Window();
Object.assign(globalThis, { window: win, document: win.document, IS_REACT_ACT_ENVIRONMENT: true });
let loaded = false;
mock.module('../space/space-tab-panels', () => {
  loaded = true;
  return {
    AppTab: ({ slug }: { slug: string }) => `app:${slug}`,
    ArtifactTab: ({ artifactId }: { artifactId: string }) => `artifact:${artifactId}`,
  };
});
const { StoredTabBody } = await import('./space-tabs');

test('Drive tabs do not import the embed panels; app and artifact tabs pass their own references', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const state = { tabs: [], canEdit: false, save: async () => {} };
  const open = (kind: 'folder' | 'app' | 'artifact', ref: string) => act(async () => {
    root.render(<StoredTabBody projectId="project-a" tab={{ id: kind, title: kind, kind, ref }} state={state} folder={(path) => path} />);
  });
  await open('folder', '/docs');
  expect(host.textContent).toBe('/docs');
  expect(loaded).toBe(false);
  await open('app', 'catalog');
  expect(host.textContent).toBe('app:catalog');
  await open('artifact', 'report');
  expect(host.textContent).toBe('artifact:report');
  await act(async () => root.unmount());
});
