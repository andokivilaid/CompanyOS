import { expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Artifact, ArtifactDetail } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';

const browser = new Window();
Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
Object.defineProperty(globalThis, 'document', { value: browser.document, configurable: true });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let onIdle: (() => void) | undefined;
Object.defineProperty(browser, 'requestIdleCallback', { value: (callback: () => void) => { onIdle = callback; return 1; } });
Object.defineProperty(browser, 'cancelIdleCallback', { value: () => {} });
const { createRoot } = await import('react-dom/client');
const rows = Array.from({ length: 15 }, (_, i): Artifact => ({
  artifact_id: `a${i}`, project_id: 'p', title: 'Doc', description: null, type: 'doc', path: '/doc', entry: 'index.md',
  visibility: 'project', shared_with_user_ids: [], pinned: false, created_by: { user_id: 'u', name: null, email: null, avatar_url: null },
  created_by_session_id: null, can_manage: true, view_url: 'https://example.test/doc', web_url: '', public_url: null,
  public_content_url: null, created_at: '2026-01-01', updated_at: '2026-01-01',
}));
let data = rows;
const calls: string[] = [];
const pending: (() => void)[] = [];
const frames = new Set(['artifact:unknown:old', 'artifact:a0:2026-01-01', 'artifact:a0:historical']);
/** Frames an open viewer shows: like the pool, only a forced prune removes them. */
const claimed = new Set<string>();
mock.module('@kortix/sdk/react', () => ({
  qk,
  useFeatureFlag: () => ({ enabled: false }),
  useArtifacts: (id: string | null) => ({ data: id ? data : undefined }),
  prefetchArtifact: (_client: unknown, project: string, id: string) => { calls.push(`${project}/${id}`); return new Promise<void>((resolve) => pending.push(resolve)); },
}));
const { QueryClient, QueryObserver } = await import('@tanstack/react-query');
const client = new QueryClient();
const reloads: string[] = [];
mock.module('@tanstack/react-query', () => ({ useQueryClient: () => client }));
mock.module('@kortix/ui/apps', () => ({ reloadFrame: (key: string) => { reloads.push(key); }, framesKeepAlive: () => false, pruneFrames: (keep: Set<string>, owns: (key: string) => boolean, force = false) => { for (const key of frames) if (owns(key) && !keep.has(key) && (force || !claimed.has(key))) frames.delete(key); } }));
mock.module('@kortix/ui/artifacts', () => ({ ARTIFACT_FRAME_PREFIX: 'artifact:', artifactFrameKey: (a: Artifact) => `artifact:${a.artifact_id}:${a.updated_at}`, ensureArtifactFrame: () => {} }));
const { ArtifactFramePreloader } = await import('./artifact-frame-preloader');

test('graduated artifacts preload only first 3, two at a time, without repeat or broad pruning', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = () => root.render(<ArtifactFramePreloader projectId="p" />);
  try {
    await act(async () => render());
    const detail: ArtifactDetail = { ...rows[0]!, type: 'html', can_edit: false, entry_version: 'entry', version: { id: null, view_url: 'signed', files: [{path: 'style.css', size: 10, content_type: 'text/css', revision: 'one'}] } };
    client.setQueryData(qk.project.artifact('p', 'a0'), detail);
    client.setQueryData(qk.project.artifact('p', 'a0'), { ...detail, version: {...detail.version, files: [{...detail.version.files[0]!, revision: 'two'}]} });
    expect(reloads).toEqual(['artifact:a0:2026-01-01']);
    frames.add('artifact:a0:2026-01-01');
    client.removeQueries({queryKey: qk.project.artifact('p', 'a0')});
    expect(frames.has('artifact:a0:2026-01-01')).toBe(true);
    expect(onIdle).toBeDefined();
    await act(async () => onIdle?.());
    expect(calls).toEqual(['p/a0', 'p/a1']);
    data = [...rows];
    await act(async () => render());
    expect(calls).toHaveLength(2);
    for (let i = 0; i < 3; i++) await act(async () => pending.shift()?.());
    expect(calls).toEqual(rows.slice(0, 3).map((a) => `p/${a.artifact_id}`));
    await act(async () => render());
    expect(calls).toHaveLength(3);
    data = [{ ...rows[0]!, updated_at: '2026-02-01' }];
    await act(async () => render());
    expect(frames.has('artifact:a0:2026-01-01')).toBe(false);
    expect(frames.has('artifact:a0:historical')).toBe(true);
    expect(frames.has('artifact:unknown:old')).toBe(true);
    expect(calls).toHaveLength(3);
    frames.add('artifact:a0:2026-02-01');
    data = [];
    await act(async () => render());
    expect(frames.has('artifact:a0:2026-02-01')).toBe(false);
  } finally { await act(async () => root.unmount()); client.clear(); }
});

test('an artifact that leaves the list keeps its open viewer until a re-read denies it', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = () => root.render(<ArtifactFramePreloader projectId="q" />);
  const open = { ...rows[0]!, artifact_id: 'b0', project_id: 'q', visibility: 'public' as const, updated_at: 'u1' };
  const idle = { ...open, artifact_id: 'b1' };
  const detail: ArtifactDetail = { ...open, type: 'html', can_edit: false, entry_version: 'entry', version: { id: null, view_url: 'signed', files: [] } };
  let reads = 0;
  let denied = false;
  const viewer = new QueryObserver(client, {
    queryKey: qk.project.artifact('q', 'b0'),
    retry: false,
    queryFn: async () => {
      reads++;
      if (denied) throw Object.assign(new Error('not found'), { status: 404 });
      return detail;
    },
  });
  const stopViewer = viewer.subscribe(() => {});
  try {
    await act(async () => { await viewer.refetch(); });
    data = [open, idle];
    await act(async () => render());
    frames.add('artifact:b0:u1');
    frames.add('artifact:b1:u1');
    claimed.add('artifact:b0:u1');
    const before = reads;
    // Its creator takes it out of the folder: still public, no longer listed.
    data = [];
    await act(async () => render());
    await act(async () => { await client.getQueryCache().find({ queryKey: qk.project.artifact('q', 'b0') })?.promise; });
    expect(frames.has('artifact:b0:u1')).toBe(true);
    expect(frames.has('artifact:b1:u1')).toBe(false);
    expect(reads).toBe(before + 1);
    // Listed again, then made private: the re-read is denied and the frame goes.
    data = [open];
    await act(async () => render());
    denied = true;
    data = [];
    await act(async () => render());
    await act(async () => { await client.getQueryCache().find({ queryKey: qk.project.artifact('q', 'b0') })?.promise?.catch(() => {}); });
    expect(reads).toBe(before + 2);
    expect(frames.has('artifact:b0:u1')).toBe(false);
  } finally { stopViewer(); claimed.clear(); await act(async () => root.unmount()); client.clear(); }
});
