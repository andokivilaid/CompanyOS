/**
 * Inline code in a message — web's `components/markdown/code/inline-code.tsx`
 * and `inline-chip.tsx`.
 *
 * - A hex colour gets a swatch of the colour in front of the value.
 * - A URL opens in the browser (http, https, mailto only — `safe-link.ts`).
 * - A file path opens through `MarkdownActions.onOpenFile` when the screen
 *   provides one; without a provider it stays plain.
 * - Inside a markdown link the chip never takes the press: the link does.
 *
 * A soft rounded fill and no outline (Jay, 2026-12-22). A `<kbd>` key is the
 * same fill in the text font.
 *
 * On Android the chip is an inline `View` inside the paragraph `Text`: a nested
 * Text cannot draw a radius or padding there. Metrics are `INLINE_CODE`; the baseline placement per platform is
 * `inlineCodeAnchor` (both in markdown-layout.ts).
 *
 * An inline view never wraps, so a long span is drawn as several chips side
 * by side (`splitInlineCode`). A line can break between two of them. Only the
 * first piece draws the left edge and only the last draws the right edge, so
 * pieces on one line read as one chip, and a chip cut by a line break is open
 * at the cut — web's default `box-decoration-break: slice`.
 *
 * iOS with the `UITextView` (`IOS_TEXT_VIEW`): the code is a `MarkdownText`
 * span of the paragraph instead, so it wraps, selects and copies with the text
 * around it. The patched native view rounds the span's fill. It turns every
 * child that is not one of its spans into an image attachment, so a chip there
 * offered Copy Image and copied U+FFFC instead of the code (KRTX-5873).
 *
 * Elsewhere the chip's text is its own selectable `Text`: selecting or copying
 * the surrounding paragraph does not include the code.
 */
import { createContext, useContext } from 'react';
import { Platform, useWindowDimensions, View, type TextStyle } from 'react-native';

import { classifyInlineCode, inlineCodeChips } from '@/lib/markdown/inline-code';
import { INLINE_CODE, inlineCodeAnchor, RADIUS, TYPE } from '@/lib/markdown/markdown-layout';

import { FONT_FAMILY } from '@/lib/utils/fonts';

import { IOS_TEXT_VIEW, MarkdownText } from './markdown-text';
import { MarkedText, TextMarksContext, useRevealAlpha, type TextPlace } from './marked-text';
import { markdownPalette, MONO_FONT, type MarkdownPalette } from './markdown-theme';
import { openExternalLink } from '@/lib/utils/open-link';

export interface MarkdownActions {
  /** Open a file path mentioned in a message (e.g. in the session file viewer). */
  onOpenFile?: (path: string) => void;
}

const MarkdownActionsContext = createContext<MarkdownActions>({});

/** Lets a screen make file paths in rendered markdown tappable. */
export const MarkdownActionsProvider = MarkdownActionsContext.Provider;

export function useMarkdownActions(): MarkdownActions {
  return useContext(MarkdownActionsContext);
}

/** Text style of the line the chip sits in. */
interface InlineCodeLine {
  fontSize?: number;
  lineHeight?: number;
}

/**
 * U+200D ZERO WIDTH JOINER, iOS only. TextKit takes a paragraph's line height
 * from its FIRST character, and React Native gives an inline view's character
 * no paragraph style, so a paragraph that opened with a chip lost its 24.38px
 * line height (measured: 21.71px). This joiner carries the line's style in
 * front of every chip. It is set in the system font because Roobert has no
 * glyph for it, and a fallback font moved the baseline 2px. Line breaking: a
 * joiner never breaks from what follows it, and after a space it breaks like
 * a letter, so the chip still wraps as a word.
 */
const JOINER = '‍';

/**
 * A square of the colour, on a checkerboard so an alpha hex reads as
 * translucent, with a ring so `#fff` shows on a light chip. Its bottom edge
 * sits on the chip text's baseline, like web's `align-baseline`.
 */
function HexSwatch({ hex, palette, baseline }: { hex: string; palette: MarkdownPalette; baseline: number }) {
  const half = INLINE_CODE.swatchSize / 2;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        width: INLINE_CODE.swatchSize,
        height: INLINE_CODE.swatchSize,
        marginRight: INLINE_CODE.swatchGap,
        marginBottom: baseline,
        borderRadius: RADIUS.swatch,
        overflow: 'hidden',
      }}
    >
      <View style={{ position: 'absolute', left: 0, top: 0, width: half, height: half, backgroundColor: palette.swatchChecker }} />
      <View style={{ position: 'absolute', left: half, top: half, width: half, height: half, backgroundColor: palette.swatchChecker }} />
      <View
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          backgroundColor: hex,
          borderRadius: RADIUS.swatch,
          borderWidth: 1,
          borderColor: palette.swatchRing,
        }}
      />
    </View>
  );
}

export function InlineCode({
  code,
  isDark,
  insideLink = false,
  line = TYPE.body,
  keycap = false,
  place,
  maxWidth,
}: {
  code: string;
  isDark: boolean;
  /** Rendered inside a markdown link: the link handles the press. */
  insideLink?: boolean;
  /** Font size and line height of the surrounding text. Defaults to message body text. */
  line?: InlineCodeLine;
  /** A keyboard key (`<kbd>`): the same fill, in the text font. */
  keycap?: boolean;
  /** Where the code stands in its block, for the streaming fade and Find in chat. */
  place?: TextPlace;
  /** The width of the line, when it is narrower than a message (a table column). A chip never wraps. */
  maxWidth?: number;
}) {
  const palette = markdownPalette(isDark);
  const marks = useContext(TextMarksContext);
  const alpha = useRevealAlpha(place);
  // One step under the text around it, in a heading or a table cell too.
  const fontSize = Math.round((line.fontSize ?? TYPE.body.fontSize) * (keycap ? 0.88 : 0.86) * 10) / 10;
  const { onOpenFile } = useMarkdownActions();
  // System text size scales the chip's text line; border and padding stay fixed.
  const { fontScale } = useWindowDimensions();
  const text = code.trim();
  const kind = keycap ? 'plain' : classifyInlineCode(text);

  let onPress: (() => void) | undefined;
  if (!insideLink && kind === 'url') {
    // The shared guard: http(s)/mailto only, a failed open never rejects.
    onPress = () => openExternalLink(text);
  } else if (!insideLink && kind === 'path' && onOpenFile) {
    onPress = () => onOpenFile(text);
  }
  const accessibilityRole = onPress ? (kind === 'url' ? 'link' : 'button') : undefined;

  const family: TextStyle = keycap
    ? { fontFamily: FONT_FAMILY.medium, ...(Platform.OS === 'ios' ? { fontWeight: '500' } : null) }
    : {
        fontFamily: MONO_FONT,
        ...(Platform.OS === 'ios' ? { fontWeight: '500' } : null),
        letterSpacing: INLINE_CODE.letterSpacing,
      };

  const fits = maxWidth
    ? Math.max(1, Math.floor((maxWidth - 2 * INLINE_CODE.paddingX) / (INLINE_CODE.charWidth * fontScale)))
    : undefined;
  const chips = IOS_TEXT_VIEW ? null : inlineCodeChips(code, kind, fits);
  if (IOS_TEXT_VIEW || chips === null) {
    // A span of the paragraph, so it selects, copies and wraps with it. The
    // press of a surrounding link comes from the parent span. The line height
    // is the paragraph's: a line that starts with code took none, and was 4 pt shorter.
    // Elsewhere only a span too long for chips (`INLINE_CODE_CHIP_MAX_CHARS`).
    return (
      <MarkedText
        text={code}
        place={place}
        onPress={onPress}
        accessibilityRole={accessibilityRole}
        style={{ ...family, fontSize, lineHeight: line.lineHeight, color: palette.strong, backgroundColor: palette.inlineCodeBg }}
      />
    );
  }

  const anchor = inlineCodeAnchor(Platform.OS, line, fontScale);
  const textBaseline = INLINE_CODE.textBaselineFromBottom * fontScale;
  const lineHeight = line.lineHeight ?? TYPE.body.lineHeight;
  // A chip is one view: it fades and highlights whole.
  const start = place?.textStart ?? 0;
  const match = marks?.ranges?.find((range) => range.start < start + code.length && range.end > start);
  const fill = match ? (match.active ? palette.findActive : palette.findMatch) : palette.inlineCodeBg;

  const pieces = chips;
  const last = pieces.length - 1;

  return (
    <>
      {Platform.OS === 'ios' ? (
        <MarkdownText style={{ fontFamily: 'System', fontSize: line.fontSize, lineHeight }}>
          {JOINER}
        </MarkdownText>
      ) : null}
      {pieces.map((piece, index) => {
        const isFirst = index === 0;
        const isLast = index === last;
        const startRadius = isFirst ? RADIUS.inlineCode : 0;
        const endRadius = isLast ? RADIUS.inlineCode : 0;
        return (
          // The inline view is the whole chip; nothing renders outside it,
          // because Android clips children to their parent's bounds.
          <View
            key={index}
            // One accessibility element for the whole span: the first piece
            // carries the full text, the others are hidden.
            accessibilityElementsHidden={!isFirst}
            importantForAccessibility={isFirst ? 'auto' : 'no-hide-descendants'}
            style={{
              height: anchor.height,
              overflow: 'visible',
              transform: [{ translateY: anchor.translateY }],
              opacity: alpha,
            }}
          >
            <View
              style={{
                flexShrink: 0,
                flexDirection: 'row',
                alignItems: 'flex-end',
                backgroundColor: fill,
                borderTopLeftRadius: startRadius,
                borderBottomLeftRadius: startRadius,
                borderTopRightRadius: endRadius,
                borderBottomRightRadius: endRadius,
                paddingLeft: isFirst ? INLINE_CODE.paddingX : 0,
                paddingRight: isLast ? INLINE_CODE.paddingX : 0,
                paddingVertical: INLINE_CODE.paddingY,
              }}
            >
              {kind === 'hex' ? <HexSwatch hex={text} palette={palette} baseline={textBaseline} /> : null}
              <MarkdownText
                selectable={!insideLink}
                numberOfLines={1}
                onPress={onPress}
                accessibilityRole={accessibilityRole}
                accessibilityLabel={isFirst && last > 0 ? code : undefined}
                style={{
                  ...family,
                  fontSize: INLINE_CODE.fontSize,
                  lineHeight: INLINE_CODE.lineHeight,
                  color: palette.text,
                  includeFontPadding: false,
                }}
              >
                {piece}
              </MarkdownText>
            </View>
          </View>
        );
      })}
    </>
  );
}
