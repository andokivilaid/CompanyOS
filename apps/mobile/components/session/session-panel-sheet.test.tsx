/**
 * The session panel on a phone (KRTX-6249): what it lists, and which viewer
 * each row opens. Real: the sheet, the file rows, the shown pages, the tool
 * navigation and the stores behind the viewers. Stubbed: native parts and the
 * server's answers.
 */
import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { PROJECT_ACTIONS, type Artifact } from '@kortix/sdk';
import React from 'react';
import { type ReactTestRenderer, act, create } from 'react-test-renderer';

import { SheetSettledContext } from '@/components/kortix/sheet-settled';
import { mockGraph } from '@/lib/testing/mock-graph';
import { threadOf } from '@/lib/testing/session-log';
import '@/stores/in-memory-async-storage';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const host =
  (name: string) =>
  ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement(name, props, children);

let thread: ReturnType<typeof threadOf> | null = null;
let artifacts: Partial<Artifact>[] = [];
let artifactsLoading = false;
let artifactsFailed = false;
let artifactsFlag = true;
let mayReadArtifacts = true;
let refetches = 0;
let mintGate: Promise<void> | null = null;
let browser: { state: string; activity?: { kind: string; detail: string | null } } | null = null;
let browserFlag = false;
let hasDesktop: boolean | undefined;
let sandboxId: string | undefined;
let links = 0;
const minted: string[] = [];
const errors: string[] = [];
let mintFails = false;

type SheetHandle = { open: () => void; close: () => void };
let dismiss: (() => void) | undefined;
let animate: ((from: number, to: number) => void) | undefined;
let settle: ((settled: boolean) => void) | undefined;
let opensSettled = true;
let holdPortalUpdate = false;
let taps = 0;
let dismissed = 0;
const backHandlers: Array<() => boolean> = [];
type FilePreview = { ref?: React.Ref<SheetHandle>; onDismiss?: () => void; file: { path: string } | null; pushed?: boolean; onAdd?: (file: { path: string }) => void };
let filePreview: FilePreview | undefined;

await mockGraph(
  ['components/session/SessionPanelSheet.tsx'],
  [
    'zustand',
    'zustand/middleware',
    'zod',
    // Mocked in memory by the import above.
    '@react-native-async-storage/async-storage',
    '@kortix/shared',
    '@kortix/sdk',
    'components/session/SessionFilesSheet',
    'components/kortix/use-android-back',
    'components/kortix/sheet-settled',
    'components/session/tool/shared/navigation',
    'components/session/tool/shared/show-helpers',
    'components/session/SessionFileScope',
    'lib/session/session-files',
    'lib/session/turn-row-store',
    'lib/session/nav-access',
    'lib/session/tools/web-show',
    'lib/session/tools/web-media',
    'lib/session/tool-part-accessors',
    'stores/tool-preview-store',
    'stores/tool-file-preview-store',
    'stores/artifact-viewer-store',
    'stores/tab-store',
  ],
  {
    'react-native': {
      View: host('view'),
      Platform: { OS: 'android' },
      BackHandler: {
        addEventListener: (_event: string, handler: () => boolean) => {
          backHandlers.push(handler);
          return { remove: () => backHandlers.splice(backHandlers.indexOf(handler), 1) };
        },
      },
    },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) },
    'components/kortix/sheet': {
      KortixBottomSheetModal: ({ onAnimate, onDismiss, children, title }: React.PropsWithChildren<{ onAnimate?: typeof animate; onDismiss?: () => void; title?: string }>) => {
        animate = onAnimate;
        dismiss = onDismiss;
        const [settled, setSettled] = React.useState(opensSettled);
        settle = setSettled;
        const portal = React.useRef(children);
        if (!holdPortalUpdate || !children) portal.current = children;
        return React.createElement('sheet', { title }, <SheetSettledContext.Provider value={settled}>{portal.current}</SheetSettledContext.Provider>);
      },
      useSheetHandle: (ref: React.Ref<SheetHandle>, onOpen?: () => void) => {
        React.useImperativeHandle(ref, () => ({ open: () => onOpen?.(), close: () => {} }));
        return React.useRef({ dismiss: () => { dismissed += 1; } });
      },
    },
    'components/files/FilePreviewSheet': {
      FilePreviewSheet: (props: FilePreview) => {
        filePreview = props;
        React.useImperativeHandle(props.ref, () => ({ open: () => {}, close: () => props.onDismiss?.() }));
        return null;
      },
    },
    'components/kortix/sheet-parts': { SheetScrollView: host('scroll') },
    'components/ui/button': { Button: host('button') },
    'components/kortix/settings-list': { SettingsGroup: host('group'), SettingsRow: host('row') },
    'components/kortix/kortix-loader': { KortixLoader: host('loader') },
    'components/kortix/toast-provider': { useToast: () => TOAST },
    'components/ui/text': { Text: host('text') },
    'components/session/SessionRuntime': { useRuntimeThread: () => thread },
    'contexts/SandboxContext': { useSandboxContext: () => ({ sandboxId }) },
    'lib/haptics': { haptics: { tap: () => { taps += 1; } } },
    'lib/platform/client': { getSandboxPortUrl: (id: string, port: string) => `https://api.example.test/v1/p/${id}/${port}` },
    'lib/artifacts/open-artifact-link': { openArtifactLink: () => false },
    '@tanstack/react-query': { useQueryClient: () => ({}) },
    '@kortix/sdk/react': {
      useArtifacts: (projectId: string | null) => ({
        data: projectId && !artifactsFailed ? artifacts : undefined,
        isLoading: artifactsLoading,
        isError: !!projectId && artifactsFailed,
        refetch: async () => { refetches += 1; },
      }),
      useCans: () => ({ [PROJECT_ACTIONS.PROJECT_ARTIFACT_READ]: { allowed: mayReadArtifacts, isLoading: false } }),
      useFeatureFlag: (_projectId: string, key: string) => ({ enabled: key === 'artifacts' ? artifactsFlag : browserFlag }),
      useHasSessionDesktop: () => hasDesktop,
      useSessionBrowser: (_p: string, _s: string, options: { enabled: boolean }) => ({
        data: options.enabled ? { browser } : undefined,
        isLoading: false,
        isError: false,
        refetch: async () => {},
      }),
      useSessionBrowserLiveLink: () => LINK,
    },
  }
);
const TOAST = { error: (message: string) => errors.push(message) };
const LINK = {
  mutateAsync: async (mode: string) => {
    minted.push(mode);
    await mintGate;
    if (mintFails) throw new Error('synthetic');
    links += 1;
    return { url: `https://live.example.test/${links}` };
  },
};

const { SessionPanelSheet } = await import('./SessionPanelSheet');
const { useToolPreviewStore } = await import('@/stores/tool-preview-store');
const { useToolFilePreviewStore } = await import('@/stores/tool-file-preview-store');
const { useArtifactViewerStore } = await import('@/stores/artifact-viewer-store');
const { useTabStore } = await import('@/stores/tab-store');

let tree: ReactTestRenderer | undefined;
beforeEach(() => {
  thread = null;
  artifacts = [];
  artifactsLoading = false;
  artifactsFailed = false;
  artifactsFlag = true;
  mayReadArtifacts = true;
  refetches = 0;
  mintGate = null;
  browser = null;
  browserFlag = false;
  hasDesktop = undefined;
  sandboxId = 'sbx';
  links = 0;
  minted.length = 0;
  errors.length = 0;
  mintFails = false;
  opensSettled = true;
  holdPortalUpdate = false;
  dismissed = 0;
  taps = 0;
  useToolPreviewStore.getState().closePreview();
  useToolFilePreviewStore.getState().closePreview();
  useArtifactViewerStore.getState().close();
  useTabStore.getState().navigateToSession('ses_test');
});
afterEach(async () => {
  await act(async () => tree?.unmount());
  tree = undefined;
});

let seq = 0;
const tool = (name: string, input: Record<string, unknown>) => {
  seq += 1;
  return { type: 'tool', id: `p${seq}`, callID: `c${seq}`, tool: name, state: { status: 'completed', input } };
};
const threadWith = (...parts: unknown[]) =>
  threadOf([{ info: { id: `m${(seq += 1)}`, role: 'assistant', sessionID: 'ses_test', time: { created: seq } }, parts }]);

const panelRef = React.createRef<SheetHandle>();
async function openPanel() {
  await act(async () => {
    tree = create(<SessionPanelSheet ref={panelRef} sessionId="ses_test" projectId="p1" projectSessionId="s1" />);
  });
  await act(async () => panelRef.current?.open());
}
const all = (type: string) => tree?.root.findAll((node) => String(node.type) === type) ?? [];
/** `{ group title: row labels }`, as the sheet draws it: a group without a row draws nothing. */
const listed = () =>
  Object.fromEntries(
    all('group')
      .map((group) => [group.props.title, group.findAll((n) => String(n.type) === 'row').map((r) => r.props.label)] as const)
      .filter(([, labels]) => labels.length > 0)
  );
const row = (label: string) => all('row').find((node) => node.props.label === label)?.props;
const tap = (label: string) => act(async () => row(label)?.onPress());

test('lists the live views, the pages and the files of the session, and nothing before it opens', async () => {
  thread = threadWith(
    tool('show', { url: 'http://localhost:3000', title: 'Landing page' }),
    tool('show', { url: 'https://docs.example.com/guide' }),
    tool('write', { filePath: '/workspace/report.pdf' }),
    tool('write', { filePath: '/workspace/build.ts' })
  );
  artifacts = [{ artifact_id: 'a1', project_id: 'p1', title: 'Launch plan' }];
  browserFlag = true;
  browser = { state: 'running', activity: { kind: 'page', detail: 'example.com' } };
  hasDesktop = true;

  await act(async () => {
    tree = create(<SessionPanelSheet sessionId="ses_test" projectId="p1" projectSessionId="s1" />);
  });
  expect(all('row')).toHaveLength(0);
  await act(async () => tree?.unmount());

  await openPanel();
  expect(listed()).toEqual({
    Live: ['Agent browser', 'Agent desktop'],
    Previews: ['Launch plan', 'docs.example.com', 'Landing page'],
    Files: ['report.pdf'],
    'Other files': ['build.ts'],
  });
  // Addresses take their own line: beside the label, a long one squeezes it out.
  expect(row('Agent browser')?.description).toBe('example.com');
  expect(row('Landing page')?.description).toBe('localhost:3000');
  expect(all('text')).toHaveLength(0);

  // Closing the sheet drops its body: nothing keeps polling behind the thread.
  await act(async () => dismiss?.());
  expect(all('row')).toHaveLength(0);
});

test('every row opens its viewer over the thread, the panel leaves for an artifact, and the thread stays the open one', async () => {
  thread = threadWith(
    tool('show', { url: 'http://localhost:3000/app', title: 'Landing page' }),
    tool('write', { filePath: '/workspace/report.pdf' })
  );
  artifacts = [{ artifact_id: 'a1', project_id: 'p1', title: 'Launch plan' }];
  browserFlag = true;
  browser = { state: 'running' };
  hasDesktop = true;
  await openPanel();

  await tap('Landing page');
  expect(useToolPreviewStore.getState()).toMatchObject({
    url: 'https://api.example.test/v1/p/sbx/3000/app',
    label: 'Landing page',
    kind: 'page',
  });
  await tap('Agent desktop');
  expect(useToolPreviewStore.getState()).toMatchObject({
    url: 'https://api.example.test/v1/p/sbx/6901/screenshot',
    kind: 'screenshot',
  });
  await tap('Agent browser');
  // A phone watches: it never asks for a link that drives the agent's browser.
  expect(minted).toEqual(['view']);
  expect(useToolPreviewStore.getState()).toMatchObject({ url: 'https://live.example.test/1', kind: 'page' });
  await tap('report.pdf');
  // Pushed: closing the file returns to this list.
  expect(filePreview).toMatchObject({ file: { path: '/workspace/report.pdf' }, pushed: true });
  expect(dismissed).toBe(0);
  await tap('Launch plan');
  expect(useArtifactViewerStore.getState().target).toMatchObject({ projectId: 'p1', artifactId: 'a1' });
  // The artifact viewer draws under every sheet: the panel leaves, or it would cover the artifact.
  expect(dismissed).toBe(1);

  expect(taps).toBe(5);
  expect(useTabStore.getState().activeSessionId).toBe('ses_test');
  expect(useTabStore.getState().activePageId).toBeNull();
});

test('Android Back closes the file first, then the panel, and is not held once both are closed', async () => {
  thread = threadWith(tool('write', { filePath: '/workspace/report.pdf' }));
  await openPanel();
  await tap('report.pdf');
  // Android calls the newest handler first.
  const back = () => act(async () => { backHandlers.at(-1)?.(); });

  await back();
  expect(filePreview?.file).toBeNull();
  expect(dismissed).toBe(0);
  await back();
  expect(dismissed).toBe(1);
  await act(async () => dismiss?.());
  expect(backHandlers).toHaveLength(0);
});

test('"Add to chat" on a file closes the panel and mentions the file; without a composer it is not offered', async () => {
  thread = threadWith(tool('write', { filePath: '/workspace/report.pdf' }));
  const mentioned: string[] = [];
  await openPanel();
  await tap('report.pdf');
  expect(filePreview?.onAdd).toBeUndefined();

  await act(async () => useToolFilePreviewStore.getState().setAddToChat((path) => mentioned.push(path)));
  await act(async () => filePreview?.onAdd?.({ path: '/workspace/report.pdf' }));
  expect(mentioned).toEqual(['/workspace/report.pdf']);
  expect(dismissed).toBe(1);
  await act(async () => useToolFilePreviewStore.getState().setAddToChat(null));
});

test('a session with nothing to show says so, after the reads end', async () => {
  artifactsLoading = true;
  await openPanel();
  expect(all('loader')).toHaveLength(1);
  await act(async () => tree?.unmount());

  artifactsLoading = false;
  await openPanel();
  expect(listed()).toEqual({});
  expect(all('text').map((node) => node.props.children ?? node.children.join(''))).toEqual([
    'Nothing to preview yet. Pages and files the agent makes show here.',
  ]);
});

test('a failed read says so and offers Try again, never "nothing to preview"', async () => {
  artifactsFailed = true;
  await openPanel();
  const shown = () => JSON.stringify(tree?.toJSON());
  expect(shown()).toContain('Some items did not load.');
  expect(shown()).not.toContain('Nothing to preview yet');
  await act(async () => all('button')[0].props.onPress());
  expect(refetches).toBe(1);
});

test('artifacts are read only where the workspace stores them and the viewer may read them', async () => {
  artifacts = [{ artifact_id: 'a1', project_id: 'p1', title: 'Launch plan' }];
  for (const [flag, may] of [[false, true], [true, false]]) {
    artifactsFlag = flag;
    mayReadArtifacts = may;
    // A read that is not made cannot fail either: no error line for these viewers.
    artifactsFailed = true;
    await openPanel();
    expect(listed()).toEqual({});
    expect(all('button')).toHaveLength(0);
    await act(async () => tree?.unmount());
  }
});

test('a shown link to a published artifact is one row', async () => {
  const [project, artifact] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
  thread = threadWith(tool('show', { url: `https://kortix.com/workspaces/${project}/artifacts/${artifact}`, title: 'Launch plan' }));
  artifacts = [{ artifact_id: artifact, project_id: project, title: 'Launch plan' }];
  await openPanel();
  expect(listed()).toEqual({ Previews: ['Launch plan'] });
  expect(row('Launch plan')?.value).toBe('Artifact');
});

test('without a computer a port row is dimmed and the desktop is not offered', async () => {
  sandboxId = undefined;
  hasDesktop = true;
  thread = threadWith(tool('show', { url: 'http://localhost:3000', title: 'Landing page' }));
  await openPanel();
  expect(listed()).toEqual({ Previews: ['Landing page'] });
  expect(row('Landing page')?.disabled).toBe(true);
});

test('a port the sandbox proxy does not serve is dimmed: its tap would do nothing', async () => {
  thread = threadWith(tool('show', { url: 'http://localhost:22', title: 'Shell' }));
  await openPanel();
  expect(row('Shell')?.disabled).toBe(true);
});

test('a browser link that arrives late never opens what the person closed', async () => {
  jest.useFakeTimers();
  try {
    browserFlag = true;
    browser = { state: 'running' };
    let arrive = () => {};
    const hold = () => { mintGate = new Promise((resolve) => { arrive = resolve; }); };

    // The panel closed before the first link arrived.
    await openPanel();
    hold();
    await tap('Agent browser');
    await act(async () => dismiss?.());
    await act(async () => arrive());
    expect(useToolPreviewStore.getState().url).toBeNull();
    await act(async () => tree?.unmount());

    // The browser closed while its next link was on the way.
    mintGate = null;
    await openPanel();
    await tap('Agent browser');
    expect(useToolPreviewStore.getState().url).not.toBeNull();
    hold();
    await act(async () => { jest.advanceTimersByTime(12 * 60_000); });
    await act(async () => useToolPreviewStore.getState().closePreview());
    await act(async () => arrive());
    expect(useToolPreviewStore.getState().url).toBeNull();
  } finally {
    jest.useRealTimers();
  }
});

test('a browser link that arrives after another row was picked never replaces that pick', async () => {
  thread = threadWith(
    tool('show', { url: 'http://localhost:3000', title: 'Landing page' }),
    tool('write', { filePath: '/workspace/report.pdf' })
  );
  artifacts = [{ artifact_id: 'a1', project_id: 'p1', title: 'Launch plan' }];
  browserFlag = true;
  browser = { state: 'running' };
  hasDesktop = true;
  const opened = () => [useToolPreviewStore.getState().url, useArtifactViewerStore.getState().target?.artifactId, filePreview?.file?.path];
  const closeViewers = () =>
    act(async () => {
      useToolPreviewStore.getState().closePreview();
      useArtifactViewerStore.getState().close();
      filePreview?.onDismiss?.();
    });
  await openPanel();

  for (const pick of ['Agent desktop', 'Landing page', 'Launch plan', 'report.pdf']) {
    for (const closedAgain of [false, true]) {
      for (const refused of [false, true]) {
        let arrive = () => {};
        mintGate = new Promise((resolve) => { arrive = resolve; });
        mintFails = refused;
        await tap('Agent browser');
        await tap(pick);
        const picked = opened();
        expect(picked.filter(Boolean)).toHaveLength(1);
        if (closedAgain) await closeViewers();
        const before = opened();
        await act(async () => arrive());
        expect({ pick, closedAgain, opened: opened() }).toEqual({ pick, closedAgain, opened: before });
        expect(errors).toEqual([]);
        await closeViewers();
      }
    }
  }
});

/** Opens the panel, taps the agent browser and holds the answer: `arrive` lets it land. */
async function tapBrowserAndHold() {
  browserFlag = true;
  browser = { state: 'running' };
  let release = () => {};
  mintGate = new Promise((resolve) => { release = resolve; });
  await openPanel();
  await tap('Agent browser');
  return () => act(async () => release());
}
const watched = () => useToolPreviewStore.getState().url;

for (const refused of [false, true]) {
  const answer = refused ? 'refusal' : 'link';

  test(`a browser ${answer} that arrives while the panel closes opens nothing and reports nothing`, async () => {
    mintFails = refused;
    const arrive = await tapBrowserAndHold();
    // Both sheet engines call `onDismiss` only after the close animation.
    await act(async () => animate?.(0, -1));
    await arrive();
    expect({ watched: watched(), errors }).toEqual({ watched: null, errors: [] });
    await act(async () => dismiss?.());
    expect({ watched: watched(), errors }).toEqual({ watched: null, errors: [] });
  });

  test(`a browser ${answer} that arrives during a swipe shows once the swipe is let go`, async () => {
    mintFails = refused;
    const arrive = await tapBrowserAndHold();
    await act(async () => animate?.(0, -1));
    await arrive();
    expect({ watched: watched(), errors }).toEqual({ watched: null, errors: [] });
    await act(async () => animate?.(-1, 0));
    expect(watched()).toBe(refused ? null : 'https://live.example.test/1');
    expect(errors).toHaveLength(refused ? 1 : 0);
  });
}

test('a close wins before the Android portal receives updated panel props', async () => {
  const arrive = await tapBrowserAndHold();
  holdPortalUpdate = true;
  await act(async () => animate?.(0, -1));
  await arrive();
  expect(watched()).toBeNull();
  holdPortalUpdate = false;
  await act(async () => animate?.(-1, 0));
  expect(watched()).toBe('https://live.example.test/1');
});

test('a browser link still opens after a swipe that was let go before it arrived', async () => {
  const arrive = await tapBrowserAndHold();
  await act(async () => { animate?.(0, -1); animate?.(-1, 0); animate?.(0, 1); });
  await arrive();
  expect(watched()).toBe('https://live.example.test/1');
});

test('a browser link that waits out a swipe never replaces a newer pick', async () => {
  hasDesktop = true;
  const arrive = await tapBrowserAndHold();
  await act(async () => animate?.(0, -1));
  await arrive();
  await tap('Agent desktop');
  await act(async () => animate?.(-1, 0));
  expect(watched()).toEndWith('/screenshot');
});

test('a browser link waits for the panel to finish opening: closed before that, it opens nothing', async () => {
  // gorhom reports no `onAnimate` for a close that starts before the sheet came to rest.
  opensSettled = false;
  let arrive = await tapBrowserAndHold();
  await arrive();
  expect(watched()).toBeNull();
  await act(async () => dismiss?.());
  expect(watched()).toBeNull();
  await act(async () => tree?.unmount());

  arrive = await tapBrowserAndHold();
  await arrive();
  expect(watched()).toBeNull();
  await act(async () => settle?.(true));
  expect(watched()).toBe('https://live.example.test/2');
});

test('a tap on a panel whose close was caught halfway opens the agent browser', async () => {
  // gorhom reports the close, but not a drag that catches the sheet and brings it back.
  browserFlag = true;
  browser = { state: 'running' };
  await openPanel();
  await act(async () => animate?.(0, -1));
  await tap('Agent browser');
  expect(watched()).toBe('https://live.example.test/1');
});

test('a watched agent browser gets its new link also while a full-screen page covers the panel', async () => {
  jest.useFakeTimers();
  try {
    browserFlag = true;
    browser = { state: 'running' };
    await openPanel();
    await tap('Agent browser');
    // iOS reports a full-screen cover the way it reports a close.
    await act(async () => animate?.(0, -1));
    await act(async () => { jest.advanceTimersByTime(12 * 60_000); });
    expect(watched()).toBe('https://live.example.test/2');
  } finally {
    jest.useRealTimers();
  }
});

test('two quick taps on the agent browser open the link of the last one, once', async () => {
  browserFlag = true;
  browser = { state: 'running' };
  const arrivals: Array<() => void> = [];
  const hold = () => { mintGate = new Promise((resolve) => { arrivals.push(resolve); }); };
  await openPanel();
  hold();
  await tap('Agent browser');
  hold();
  await tap('Agent browser');

  await act(async () => arrivals[0]());
  expect(useToolPreviewStore.getState().url).toBeNull();
  await act(async () => arrivals[1]());
  expect(useToolPreviewStore.getState().url).toBe('https://live.example.test/2');
});

for (const projectSessionId of ['s1', 's2']) {
  test(`a browser link from another thread never opens over project session ${projectSessionId}`, async () => {
    const arrive = await tapBrowserAndHold();
    // ProjectScreen can switch to a child thread without changing the durable session id.
    await act(async () => {
      tree?.update(<SessionPanelSheet ref={panelRef} sessionId="ses_next" projectId="p1" projectSessionId={projectSessionId} />);
    });
    expect(row('Agent browser')).toBeDefined();
    await arrive();
    expect(watched()).toBeNull();
  });
}

test('a browser renewal is discarded when the panel unmounts while its link is in flight', async () => {
  jest.useFakeTimers();
  try {
    const arrive = await tapBrowserAndHold();
    await arrive();
    expect(watched()).toBe('https://live.example.test/1');
    let release = () => {};
    mintGate = new Promise((resolve) => { release = resolve; });
    await act(async () => { jest.advanceTimersByTime(12 * 60_000); });
    expect(minted).toEqual(['view', 'view']);
    await act(async () => tree?.unmount());
    await act(async () => release());
    expect(watched()).toBe('https://live.example.test/1');
  } finally {
    jest.useRealTimers();
  }
});

test('the agent browser shows only while it runs, and only with its flag on', async () => {
  browser = { state: 'running' };
  await openPanel();
  expect(row('Agent browser')).toBeUndefined();
  await act(async () => tree?.unmount());

  browserFlag = true;
  browser = { state: 'paused' };
  await openPanel();
  expect(row('Agent browser')).toBeUndefined();
});

test('a watched agent browser gets a new link before the old one ends; a closed one does not', async () => {
  jest.useFakeTimers();
  try {
    browserFlag = true;
    browser = { state: 'running' };
    await openPanel();
    await tap('Agent browser');
    await act(async () => { jest.advanceTimersByTime(12 * 60_000); });
    expect(useToolPreviewStore.getState().url).toBe('https://live.example.test/2');
    await act(async () => useToolPreviewStore.getState().closePreview());
    await act(async () => { jest.advanceTimersByTime(60 * 60_000); });
    expect(minted).toHaveLength(2);
    expect(useToolPreviewStore.getState().url).toBeNull();
  } finally {
    jest.useRealTimers();
  }
});

test('a refused live link says so and opens nothing', async () => {
  browserFlag = true;
  browser = { state: 'running' };
  mintFails = true;
  await openPanel();
  await tap('Agent browser');
  expect(errors).toEqual(['Unable to open the agent browser. Try again.']);
  expect(useToolPreviewStore.getState().url).toBeNull();
});
