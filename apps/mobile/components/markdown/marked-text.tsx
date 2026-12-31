/**
 * Text that carries what is drawn over it: the fade of the words that have
 * just streamed in, and Find in chat's matches. Every leaf of the markdown
 * (words, inline code, code lines) renders through `MarkedText`, so both work
 * in a heading, a table cell or a code block alike. With neither, it is one
 * plain `MarkdownText`.
 */
import { createContext, useContext, useEffect, useRef, type ComponentRef, type ReactNode, type RefObject } from 'react';
import { StyleSheet, View, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';
import { useColorScheme } from 'nativewind';

import { fadeColor, rampAlpha } from '@/lib/markdown/reveal-fade';
import { lastCodePoint, markSpans, type FindRange, type TextMarks } from '@/lib/markdown/text-marks';

import { FONT_FAMILY } from '@/lib/utils/fonts';

import { IOS_TEXT_VIEW, MarkdownText, type MarkdownTextProps } from './markdown-text';
import { markdownPalette } from './markdown-theme';

/** The marks of the block being rendered. Null: draw the text as it is. */
export const TextMarksContext = createContext<TextMarks | null>(null);

/** Find in chat, for one piece of text: the query, and which of its matches is current. */
export interface FindScope {
  query: string;
  /** Ordinal inside this text; null when the current match is elsewhere. */
  active: number | null;
}
export const FindScopeContext = createContext<FindScope | null>(null);

/** Told where the current match is on the screen, so the page can scroll to it. */
export const FindReporterContext = createContext<((windowY: number) => void) | null>(null);

/** Where a node's text stands in its block (`annotateText`). */
export interface TextPlace {
  textStart?: number;
  textFromEnd?: number;
  chipNext?: boolean;
}

type MarkedTextProps = Omit<MarkdownTextProps, 'children' | 'style'> & {
  text: string;
  place?: TextPlace;
  /** Overrides the block's marks: text outside markdown (a user message). */
  marks?: TextMarks | null;
  style?: StyleProp<TextStyle>;
};

const NOT_FOUND = Symbol('not-found');

/**
 * Inspects a single style property without allocating a merged object via
 * `StyleSheet.flatten`. Walks nested arrays right-to-left (last write wins),
 * falling back to `StyleSheet.flatten` only for legacy numeric style IDs.
 */
function readStyleProp<K extends keyof TextStyle>(
  style: StyleProp<TextStyle>,
  key: K,
): TextStyle[K] | typeof NOT_FOUND {
  if (!style || typeof style === 'boolean') return NOT_FOUND;
  if (typeof style === 'number') {
    const flat = StyleSheet.flatten(style);
    return flat && key in flat ? flat[key] : NOT_FOUND;
  }
  if (Array.isArray(style)) {
    for (let i = style.length - 1; i >= 0; i--) {
      const val = readStyleProp(style[i] as StyleProp<TextStyle>, key);
      if (val !== NOT_FOUND) return val;
    }
    return NOT_FOUND;
  }
  return key in style ? (style as TextStyle)[key] : NOT_FOUND;
}

/**
 * Italic words take Roobert's own italic face. iOS cannot slant a loaded font,
 * and `fontStyle` is turned off so no platform slants the real one again.
 * Only flattens when `fontStyle` is actually `'italic'`.
 */
function italicFace(style: StyleProp<TextStyle>): StyleProp<TextStyle> {
  if (readStyleProp(style, 'fontStyle') !== 'italic') return style;
  const flat = StyleSheet.flatten(style);
  if (flat?.fontStyle !== 'italic') return style;
  const bold = flat.fontFamily === FONT_FAMILY.semibold || flat.fontFamily === FONT_FAMILY.semiboldItalic;
  return {
    ...flat,
    fontFamily: bold ? FONT_FAMILY.semiboldItalic : FONT_FAMILY.italic,
    fontWeight: undefined,
    fontStyle: 'normal',
  };
}

/**
 * The space a chip (inline code, a key, a highlight) keeps from the text on
 * both sides: letter spacing on its own last letter, and on the letter before
 * it. The iOS text view draws the fill's inner space into both
 * (`RNUITextViewLayoutManager`, the uitextview patch).
 */
const CHIP_TAIL = 4.5;
const CHIP_LEAD = 2.5;

function withChipSpace(text: string, style: StyleProp<TextStyle>, chipNext: boolean | undefined): ReactNode {
  if (!IOS_TEXT_VIEW || !text) return text;
  const bg = readStyleProp(style, 'backgroundColor');
  const space = bg !== NOT_FOUND && bg ? CHIP_TAIL : chipNext ? CHIP_LEAD : 0;
  if (!space) return text;
  // One character, a surrogate pair whole, read from the end: `Array.from`
  // built an array of a 1 MB paragraph's every character to find it.
  const last = lastCodePoint(text);
  return [
    text.slice(0, -last.length),
    <MarkdownText key="tail" style={[style, { letterSpacing: space }]}>
      {last}
    </MarkdownText>,
  ];
}

export function MarkedText({ text, place, marks: ownMarks, style: givenStyle, ...props }: MarkedTextProps) {
  const style = italicFace(givenStyle);
  const blockMarks = useContext(TextMarksContext);
  const { colorScheme } = useColorScheme();
  const marks = ownMarks === undefined ? blockMarks : ownMarks;
  const spans = marks ? markSpans(text, place?.textStart ?? 0, place?.textFromEnd ?? text.length, marks) : null;
  if (!spans || (spans.length === 1 && spans[0].alpha === 1 && spans[0].match === 'none')) {
    return (
      <MarkdownText {...props} style={style}>
        {withChipSpace(text, style, place?.chipNext)}
      </MarkdownText>
    );
  }
  const palette = markdownPalette(colorScheme === 'dark');
  const flat =
    Array.isArray(style) || typeof style === 'number'
      ? (StyleSheet.flatten(style) ?? {})
      : ((style as TextStyle | null | undefined) ?? {});
  const color = typeof flat.color === 'string' ? flat.color : palette.text;
  return (
    <MarkdownText {...props} style={style}>
      {spans.map((span, index) => {
        const spanStyle: { color?: string; textDecorationColor?: string; backgroundColor?: string } = {};
        if (span.alpha < 1) {
          spanStyle.color = fadeColor(color, span.alpha);
          if (typeof flat.textDecorationColor === 'string') {
            spanStyle.textDecorationColor = fadeColor(flat.textDecorationColor, span.alpha);
          }
          if (typeof flat.backgroundColor === 'string') {
            spanStyle.backgroundColor = fadeColor(flat.backgroundColor, span.alpha);
          }
        }
        if (span.match !== 'none') {
          spanStyle.backgroundColor = span.match === 'active' ? palette.findActive : palette.findMatch;
        }
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: Spans carry no state; positions are their identity.
          <MarkdownText key={index} style={[style, spanStyle]}>
            {index === spans.length - 1 && (flat.backgroundColor || !spanStyle.backgroundColor)
              ? withChipSpace(span.text, [style, spanStyle], place?.chipNext)
              : span.text}
          </MarkdownText>
        );
      })}
    </MarkdownText>
  );
}

/** The ink of what stands at `place`: a list marker, a task circle, a table cell. */
export function useRevealAlpha(place: TextPlace | undefined): number {
  const marks = useContext(TextMarksContext);
  if (!marks?.ramp || place?.textFromEnd === undefined) return 1;
  return rampAlpha(marks.ramp, place.textFromEnd + (marks.after ?? 0));
}

export function RevealView({ place, style, children }: { place?: TextPlace; style?: StyleProp<ViewStyle>; children: ReactNode }) {
  const alpha = useRevealAlpha(place);
  return <View style={alpha < 1 ? [style, { opacity: alpha }] : style}>{children}</View>;
}

/**
 * Reports the current match once it is laid out. A long paragraph is one view,
 * so the match's height in it is estimated from how far into the text it is.
 */
export function useReportActiveMatch(ranges: readonly FindRange[] | null | undefined, textLength: number): RefObject<ComponentRef<typeof View> | null> {
  const ref = useRef<ComponentRef<typeof View> | null>(null);
  const report = useContext(FindReporterContext);
  const active = ranges?.find((range) => range.active);
  const fraction = active && textLength > 0 ? active.start / textLength : null;
  useEffect(() => {
    if (fraction === null || !report) return;
    const frame = requestAnimationFrame(() => {
      ref.current?.measureInWindow((_x, y, _width, height) => {
        if (Number.isFinite(y)) report(y + height * fraction);
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [fraction, report]);
  return ref;
}
