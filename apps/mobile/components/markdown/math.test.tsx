/**
 * Verifies BlockMath and InlineMath streaming + layout behavior:
 * - Closed `$$…$$` display blocks render SVG even when `StreamingBlockContext`
 *   is true (e.g. a single-block streaming message with reference links).
 * - Unclosed `$$…` tail blocks stay muted TeX until closed.
 * - InlineMath uses integer ceiling bounds (`collapsable={false}`, `overflow: 'visible'`)
 *   and computes subsequent formulas synchronously once MathJax is loaded so
 *   iOS `RNUITextView` mounts inline attachments on the first render.
 */
import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => ({ children, ...props }: HostProps) => React.createElement(name, props, children);

mock.module('react-native', () => ({ View: host('view') }));
mock.module('react-native-gesture-handler', () => ({ ScrollView: host('scroll') }));
mock.module('react-native-svg', () => ({ SvgXml: host('svgxml') }));
mock.module('@/components/markdown/markdown-text', () => ({ MarkdownText: host('md-text') }));
mock.module('@/components/markdown/markdown-theme', () => ({
  markdownPalette: () => ({
    text: '#111',
    strong: '#000',
    muted: '#777',
    border: '#ddd',
    tableHeader: '#f5f5f5',
  }),
  MONO_FONT: 'RoobertMono-Regular',
}));
mock.module('@/lib/markdown/markdown-layout', () => ({
  RADIUS: { md: 8 },
  TYPE: { body: { fontSize: 17, lineHeight: 26 }, sm: { fontSize: 14, lineHeight: 20 } },
  web: (n: number) => n * 4,
}));
mock.module('@/lib/utils/fonts', () => ({ FONT_FAMILY: { regular: 'Roobert-Regular' } }));
mock.module('@/lib/math/tex-to-svg', () => ({
  texToSvg: (tex: string) => ({
    xml: `<svg data-tex="${tex}"></svg>`,
    width: 3544.1,
    height: 844.9,
    depth: 352.1,
  }),
}));

let BlockMath: typeof import('./math').BlockMath;
let InlineMath: typeof import('./math').InlineMath;
let StreamingBlockContext: typeof import('./markdown-streaming-context').StreamingBlockContext;
let OpenFenceContext: typeof import('./markdown-streaming-context').OpenFenceContext;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ BlockMath, InlineMath } = await import('./math'));
  ({ StreamingBlockContext, OpenFenceContext } = await import('./markdown-streaming-context'));
});

let tree: ReactTestRenderer | undefined;
afterEach(() => {
  if (tree) act(() => tree?.unmount());
  tree = undefined;
});

const flushTimers = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
  });

describe('BlockMath', () => {
  test('renders closed $$...$$ block even while StreamingBlockContext is true', async () => {
    act(() => {
      tree = create(
        React.createElement(
          StreamingBlockContext.Provider,
          { value: true },
          React.createElement(BlockMath, { tex: 'E = mc^2', isDark: false, closed: true }),
        ),
      );
    });
    await flushTimers();
    const svgs = tree!.root.findAllByType('svgxml' as never);
    expect(svgs).toHaveLength(1);
    expect(svgs[0].props.xml).toContain('E = mc^2');
    expect(Number.isInteger(svgs[0].props.width)).toBe(true);
    expect(Number.isInteger(svgs[0].props.height)).toBe(true);
  });

  test('holds back unclosed $$... tail block while streaming', async () => {
    act(() => {
      tree = create(
        React.createElement(
          StreamingBlockContext.Provider,
          { value: true },
          React.createElement(BlockMath, { tex: '\\frac{a}{b', isDark: false, closed: false }),
        ),
      );
    });
    await flushTimers();
    expect(tree!.root.findAllByType('svgxml' as never)).toHaveLength(0);
    expect(tree!.root.findByType('md-text' as never).props.children).toBe('\\frac{a}{b');
  });

  test('renders closed ```math fence while StreamingBlockContext is true and OpenFenceContext is false', async () => {
    act(() => {
      tree = create(
        React.createElement(
          StreamingBlockContext.Provider,
          { value: true },
          React.createElement(
            OpenFenceContext.Provider,
            { value: false },
            React.createElement(BlockMath, { tex: '\\begin{bmatrix}1 & 2\\end{bmatrix}', isDark: false, variant: 'fence' }),
          ),
        ),
      );
    });
    await flushTimers();
    expect(tree!.root.findAllByType('svgxml' as never)).toHaveLength(1);
  });
});

describe('InlineMath', () => {
  test('resolves synchronously once MathJax is loaded and uses integer ceiling bounds', () => {
    // MathJax was already loaded in the BlockMath test above.
    act(() => {
      tree = create(React.createElement(InlineMath, { tex: 'A = \\pi r^2', isDark: false }));
    });
    // Mounted as SVG on first render — no MarkdownText -> View swap inside RNUITextView.
    const svgs = tree!.root.findAllByType('svgxml' as never);
    expect(svgs).toHaveLength(1);
    expect(svgs[0].props.xml).toContain('A = \\pi r^2');
    const wrapper = tree!.root.findByType('view' as never);
    expect(wrapper.props.collapsable).toBe(false);
    expect(wrapper.props.style.overflow).toBe('visible');
    expect(Number.isInteger(wrapper.props.style.width)).toBe(true);
    expect(Number.isInteger(wrapper.props.style.height)).toBe(true);
  });
});
