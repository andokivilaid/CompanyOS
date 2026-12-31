/**
 * Math in a message — web renders `$…$`, `$$…$$`, and ```math / latex / tex /
 * katex fences with KaTeX; the app draws the same TeX as SVG
 * (`lib/math/tex-to-svg.ts`, MathJax 4 with the TeX font).
 *
 * Sizes follow web's stylesheet: `.kortix-markdown .katex { font-size: 1.05em }`,
 * so one math em is 1.05 × the surrounding text size.
 * Invalid TeX — an unknown macro, or a formula that is still streaming —
 * renders as the raw source in the muted colour, like KaTeX's `errorColor`
 * on web.
 */
import { memo, useContext, useEffect, useState } from 'react';
import { View } from 'react-native';
import { ScrollView } from 'react-native-gesture-handler';
import { SvgXml } from 'react-native-svg';

import type { TexSvg } from '@/lib/math/tex-to-svg';
import { RADIUS, TYPE, web } from '@/lib/markdown/markdown-layout';
import { FONT_FAMILY } from '@/lib/utils/fonts';

import { OpenFenceContext, StreamingBlockContext } from './markdown-streaming-context';
import { MarkdownText } from './markdown-text';
import { markdownPalette, MONO_FONT } from './markdown-theme';

/** `.kortix-markdown .katex { font-size: 1.05em }`. */
const MATH_EM_SCALE = 1.05;

/** One math em at the mobile conversation size. */
const BLOCK_MATH_FONT_SIZE = TYPE.body.fontSize * MATH_EM_SCALE;

/**
 * Component-level LRU cache storing both rendered SVGs and `null` parse-failure
 * sentinels. Checked synchronously during render without loading MathJax; cache
 * misses defer `require('@/lib/math/tex-to-svg')` + conversion to an async
 * effect so opening a math-heavy thread never freezes the JS thread, and invalid
 * TeX never retries on every streaming tick.
 */
const TEX_CACHE_LIMIT = 500;
const texCache = new Map<string, TexSvg | null>();
/** Populated once MathJax loads off the first render pass. */
let loadedTexToSvg: ((tex: string, display: boolean) => TexSvg) | null = null;

function cacheKey(tex: string, display: boolean): string {
  return `${display ? 'D' : 'I'}${tex}`;
}

function cacheSet(key: string, value: TexSvg | null): void {
  texCache.delete(key);
  texCache.set(key, value);
  if (texCache.size > TEX_CACHE_LIMIT) {
    texCache.delete(texCache.keys().next().value as string);
  }
}

function convertSync(tex: string, display: boolean, key: string): TexSvg | null {
  if (!loadedTexToSvg) return null;
  let result: TexSvg | null = null;
  try {
    result = loadedTexToSvg(tex, display);
  } catch {
    result = null;
  }
  cacheSet(key, result);
  return result;
}

function useTexSvg(tex: string, display: boolean, skip = false): TexSvg | null {
  const key = skip ? '' : cacheKey(tex, display);
  // Once MathJax is already loaded, compute inline formulas synchronously on
  // cache miss so `InlineMath` mounts its inline `<View><SvgXml /></View>` on
  // the very first render instead of swapping `<MarkdownText>` → `<View>`
  // inside iOS `RNUITextView` during streaming ticks.
  if (!skip && !display && !texCache.has(key) && loadedTexToSvg) {
    convertSync(tex, false, key);
  }
  const hasCached = !skip && texCache.has(key);
  const cached = hasCached ? (texCache.get(key) ?? null) : null;

  const [resolved, setResolved] = useState<{ key: string; svg: TexSvg | null } | null>(() =>
    hasCached ? { key, svg: cached } : null,
  );

  useEffect(() => {
    if (skip) return;
    if (texCache.has(key)) {
      const hit = texCache.get(key) ?? null;
      setResolved((prev) => (prev && prev.key === key && prev.svg === hit ? prev : { key, svg: hit }));
      return;
    }

    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      let result: TexSvg | null = null;
      try {
        // MathJax is large: load it on the first formula, off the render pass.
        if (!loadedTexToSvg) {
          const { texToSvg } = require('@/lib/math/tex-to-svg') as typeof import('@/lib/math/tex-to-svg');
          loadedTexToSvg = texToSvg;
        }
        result = loadedTexToSvg(tex, display);
      } catch {
        result = null;
      }
      cacheSet(key, result);
      if (!cancelled) {
        setResolved({ key, svg: result });
      }
    }, 0);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key, tex, display, skip]);

  if (skip) return null;
  if (hasCached) return cached;
  return resolved && resolved.key === key ? resolved.svg : null;
}

/** viewBox units (1/1000 em) → px at `fontSize`. */
function px(units: number, fontSize: number): number {
  return (units / 1000) * fontSize;
}

interface InlineMathProps {
  tex: string;
  isDark: boolean;
  /** Size of the text around the formula; the math em is 1.05× this. */
  fontSize?: number;
  /** Colour of the text around the formula (`currentColor` in the SVG). */
  color?: string;
}

/**
 * `$…$` inside a line of text. React Native bottom-aligns an inline view on
 * the text baseline (RCTTextLayoutManager.mm, TextInlineViewPlaceholderSpan.kt),
 * so the SVG shifts down by its depth to put the formula's baseline on the
 * text's baseline.
 */
export const InlineMath = memo(function InlineMath({
  tex,
  isDark,
  fontSize = TYPE.body.fontSize,
  color,
}: InlineMathProps) {
  const svg = useTexSvg(tex, false);
  const palette = markdownPalette(isDark);

  if (!svg) {
    return (
      <MarkdownText key="math-fallback" style={{ color: palette.muted }}>
        {tex}
      </MarkdownText>
    );
  }

  const em = fontSize * MATH_EM_SCALE;
  // Integer ceiling bounds match RNUITextViewShadowNode's pixel rounding so
  // RNSVGSvgView always lays out at a crisp, non-clipped box.
  const width = Math.max(1, Math.ceil(px(svg.width, em)));
  const height = Math.max(1, Math.ceil(px(svg.height, em)));
  const translateY = Math.round(px(svg.depth, em) * 2) / 2;
  return (
    <View
      key="math-svg"
      collapsable={false}
      accessible
      accessibilityLabel={tex}
      style={{
        width,
        height,
        overflow: 'visible',
        transform: translateY ? [{ translateY }] : undefined,
      }}>
      <SvgXml xml={svg.xml} width={width} height={height} color={color ?? palette.text} />
    </View>
  );
});

interface BlockMathProps {
  tex: string;
  isDark: boolean;
  /**
   * `fence`: a ```math / latex / tex / katex block — web's `KaTeXBlock`, `py-3`
   * around the formula and a bordered code-style box on error.
   * `display` (default): `$$…$$` — web's `.katex-display`; the block's 1em
   * margins come from `markdown-layout.ts` (`math`).
   */
  variant?: 'display' | 'fence';
  /** For `display` (`$$…$$`) blocks, true once the closing `$$` line arrived. */
  closed?: boolean;
}

/**
 * Display math: centred, scrolling sideways when wider than the message
 * (`.katex-display { overflow-x: auto }`).
 */
export const BlockMath = memo(function BlockMath({
  tex,
  isDark,
  variant = 'display',
  closed,
}: BlockMathProps) {
  const isOpenFence = useContext(OpenFenceContext);
  const isStreamingBlock = useContext(StreamingBlockContext);
  // Render closed `$$…$$` blocks immediately even when an enclosing message
  // streams as one block (e.g. a reply containing reference link definitions);
  // only hold back an unclosed tail block or an open ```math fence.
  const isStreaming =
    variant === 'fence' ? isOpenFence : isStreamingBlock && closed !== true;
  const source = variant === 'fence' ? tex.trim() : tex;
  const svg = useTexSvg(source, true, isStreaming);
  const palette = markdownPalette(isDark);

  if (!svg) {
    if (variant === 'fence') {
      // Web: `border-border bg-muted text-muted-foreground rounded-md border px-4 py-3 font-mono text-sm`.
      return (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{
            borderWidth: 1,
            borderColor: palette.border,
            backgroundColor: palette.tableHeader,
            borderRadius: RADIUS.md,
          }}
          contentContainerStyle={{ paddingHorizontal: web(4), paddingVertical: web(3) }}>
          <MarkdownText
            selectable
            style={{
              fontFamily: MONO_FONT,
              fontSize: TYPE.sm.fontSize,
              lineHeight: TYPE.sm.lineHeight,
              letterSpacing: -0.35,
              color: palette.muted,
            }}>
            {source}
          </MarkdownText>
        </ScrollView>
      );
    }
    // Like KaTeX's `span.katex-error`: use the surrounding message type.
    return (
      <MarkdownText
        selectable
        style={{
          fontFamily: FONT_FAMILY.regular,
          fontSize: TYPE.body.fontSize,
          lineHeight: TYPE.body.lineHeight,
          color: palette.muted,
        }}>
        {source}
      </MarkdownText>
    );
  }

  const width = Math.max(1, Math.ceil(px(svg.width, BLOCK_MATH_FONT_SIZE)));
  const height = Math.max(1, Math.ceil(px(svg.height, BLOCK_MATH_FONT_SIZE)));
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={{
        flexGrow: 1,
        justifyContent: 'center',
        paddingVertical: variant === 'fence' ? web(3) : 2,
      }}>
      <View collapsable={false} accessible accessibilityLabel={source} style={{ width, height }}>
        <SvgXml xml={svg.xml} width={width} height={height} color={palette.strong} />
      </View>
    </ScrollView>
  );
});
