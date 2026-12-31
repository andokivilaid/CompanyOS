/**
 * Shared setup of the KRTX-5818 tool-output text tests: the five tool cards
 * whose output a user selects, rendered with only their host views stubbed.
 * `react-native-uitextview`'s JS and `MarkdownText` stay real, so the native
 * text path runs as it does on a device. `iosTextView` is what the binary has:
 * `MarkdownText` picks its branch once, at import, so each branch needs its own
 * test file (`bun test --isolate`).
 */
import { mockGraph } from '@/lib/testing/mock-graph';
import type { ToolCallBlock } from '@kortix/sdk';
import React from 'react';
import { type ReactTestInstance, type ReactTestRenderer, act, create } from 'react-test-renderer';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) =>
  function Host({ children, ...props }: HostProps) {
    return React.createElement(name, props, children);
  };
const none = () => null;
const flatten = (style: unknown): object =>
  Array.isArray(style)
    ? Object.assign({}, ...style.map(flatten))
    : typeof style === 'object' && style !== null
      ? style
      : {};
// Any palette key or spacing token: a stable value, so the styles stay real objects.
const tokens = <T,>(value: T) => new Proxy({}, { get: () => value });

/** The native views of `react-native-uitextview`, found by reference. */
export const NativeTextView = host('RNUITextView');
export const NativeTextSpan = host('RNUITextViewChild');
/** React Native's `Text` and the design-system `Text`, the fallback render. */
export const ReactNativeText = host('rntext');
export const DesignText = host('text');
const ToolDetailContext = React.createContext<string | false>(false);

/** Synthetic: punctuation, non-ASCII, an empty line, a long wrapped line. */
const LINES = [
  'Line one: "quoted", (parens) & symbols — €42.',
  'Grüße, naïve café, 日本語, ✓',
  '',
  `${'a long wrapped line that runs past the screen width '.repeat(6)}end.`,
  'last line',
];
const SOURCE = LINES.join('\n');

const completedCall = (
  name: string,
  input: Record<string, unknown>,
  output: string,
): ToolCallBlock => ({
  id: `block-${name}`,
  type: 'tool_call',
  call_id: `call-${name}`,
  name,
  kind: 'other',
  input,
  status: 'complete',
  result: { content: [{ type: 'text', text: output }], is_error: false },
});

/** One tool output: the element, and the selectable texts it shows, in order. */
export interface ToolOutputCase {
  name: string;
  element: React.ReactElement;
  texts: string[];
}

export async function loadToolOutputs({ iosTextView }: { iosTextView: boolean }) {
  await mockGraph(
    [
      'components/session/tool/tools/bash-tool.tsx',
      'components/session/tool/tools/pty-read-tool.tsx',
      'components/session/tool/tool-error.tsx',
      'components/session/tool/shared/infrastructure.tsx',
      'components/session/tool/shared/inline-diff-view.tsx',
    ],
    [
      // The text path under test stays real: the library's JS and its wrapper.
      'components/markdown/markdown-text',
      'lib/ui/literal-text',
      'react-native-uitextview',
      'components/session/tool/tools/bash-tool',
      'components/session/tool/tools/pty-read-tool',
      'components/session/tool/tool-error',
      'components/session/tool/shared/infrastructure',
      'components/session/tool/shared/inline-diff-view',
      // The parsers that decide what each card shows.
      '@kortix/sdk',
      '@kortix/shared',
      'lib/session/tool-part-accessors',
      'lib/session/tool-output-parsers',
      'lib/session/tools/files-bash',
      'lib/session/tools/files-pty',
      'lib/session/activity',
      'lib/session/unified-diff',
    ],
    {
      'react-native': {
        Platform: {
          OS: iosTextView ? 'ios' : 'android',
          select: (o: Record<string, unknown>) => (iosTextView ? o.ios : o.android) ?? o.default,
        },
        UIManager: {
          hasViewManagerConfig: (name: string) => iosTextView && name === 'RNUITextView',
        },
        StyleSheet: { flatten, create: (s: unknown) => s, hairlineWidth: 1 },
        codegenNativeComponent: (name: string) =>
          name === 'RNUITextView' ? NativeTextView : NativeTextSpan,
        Text: ReactNativeText,
        View: host('view'),
        Pressable: host('pressable'),
        ScrollView: host('scroll'),
      },
      nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
      '@/components/ui/text': { Text: DesignText },
      '@/lib/utils/fonts': { FONT_FAMILY: { regular: 'Roobert-Regular' } },
      '@/lib/session/user-message': { webSpace: (n: number) => n * 4 },
      '@/lib/session/disclosure-store': {
        disclosureKey: (kind: string, id: string) => `${kind}:${id}`,
        // Every fold is open: the stack trace and the earlier PTY lines render.
        useDisclosureState: () => ({ open: true, toggle: () => {} }),
      },
      '@/lib/code-theme': { normalizeLanguage: (language: string) => language },
      '@/lib/utils/tone': { useTone: () => 'light' },
      // Two coloured tokens per non-empty line, as Shiki splits a line.
      '@/lib/highlight/use-code-tokens': {
        useCodeTokens: (code: string) => ({
          highlighted: true,
          lines: code.split('\n').map((line) => {
            const half = Math.ceil(line.length / 2);
            return line
              ? [
                  { content: line.slice(0, half), color: 'a' },
                  { content: line.slice(half), color: 'b' },
                ]
              : [];
          }),
        }),
      },
      'components/session/tool/shared/styles': {
        TURN_TYPE: { xs: {}, xsRelaxed: {}, diff: { fontSize: 12.8 } },
        TURN_SPACE: tokens(4),
        FONT_MEDIUM: 'medium',
        monoFont: 'mono',
        useTurnPalette: () => tokens('#000'),
      },
      'components/session/tool/shared/surface': {
        ToolDetailContext,
        ToolScroll: host('tool-scroll'),
        ToolCopyButton: none,
        useToolCardFrame: () => ({}),
        useToolCardPad: () => 0,
        useToolIndent: () => 0,
        useToolRowVariant: () => ({ chain: false }),
      },
      'components/session/tool/shared/result-card': { ToolResultCard: host('result-card') },
      'components/session/tool/shared/code-card': {
        HighlightedCode: host('code'),
        ToolMarkdown: host('markdown'),
        ToolOutputCard: host('output-card'),
      },
      'components/session/tool/shared/output-block': { FoldedSection: host('folded') },
      'components/session/tool/shared/registry': { ToolRegistry: { register: () => {} } },
    },
  );
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  const { BashTool } = await import('./tools/bash-tool');
  const { PtyReadTool } = await import('./tools/pty-read-tool');
  const { ToolError } = await import('./tool-error');
  const { ToolOutputFallback, RawOutputBlock } = await import('./shared/infrastructure');
  const { InlineDiffView } = await import('./shared/inline-diff-view');

  // 30 lines: 6 fold away as "earlier", the last 24 stay visible.
  const terminal = Array.from({ length: 30 }, (_, i) => `${i + 1}: ${LINES[i % LINES.length]}`);
  const trace = [
    'Traceback (most recent call last):',
    '  File "/tmp/example.py", line 3, in <module>',
    '    main()',
    'ValueError: bad value',
  ].join('\n');
  const failure = `Request failed: ${JSON.stringify({ message: 'Nested detail: "quoted" — €42', status: 422 })}`;
  const hint = 'Try again with a smaller file.\nOr split it in two.';

  const cases: ToolOutputCase[] = [
    {
      name: 'the plain shell output',
      element: <BashTool call={completedCall('bash', { command: 'cat notes.txt' }, SOURCE)} />,
      texts: [SOURCE],
    },
    {
      name: 'the terminal output, its folded earlier lines and visible tail,',
      element: (
        <PtyReadTool
          call={completedCall(
            'pty_read',
            { id: 'pty_1' },
            `<pty_output id="pty_1" status="running">\n${terminal.join('\n')}\n</pty_output>`,
          )}
        />
      ),
      texts: [terminal.slice(0, 6).join('\n'), terminal.slice(6).join('\n')],
    },
    {
      name: 'a tool error, its summary and opened stack trace,',
      // The card drops the `Error: ` prefix from the summary.
      element: (
        <ToolError
          error={`Error: synthetic failure — Grüße "quoted"\n${trace}`}
          partId="part-error"
        />
      ),
      texts: ['synthetic failure — Grüße "quoted"', trace],
    },
    {
      name: 'the `{success:false}` failure card, its summary, detail and hint,',
      element: (
        <ToolOutputFallback output={JSON.stringify({ success: false, error: failure, hint })} />
      ),
      texts: [failure, 'Nested detail: "quoted" — €42', hint],
    },
    {
      name: 'the raw output block',
      element: <RawOutputBlock output={SOURCE} />,
      texts: [SOURCE],
    },
    {
      name: 'each diff line',
      element: (
        <InlineDiffView
          oldValue={['keep one', 'old: "quoted" — €42', 'keep two'].join('\n')}
          newValue={['keep one', 'new: Grüße, 日本語 ✓', 'keep two'].join('\n')}
          filename="notes.txt"
        />
      ),
      texts: ['keep one', 'old: "quoted" — €42', 'new: Grüße, 日本語 ✓', 'keep two'],
    },
  ];

  let tree: ReactTestRenderer | undefined;
  /** The tool row's body alone, as the activity sheet's detail draws it. */
  const render = (element: React.ReactElement): ReactTestInstance => {
    act(() => {
      tree = create(
        <ToolDetailContext.Provider value="body">{element}</ToolDetailContext.Provider>,
      );
    });
    if (!tree) throw new Error('Expected the renderer to mount');
    return tree.root;
  };
  const unmount = () => {
    act(() => tree?.unmount());
    tree = undefined;
  };
  return { cases, render, unmount };
}
