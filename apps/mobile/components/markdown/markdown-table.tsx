import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';
import {
  Platform,
  StyleSheet,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type TextProps,
  type TextStyle,
} from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { ScrollView as GHScrollView } from 'react-native-gesture-handler';

import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { InlineCode } from '@/components/markdown/inline-code';
import { InlineMath } from '@/components/markdown/math';
import { MarkdownText } from '@/components/markdown/markdown-text';
import { MarkedText, useRevealAlpha } from '@/components/markdown/marked-text';
import { openExternalLink } from '@/lib/utils/open-link';
import type { MarkdownPalette } from '@/components/markdown/markdown-theme';
import { FONT_FAMILY } from '@/lib/utils/fonts';
import { shiftedText } from '@/lib/markdown/inline-html-plugin';
import { TYPE } from '@/lib/markdown/markdown-layout';
import { fadeColor } from '@/lib/markdown/reveal-fade';
import { withAlpha } from '@/lib/utils/theme';
import {
  TABLE_COLUMN_GAP,
  computeMobileTableLayout,
  nodeText,
  tableColumnCount,
  tableColumnMeta,
  tableSections,
} from '@/lib/markdown/table-layout';

export type AstNode = {
  key: string;
  type: string;
  content?: string;
  sourceInfo?: string;
  markup?: string;
  index: number;
  attributes?: Record<string, unknown>;
  /** What the syntax plugin noted on the token: a task item's state, a callout's kind. */
  sourceMeta?: unknown;
  /** Place in the block's text (`lib/markdown/text-marks.ts`). */
  textStart?: number;
  textFromEnd?: number;
  children: AstNode[];
};

function noop() {}

/**
 * Android: a selectable `Text` with no press handler of its own drops taps on
 * nested link spans (KRTX-562). A no-op handler restores link taps while
 * `accessibilityRole="text"` keeps TalkBack from announcing cells as links.
 */
const ANDROID_LINK_TAPS: Partial<TextProps> =
  Platform.OS === 'android' ? { onPress: noop, accessibilityRole: 'text' as const } : {};

/** `SelectableMarkdownTextProps.surface`, for the right-edge horizontal scroll fade. */
export const MarkdownSurfaceContext = createContext<string | undefined>(undefined);

/** Space beside the message a wide table may scroll through, so it runs to the screen's edge. */
export const TableBleedContext = createContext(0);

const HEADER_TEXT_STYLE: TextStyle = {
  ...TYPE.table,
  fontFamily: FONT_FAMILY.semibold,
  ...(Platform.OS === 'ios' ? { fontWeight: '600' } : null),
};

const BODY_TEXT_STYLE: TextStyle = {
  ...TYPE.table,
  fontFamily: FONT_FAMILY.regular,
  ...(Platform.OS === 'ios' ? { fontWeight: '400' } : null),
};

/**
 * Body rows drawn at first, and added by each Show more rows. Every row is a
 * native view per cell: a 1 MB table has hundreds of thousands of them.
 */
const FIRST_ROWS = 100;
const MORE_ROWS = 200;

const HEADER_PAD_TOP = 4;
const HEADER_PAD_BOTTOM = 11;
const ROW_PAD_VERTICAL = 13;
const SCROLL_FADE_WIDTH = 28;
const SCROLL_END_TOLERANCE = 6;

const HAIRLINE = StyleSheet.hairlineWidth ?? 0.5;

/** A cell with a link, inline code, a key or a formula needs native press/inline views. */
function hasRichInline(node: AstNode | undefined): boolean {
  return (node?.children ?? []).some(
    (child) => RICH_INLINE.has(child.type) || hasRichInline(child),
  );
}
const RICH_INLINE = new Set(['link', 'code_inline', 'math_inline', 'kbd']);

/** What a mark adds to the text inside it. Marks nest: bold in a link in a highlight. */
function inlineMark(type: string, palette: MarkdownPalette): TextStyle | null {
  switch (type) {
    case 'strong':
      return {
        fontFamily: FONT_FAMILY.semibold,
        ...(Platform.OS === 'ios' ? { fontWeight: '600' } : null),
        color: palette.strong,
      };
    case 'em':
      return { fontStyle: 'italic' };
    case 's':
      return { textDecorationLine: 'line-through', textDecorationColor: palette.mutedDecoration, color: palette.muted };
    case 'u':
      return { textDecorationLine: 'underline', textDecorationColor: palette.strong };
    case 'mark':
      return { backgroundColor: palette.highlight, color: palette.strong };
    case 'link':
      return { color: palette.link, textDecorationLine: 'underline', textDecorationColor: palette.linkDecoration };
    default:
      return null;
  }
}

/** Inline content of a table cell, in the cell's own type. */
function renderInline(node: AstNode, style: TextStyle, isDark: boolean, palette: MarkdownPalette, width: number, href?: unknown): React.ReactNode {
  return node.children.map((child, i) => {
    switch (child.type) {
      case 'text':
        return (
          <MarkedText
            key={i}
            text={child.content ?? ''}
            place={child}
            style={style}
            {...(href ? { accessibilityRole: 'link' as const, onPress: () => openExternalLink(href) } : null)}
          />
        );
      case 'softbreak':
      case 'hardbreak':
        return '\n';
      case 'code_inline':
      case 'kbd':
        return (
          <InlineCode key={i} code={child.content ?? ''} keycap={child.type === 'kbd'} isDark={isDark} line={TYPE.table} place={child} maxWidth={width} />
        );
      case 'math_inline':
        return (
          <InlineMath key={i} tex={child.content ?? ''} isDark={isDark} fontSize={TYPE.table.fontSize} color={palette.strong} />
        );
      case 'sub':
      case 'sup': {
        const shifted = shiftedText(child.content ?? '', child.type);
        return (
          <MarkedText
            key={i}
            text={shifted ?? child.content ?? ''}
            place={child}
            style={{ ...style, ...(shifted === null ? { fontSize: 11 } : { fontFamily: Platform.OS === 'ios' ? 'System' : 'sans-serif' }) }}
          />
        );
      }
      default: {
        const mark = inlineMark(child.type, palette);
        return (
          <React.Fragment key={i}>
            {renderInline(child, mark ? { ...style, ...mark } : style, isDark, palette, width, child.type === 'link' ? child.attributes?.href : href)}
          </React.Fragment>
        );
      }
    }
  });
}

/** One row's rule, in step with the words above it as they fade in. */
function TableRow({ place, color, width, children, ...padding }: {
  place: AstNode | undefined;
  color: string;
  width: number;
  paddingTop: number;
  paddingBottom: number;
  children: React.ReactNode;
}) {
  const alpha = useRevealAlpha(place);
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'flex-start',
        ...padding,
        borderBottomWidth: width,
        borderBottomColor: fadeColor(color, alpha),
      }}>
      {children}
    </View>
  );
}

/**
 * Native mobile borderless Markdown table:
 * - Zero outer box border, zero vertical cell dividers, zero filled header box.
 * - First column aligns flush with surrounding prose.
 * - Semibold headers over a crisp bottom hairline; airy body rows over subtle
 *   horizontal hairlines; numeric columns right-aligned with `tabular-nums`.
 * - Compact tables (2–4 cols) fit naturally inside the viewport with clean cell
 *   wrapping; genuinely wide tables scroll smoothly horizontally with a subtle
 *   right-edge fade cue instead of collapsing into stacked key-value cards.
 */
export function MarkdownTable({
  node,
  palette,
  isDark,
}: {
  node: AstNode;
  palette: MarkdownPalette;
  isDark: boolean;
}) {
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const surface = useContext(MarkdownSurfaceContext) ?? palette.tableBody;
  const bleed = useContext(TableBleedContext);
  const [viewport, setViewport] = useState(0);
  const [atScrollEnd, setAtScrollEnd] = useState(false);
  const [bodyLimit, setBodyLimit] = useState(FIRST_ROWS);

  const sections = useMemo(() => tableSections(node), [node]);
  const colCount = useMemo(() => tableColumnCount(sections), [sections]);
  const columnMeta = useMemo(() => tableColumnMeta(sections, colCount), [sections, colCount]);

  // Seed with typical transcript width (`windowWidth - 32`) before onLayout
  // reports so there is zero mount flicker or layout jump.
  const effectiveViewport = viewport > 0 ? viewport : Math.max(0, windowWidth - 32);
  const layout = useMemo(
    () => computeMobileTableLayout(sections, colCount, effectiveViewport, fontScale),
    [sections, colCount, effectiveViewport, fontScale],
  );

  const headers = sections.find((s) => s.isHeader)?.rows[0] ?? [];
  const label = (col: number) => nodeText(headers[col]).trim() || String(col + 1);

  const headerBorderColor = palette.tableHeaderBorder ?? palette.border;
  const rowBorderColor = palette.tableRowBorder ?? palette.border;

  const handleLayout = useCallback((e: LayoutChangeEvent) => {
    const next = Math.floor(e.nativeEvent.layout.width);
    setViewport((prev) => (prev === next ? prev : next));
  }, []);

  const handleScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    const ended = contentOffset.x + layoutMeasurement.width >= contentSize.width - SCROLL_END_TOLERANCE;
    setAtScrollEnd((prev) => (prev === ended ? prev : ended));
  }, []);

  const fadeColors = useMemo(
    () => [withAlpha(surface, 0), withAlpha(surface, 0.92)] as const,
    [surface],
  );

  if (colCount === 0) return <View />;

  const flatRows: Array<{ isHeader: boolean; row: AstNode[]; key: string }> = [];
  let bodyRows = 0;
  let hiddenRows = 0;
  for (let sIdx = 0; sIdx < sections.length; sIdx++) {
    const section = sections[sIdx];
    for (let rIdx = 0; rIdx < section.rows.length; rIdx++) {
      if (!section.isHeader && bodyRows++ >= bodyLimit) {
        hiddenRows += 1;
        continue;
      }
      flatRows.push({
        isHeader: section.isHeader,
        row: section.rows[rIdx],
        key: `${sIdx}-${rIdx}`,
      });
    }
  }

  const tableContent = (
    <View style={{ width: layout.scrollable ? layout.totalWidth : '100%' }}>
      {flatRows.map(({ isHeader, row, key }, rowIndex) => {
        const isLastRow = rowIndex === flatRows.length - 1;
        const borderBottomWidth = isHeader || !isLastRow ? HAIRLINE : 0;
        const borderBottomColor = isHeader ? headerBorderColor : rowBorderColor;
        return (
          <TableRow
            key={key}
            place={row[0]}
            color={borderBottomColor}
            width={borderBottomWidth}
            paddingTop={isHeader ? HEADER_PAD_TOP : ROW_PAD_VERTICAL}
            paddingBottom={isHeader ? HEADER_PAD_BOTTOM : ROW_PAD_VERTICAL}
          >
            {Array.from({ length: colCount }, (_, col) => {
              const cell = row[col];
              const raw = nodeText(cell);
              const meta = columnMeta[col] ?? { align: 'left', numeric: false };
              const alignItems =
                meta.align === 'right'
                  ? 'flex-end'
                  : meta.align === 'center'
                    ? 'center'
                    : 'flex-start';
              const cellStyle: TextStyle = {
                ...(isHeader ? HEADER_TEXT_STYLE : BODY_TEXT_STYLE),
                color: isHeader ? palette.strong : palette.text,
                textAlign: meta.align,
                // Always pass an array (never `undefined`) because RN 0.88
                // Fabric maps `undefined` diffs to `null` and crashes inside
                // `processFontVariant(null)` (`null.split(' ')`).
                fontVariant: meta.numeric ? ['tabular-nums'] : [],
                maxWidth: '100%',
              };
              const interactive = hasRichInline(cell);
              return (
                <View
                  key={col}
                  style={{
                    width: layout.colWidths[col],
                    marginLeft: col > 0 ? TABLE_COLUMN_GAP : 0,
                    alignItems,
                  }}
                >
                  <MarkdownText
                    selectable
                    iosFallbackTextInput={!interactive}
                    {...ANDROID_LINK_TAPS}
                    accessibilityRole={isHeader ? 'header' : ANDROID_LINK_TAPS.accessibilityRole}
                    accessibilityLabel={
                      isHeader ? label(col) : `${label(col)}: ${raw || '—'}`
                    }
                    style={cellStyle}
                  >
                    {cell && raw ? renderInline(cell, cellStyle, isDark, palette, layout.colWidths[col]) : '—'}
                  </MarkdownText>
                </View>
              );
            })}
          </TableRow>
        );
      })}
    </View>
  );

  return (
    <View testID="markdown-table" onLayout={handleLayout}>
      {layout.scrollable ? (
        <View style={{ marginHorizontal: -bleed }}>
          <GHScrollView
            horizontal
            nestedScrollEnabled
            showsHorizontalScrollIndicator={false}
            onScroll={handleScroll}
            scrollEventThrottle={32}
            contentContainerStyle={bleed ? { paddingHorizontal: bleed } : undefined}
          >
            {tableContent}
          </GHScrollView>
          {!atScrollEnd ? (
            <LinearGradient
              pointerEvents="none"
              colors={fadeColors}
              start={{ x: 0, y: 0.5 }}
              end={{ x: 1, y: 0.5 }}
              style={{
                position: 'absolute',
                top: 0,
                right: 0,
                bottom: 0,
                width: SCROLL_FADE_WIDTH,
              }}
            />
          ) : null}
        </View>
      ) : (
        tableContent
      )}
      {hiddenRows > 0 ? (
        <Button
          testID="markdown-table-more"
          variant="ghost"
          size="sm"
          className="self-start"
          accessibilityLabel={`Show more rows, ${hiddenRows} not shown`}
          onPress={() => setBodyLimit((limit) => limit + MORE_ROWS)}
        >
          <Text>Show more rows</Text>
        </Button>
      ) : null}
    </View>
  );
}
