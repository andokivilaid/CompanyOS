/**
 * MermaidBlock shows the diagram once the queue resolves, and the regular code
 * block for good when Mermaid rejects the source; until then it holds the diagram's place. The renderer
 * host is the test's fake: the real shared queue (the module the cache fix
 * changed) answers from `handleMessage` exactly as the WebView page posts, and
 * the sent scripts prove what the queue asked the renderer to render.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

const host = (name: string) => ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
  React.createElement(name, props, children ?? null);
const none = () => null;

const webviewSources: { uri?: string; html?: string }[] = [];
let liquidGlassAvailable = false;
let throwInPreview = false;

mock.module('react-native', () => ({
  Pressable: host('pressable'),
  StyleSheet: { hairlineWidth: 0.5 },
  View: host('view'),
  useWindowDimensions: () => ({ width: 400, height: 800 }),
}));
mock.module('react-native-reanimated', () => ({
  default: { View: host('animated-view') },
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => false,
  useSharedValue: (v: number) => ({ value: v }),
  withSpring: (v: number) => v,
}));
mock.module('react-native-webview', () => ({
  WebView: ({ source }: { source?: { uri?: string; html?: string } }) => {
    if (throwInPreview) throw new Error('synthetic preview crash');
    webviewSources.push(source ?? {});
    return React.createElement('webview', { htmlLength: source?.html?.length ?? 0 });
  },
}));
mock.module('react-native-gesture-handler', () => ({ ScrollView: host('scroll') }));
mock.module('expo-clipboard', () => ({ setStringAsync: async () => {} }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: host('loader') }));
mock.module('@/components/kortix/liquid-glass', () => ({
  LiquidGlass: host('liquid-glass'),
  useLiquidGlassAvailable: () => liquidGlassAvailable,
}));
mock.module('@/components/kortix/sheet', () => ({
  CopyContentButton: none,
  KortixBottomSheetModal: ({
    titleCenter,
    children,
    ...props
  }: React.PropsWithChildren<{ titleCenter?: React.ReactNode } & Record<string, unknown>>) =>
    React.createElement(
      'sheet',
      props,
      titleCenter ? React.createElement('sheet-title-center', null, titleCenter) : null,
      children ?? null,
    ),
}));
mock.module('@/components/kortix/sheet-parts', () => ({ SheetScrollView: host('sheet-scroll') }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/components/ui/icon', () => ({ Icon: none }));
mock.module('@/lib/haptics', () => ({ haptics: { tap: () => {}, selection: () => {}, success: () => {} } }));
mock.module('@/lib/icons', () => ({ CopyIcon: null, XIcon: null }));
mock.module('@/lib/logger', () => ({ log: { error: () => {} } }));
mock.module('@/lib/markdown/markdown-layout', () => ({ RADIUS: { lg: 12, md: 8 }, web: (n: number) => n }));
mock.module('@/lib/utils/theme', () => ({
  THEME: {
    light: { background: '#fff', foreground: '#000', muted: '#eee', mutedForeground: '#666', border: '#ddd', card: '#fff' },
    dark: { background: '#000', foreground: '#fff', muted: '#222', mutedForeground: '#aaa', border: '#333', card: '#111' },
  },
  withAlpha: (color: string) => color,
}));
mock.module('@/lib/code-theme', () => ({ languageLabel: () => 'mermaid' }));
mock.module('@/lib/highlight/shiki', () => ({ ensureLanguage: async () => {} }));
mock.module('@/lib/highlight/use-code-tokens', () => ({ useCodeTokens: () => null }));
mock.module('../code-block', () => ({
  CodeBlock: ({ caption }: { caption?: React.ReactNode }) => React.createElement('codeblock', null, caption),
  CodeCard: ({ caption, actions, children }: Record<string, React.ReactNode>) =>
    React.createElement('codecard', null, caption, actions, children),
  ExpandButton: host('expand'),
  WrappedCode: host('wrapped-code'),
}));
mock.module('../copy-button', () => ({ CopyButton: none }));
mock.module('../markdown-theme', () => ({ markdownPalette: () => ({ border: '#ccc', strong: '#000' }) }));
mock.module('./MermaidRendererHost', () => ({ MermaidRendererPortal: none }));

const DIAGRAM_SVG = '<svg viewBox="0 0 100 50"><style>.messageText{fill:#f4f4f5}</style><g></g></svg>';
// Distinct per test: the shared queue caches outcomes for the whole process.
const DIRECTIVE_CHART = '%%{init: {"theme":"base"}}%%\ngraph TD;A-->B';
const FRONT_MATTER_CHART = '---\ntitle: t\n---\ngraph TD;A-->B';
const SEQUENCE_CHART = 'sequenceDiagram;Alice->>Bob: Hi';
const GARBAGE_CHART = 'hello world';

let MermaidBlock: typeof import('./MermaidBlock').MermaidBlock;
let mermaidRenderQueue: typeof import('./mermaid-render-queue').mermaidRenderQueue;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ MermaidBlock } = await import('./MermaidBlock'));
  ({ mermaidRenderQueue } = await import('./mermaid-render-queue'));
});

let tree: ReactTestRenderer | undefined;
beforeEach(() => {
  liquidGlassAvailable = false;
  throwInPreview = false;
});
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  webviewSources.length = 0;
});

const sent: { id: number; chart: string }[] = [];
const inject = (script: string) => {
  const match = /^window\.__kortixMermaidRender\((.*)\);true;$/.exec(script);
  if (!match) throw new Error(`unexpected script ${script}`);
  sent.push(JSON.parse(match[1]));
};

const isNode = (name: string) => (node: { type: unknown }) => node.type === name;
const codeblocks = () => tree!.root.findAll((n) => isNode('codeblock')(n)).length;
const webviews = () => tree!.root.findAll((n) => isNode('webview')(n)).length;
/** The diagram card mounts its WebView once its row has a width: fake the layout event. */
const fireLayout = () =>
  act(() => {
    const node = tree!.root.find(
      (n) => isNode('view')(n) && typeof (n.props as { onLayout?: unknown }).onLayout === 'function'
    );
    (node.props as { onLayout: (event: { nativeEvent: { layout: { width: number } } }) => void }).onLayout({
      nativeEvent: { layout: { width: 350 } },
    });
  });
const renderBlock = (chart: string) =>
  act(() => {
    tree = create(<MermaidBlock chart={chart} language="mermaid" isDark={false} />);
  });
/** The fake renderer answers the one pending request, as the page would post. */
const answer = (svg: string) => {
  const request = sent[sent.length - 1];
  mermaidRenderQueue.handleMessage(JSON.stringify({ id: request.id, svg }));
  return act(async () => {});
};

describe('MermaidBlock', () => {
  test('a directive-first chart renders a diagram, not the code block', async () => {
    renderBlock(DIRECTIVE_CHART);
    // Until the diagram has rendered, its card holds the place with a loader.
    expect(codeblocks()).toBe(0);
    expect(tree!.root.findAll(isNode('loader'))).toHaveLength(1);

    mermaidRenderQueue.attach(inject);
    // The queue asked the renderer to render the chart it received: no client
    // gate rejected the directive-first source.
    expect(sent[sent.length - 1].chart).toBe(DIRECTIVE_CHART);
    await answer(DIAGRAM_SVG);
    fireLayout();

    expect(codeblocks()).toBe(0);
    expect(webviews()).toBe(1);
    // The page gets Mermaid's own stylesheet: without it, dark labels are black.
    expect(webviewSources[0].html).toContain(DIAGRAM_SVG);
  });

  test('a front-matter chart renders a diagram, not the code block', async () => {
    renderBlock(FRONT_MATTER_CHART);
    mermaidRenderQueue.attach(inject);
    expect(sent[sent.length - 1].chart).toBe(FRONT_MATTER_CHART);
    await answer(DIAGRAM_SVG);
    fireLayout();

    expect(codeblocks()).toBe(0);
    expect(webviews()).toBe(1);
  });

  test('a tap opens zoomable fullscreen sheet with Code | Preview in titleCenter', async () => {
    renderBlock(SEQUENCE_CHART);
    mermaidRenderQueue.attach(inject);
    await answer(DIAGRAM_SVG);
    fireLayout();

    expect(webviews()).toBe(1);

    // Tap the diagram preview to open the fullscreen sheet.
    act(() => {
      const pressable = tree!.root.find((n) => isNode('pressable')(n) && n.props.accessibilityRole === 'imagebutton');
      (pressable.props as { onPress: () => void }).onPress();
    });
    expect(webviews()).toBe(2);
    expect(webviewSources.at(-1)!.html).toContain('user-scalable=yes');

    // Fullscreen sheet places the Code | Preview toggle inside titleCenter (no duplicate toggle in body).
    const sheet = tree!.root.find(isNode('sheet'));
    const titleCenter = sheet.find(isNode('sheet-title-center'));
    const headerTabs = titleCenter.findAll((n) => isNode('pressable')(n) && n.props.accessibilityRole === 'tab');
    expect(headerTabs.map((n) => n.props.accessibilityLabel)).toEqual(['Code', 'Preview']);
    expect(sheet.findAll((n) => isNode('view')(n) && n.props.accessibilityRole === 'tablist')).toHaveLength(1);
  });

  test('Code is placed on the left of Preview and switches between source and diagram', async () => {
    renderBlock('flowchart TD;Code-->Preview');
    mermaidRenderQueue.attach(inject);
    await answer(DIAGRAM_SVG);
    fireLayout();

    const tabs = tree!.root.findAll((n) => isNode('pressable')(n) && n.props.accessibilityRole === 'tab');
    expect(tabs.map((n) => n.props.accessibilityLabel)).toEqual(['Code', 'Preview']);

    const pick = (view: 'code' | 'preview') =>
      act(() => {
        const tab = tree!.root.find((n) => isNode('pressable')(n) && n.props.testID === `mermaid-tab-${view}`);
        (tab.props as { onPress: () => void }).onPress();
      });

    pick('code');
    expect(codeblocks()).toBe(1);
    expect(webviews()).toBe(0);
    pick('preview');
    fireLayout();
    expect(codeblocks()).toBe(0);
    expect(webviews()).toBe(1);
  });

  test('toggle uses native Liquid Glass when available (iOS 26+) and default opaque track otherwise (Android)', async () => {
    liquidGlassAvailable = true;
    renderBlock('flowchart TD;Glass-->Native');
    mermaidRenderQueue.attach(inject);
    await answer(DIAGRAM_SVG);
    expect(tree!.root.findAll(isNode('liquid-glass'))).toHaveLength(1);

    act(() => tree?.unmount());
    liquidGlassAvailable = false;
    renderBlock('flowchart TD;Default-->Android');
    await answer(DIAGRAM_SVG);
    expect(tree!.root.findAll(isNode('liquid-glass'))).toHaveLength(0);
  });

  test('MermaidErrorBoundary catches preview crashes and falls back to the code block', async () => {
    const prevError = console.error;
    console.error = () => {};
    try {
      renderBlock('flowchart TD;Crash-->Fallback');
      mermaidRenderQueue.attach(inject);
      await answer(DIAGRAM_SVG);
      throwInPreview = true;
      fireLayout();
      expect(codeblocks()).toBe(1);
    } finally {
      console.error = prevError;
    }
  });

  test('garbage source still ends as a code block through the renderer failure mapping', async () => {
    renderBlock(GARBAGE_CHART);
    mermaidRenderQueue.attach(inject);
    expect(sent[sent.length - 1].chart).toBe(GARBAGE_CHART);
    mermaidRenderQueue.handleMessage(
      JSON.stringify({ id: sent[sent.length - 1].id, error: 'UnknownDiagramError: No diagram type detected' })
    );
    await act(async () => {});

    expect(codeblocks()).toBe(1);
    expect(webviews()).toBe(0);
  });
});
