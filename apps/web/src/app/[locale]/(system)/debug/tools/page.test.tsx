import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';

// What /debug/tools previews: the caption, frame size, session identity, busy
// state and content of every panel mode and FileViewer shape, in page order.
// The panels and the viewer have their own suites, so here they only record
// what the page hands them.

const win = new Window({ url: 'http://localhost:13000/debug/tools' });
const setGlobal = (key: string, value: unknown) =>
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
setGlobal('window', win);
setGlobal('document', win.document);
setGlobal('navigator', win.navigator);
setGlobal('getComputedStyle', win.getComputedStyle.bind(win));
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globalThis)) setGlobal(key, Reflect.get(win, key));
}

const Probe = (props: Record<string, unknown>) => <output data-probe={JSON.stringify(props)} />;

mock.module('@kortix/ui/session-panel', () => ({
  SessionPanelProvider: ({
    sessionId,
    isSessionBusy,
    children,
  }: {
    sessionId: string;
    isSessionBusy?: boolean;
    children: ReactNode;
  }) => (
    <>
      <Probe mode="easy" sessionId={sessionId} busy={isSessionBusy ?? 'default'} />
      {children}
    </>
  ),
  EasyPanel: () => null,
  AdvancedPanel: ({ sessionId }: { sessionId: string }) => (
    <Probe mode="advanced" sessionId={sessionId} />
  ),
  SessionFiles: () => null,
  SessionChanges: () => null,
}));
mock.module('@kortix/ui/session/panel/easy/detail-view', () => ({ ToolParts: () => null }));
mock.module('@kortix/ui/file-viewer', () => ({
  FileViewer: ({ content, fileName, path, onClose }: Record<string, unknown>) => (
    <Probe
      fileName={fileName}
      path={path}
      firstLine={String(content).split('\n')[0]}
      closable={typeof onClose === 'function'}
    />
  ),
}));
mock.module('@kortix/ui/session', () => ({
  ToolActivateContext: { Provider: ({ children }: { children: ReactNode }) => children },
  ToolPartRenderer: () => null,
}));

const { useSessionStateStore } = await import('@kortix/sdk/react');
const { createRoot } = await import('react-dom/client');
const { default: DebugToolsPage } = await import('./page');

const root = createRoot(document.body.appendChild(document.createElement('div')));
beforeAll(async () => {
  await act(async () => root.render(<DebugToolsPage />));
});
afterAll(async () => {
  await act(async () => root.unmount());
});

/** Every probe in a frame of this size: the frame's caption and what it was handed. */
const frames = (size: string) =>
  Array.from(document.querySelectorAll(`.${CSS.escape(size)} > [data-probe]`)).map((probe) => ({
    caption: probe.parentElement?.previousElementSibling?.textContent,
    frame: probe.parentElement?.className,
    ...JSON.parse(probe.getAttribute('data-probe') ?? '{}'),
  }));

const PANEL_FRAME = 'border-border bg-card h-[640px] w-[420px] overflow-hidden rounded-lg border';
const FILE_FRAME = 'border-border bg-popover h-[560px] w-[520px] overflow-hidden rounded-lg border';

describe('/debug/tools previews', () => {
  test('eight panel scenarios keep their order, caption, session identity and busy state', () => {
    expect(frames('h-[640px]')).toEqual(
      [
        { caption: 'Easy', mode: 'easy', sessionId: 'debug-easy', busy: 'default' },
        // The same session as the Easy frame: the two modes compare one fixture.
        { caption: 'Advanced', mode: 'advanced', sessionId: 'debug-easy' },
        {
          caption: 'Easy — empty (no tool calls yet)',
          mode: 'easy',
          sessionId: 'debug-easy-empty',
          busy: 'default',
        },
        {
          caption: 'Easy — completed with deliverables (W2/W3/W11)',
          mode: 'easy',
          sessionId: 'debug-easy-completed',
          busy: false,
        },
        {
          caption: 'Easy — failed run (W7)',
          mode: 'easy',
          sessionId: 'debug-easy-failed',
          busy: false,
        },
        {
          caption: 'Advanced — same failed run',
          mode: 'advanced',
          sessionId: 'debug-advanced-failed',
        },
        {
          caption: 'Easy — stopped by you (W7)',
          mode: 'easy',
          sessionId: 'debug-easy-stopped',
          busy: false,
        },
        {
          caption: 'Outputs fold — mixed hidden rows (KRTX-1779): says "3 more items"',
          mode: 'easy',
          sessionId: 'debug-easy-fold',
          busy: 'default',
        },
      ].map((panel) => ({ frame: PANEL_FRAME, ...panel })),
    );
  });

  test('each panel session holds its own fixture', () => {
    const { messages } = useSessionStateStore.getState();
    const ids = (sessionId: string) => messages[sessionId]?.map((row) => row.id);
    expect(ids('debug-easy')).toEqual(['m_easy']);
    expect(ids('debug-easy-empty')).toEqual(['m_empty']);
    expect(ids('debug-easy-completed')).toEqual([
      'm_completed_1',
      'm_completed_2',
      'm_completed_3',
    ]);
    expect(ids('debug-easy-failed')).toEqual(['m_failed']);
    expect(ids('debug-advanced-failed')).toEqual(['m_failed']);
    expect(ids('debug-easy-stopped')).toEqual(['m_stopped']);
    expect(ids('debug-easy-fold')).toEqual(['m_fold']);
  });

  test('three FileViewer shapes keep their order, caption, name, path and content', () => {
    expect(frames('h-[560px]').filter((frame) => 'fileName' in frame)).toEqual(
      [
        {
          caption: 'markdown — no toggle',
          fileName: 'jay-suthar.md',
          path: '/workspace/jay-suthar.md',
          firstLine: '# Jay Suthar',
        },
        {
          caption: 'html — preview / source toggle',
          fileName: 'report.html',
          path: '/workspace/report.html',
          firstLine: '<!doctype html>',
        },
        {
          caption: 'other — source only',
          fileName: 'example.ts',
          path: '/workspace/example.ts',
          firstLine: "import { useCallback, useState } from 'react';",
        },
      ].map((file) => ({ frame: FILE_FRAME, closable: true, ...file })),
    );
  });
});
