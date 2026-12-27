import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { View, useWindowDimensions } from 'react-native';
import { ScrollView as GHScrollView } from 'react-native-gesture-handler';

import { InlineCode } from '@/components/markdown/inline-code';
import { InlineMath } from '@/components/markdown/math';
import { MarkdownText } from '@/components/markdown/markdown-text';
import { OpenFenceContext, StreamingBlockContext } from '@/components/markdown/markdown-streaming-context';
import { openExternalLink } from '@/lib/utils/open-link';
import type { MarkdownPalette } from '@/components/markdown/markdown-theme';
import { FONT_FAMILY } from '@/lib/utils/fonts';
import { MARKDOWN_BORDER_WIDTH, RADIUS, TYPE } from '@/lib/markdown/markdown-layout';
import {
  nodeText,
  TABLE_CELL_PADDING_X,
  TABLE_CELL_PADDING_Y,
  fitColumnWidths,
  tableSections,
  type TableSection,
} from '@/lib/markdown/table-layout';

export type AstNode = {
  key: string;
  type: string;
  content?: string;
  sourceInfo?: string;
  markup?: string;
  index: number;
  attributes?: Record<string, unknown>;
  children: AstNode[];
};

/** `SelectableMarkdownTextProps.surface`, for the tables below. */
export const MarkdownSurfaceContext = createContext<string | undefined>(undefined);

/** Inline content of a table cell: bold, italic, strike, code, links. */
function renderCellContent(cell: AstNode, isDark: boolean, palette: MarkdownPalette): React.ReactNode {
  const inline = cell.children ?? [];
  // Cells usually hold one wrapper node around the actual inline content.
  const nodes = inline.length === 1 && inline[0].children?.length ? inline[0].children : inline;
  if (nodes.length === 0) return nodeText(cell);

  return nodes.map((n, i) => {
    switch (n.type) {
      case 'text':
        return n.content ?? '';
      case 'softbreak':
      case 'hardbreak':
        return '\n';
      case 'strong':
        return (
          <MarkdownText key={i} style={{ fontFamily: FONT_FAMILY.semibold, fontWeight: '600', color: palette.strong }}>
            {nodeText(n)}
          </MarkdownText>
        );
      case 'em':
        return (
          <MarkdownText key={i} style={{ fontStyle: 'italic', color: palette.em }}>
            {nodeText(n)}
          </MarkdownText>
        );
      case 's':
        return (
          <MarkdownText key={i} style={{ textDecorationLine: 'line-through', color: palette.muted }}>
            {nodeText(n)}
          </MarkdownText>
        );
      case 'code_inline':
        return <InlineCode key={i} code={n.content ?? ''} isDark={isDark} line={TYPE.sm} />;
      case 'math_inline':
        return (
          <InlineMath key={i} tex={n.content ?? ''} isDark={isDark} fontSize={TYPE.sm.fontSize} color={palette.strong} />
        );
      case 'link':
        return (
          <MarkdownText
            key={i}
            accessibilityRole="link"
            style={{
              color: palette.link,
              fontFamily: FONT_FAMILY.medium,
              fontWeight: '500',
              textDecorationLine: 'underline',
              textDecorationColor: palette.linkDecoration,
            }}
            onPress={() => openExternalLink(n.attributes?.href)}
          >
            {nodeText(n)}
          </MarkdownText>
        );
      default:
        return nodeText(n);
    }
  });
}

const EMPTY_MEASURED: Readonly<Record<string, number>> = Object.freeze({});

/**
 * Lightweight content + inline-type signature for invalidating cached cell widths
 * when AST node keys stay structurally stable across updates without remounting
 * the table or running `JSON.stringify` over the entire AST.
 */
function inlineSignature(node: AstNode): string {
  if (!node.children || node.children.length === 0) {
    return `${node.type}:${node.content ?? ''}`;
  }
  let out = `${node.type}(`;
  for (let i = 0; i < node.children.length; i++) {
    if (i > 0) out += ',';
    out += inlineSignature(node.children[i]);
  }
  return `${out})`;
}

function tableSignature(sections: TableSection<AstNode>[]): string {
  let out = '';
  for (let s = 0; s < sections.length; s++) {
    const sec = sections[s];
    out += sec.isHeader ? 'H[' : 'B[';
    for (let r = 0; r < sec.rows.length; r++) {
      if (r > 0) out += ';';
      const row = sec.rows[r];
      for (let c = 0; c < row.length; c++) {
        if (c > 0) out += '|';
        const cell = row[c];
        out += `${cell.key}=${inlineSignature(cell)}`;
      }
    }
    out += ']';
  }
  return out;
}

/** Native text measurement decides the mode; the estimate used by GenUI stays separate. */
export function MarkdownTable({
  node,
  palette,
  isDark,
}: {
  node: AstNode;
  palette: MarkdownPalette;
  isDark: boolean;
}) {
  const { fontScale } = useWindowDimensions();
  return <MeasuredTable key={fontScale} node={node} palette={palette} isDark={isDark} />;
}

function MeasuredTable({
  node,
  palette,
  isDark,
}: {
  node: AstNode;
  palette: MarkdownPalette;
  isDark: boolean;
}) {
  const fill = useContext(MarkdownSurfaceContext) ?? palette.tableBody;
  const isOpenFence = useContext(OpenFenceContext);
  const isStreamingBlock = useContext(StreamingBlockContext);
  const isStreaming = isOpenFence || isStreamingBlock;

  const [viewport, setViewport] = useState(0);
  const [measuredState, setMeasuredState] = useState<{
    signature: string;
    widths: Readonly<Record<string, number>>;
  }>({ signature: '', widths: EMPTY_MEASURED });

  const sections = useMemo(() => tableSections(node), [node]);
  const signature = useMemo(() => (isStreaming ? '' : tableSignature(sections)), [isStreaming, sections]);
  const measured = !isStreaming && measuredState.signature === signature ? measuredState.widths : EMPTY_MEASURED;

  const colCount = useMemo(
    () => Math.max(0, ...sections.flatMap((s) => s.rows.map((r) => r.length))),
    [sections]
  );
  const cells = useMemo(() => sections.flatMap((s) => s.rows.flat()), [sections]);
  const uniqueCellCount = useMemo(() => new Set(cells.map((cell) => cell.key)).size, [cells]);
  const ready = !isStreaming && cells.length > 0 && cells.every((cell) => measured[cell.key] !== undefined);

  const pendingRef = useRef<{
    signature: string;
    widths: Record<string, number>;
    count: number;
    raf: number | null;
  }>({ signature: '', widths: {}, count: 0, raf: null });

  useEffect(
    () => () => {
      if (pendingRef.current.raf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingRef.current.raf);
        pendingRef.current.raf = null;
      }
    },
    []
  );

  const widths = useMemo(
    () =>
      Array.from({ length: colCount }, (_, col) =>
        Math.ceil(
          Math.max(0, ...sections.flatMap((s) => s.rows.map((row) => measured[row[col]?.key] ?? 0))) +
            2 * TABLE_CELL_PADDING_X +
            MARKDOWN_BORDER_WIDTH
        )
      ),
    [colCount, sections, measured]
  );
  const fits = ready && viewport > 0 && widths.reduce((sum, width) => sum + width, 0) <= viewport;
  const colWidths = useMemo(() => fitColumnWidths(widths, viewport), [widths, viewport]);
  const body = useMemo(() => sections.filter((section) => !section.isHeader), [sections]);
  const headers = sections.find((s) => s.isHeader)?.rows[0] ?? [];
  const label = (col: number) => nodeText(headers[col]).trim() || String(col + 1);
  const textStyle = { ...TYPE.sm, fontFamily: FONT_FAMILY.regular, color: palette.strong };
  if (colCount === 0) return <View />;

  return (
    <View
      testID="markdown-table"
      onLayout={(e) => {
        const next = e.nativeEvent.layout.width - 2 * MARKDOWN_BORDER_WIDTH;
        setViewport((prev) => (prev === next ? prev : next));
      }}
      style={{
        borderWidth: MARKDOWN_BORDER_WIDTH,
        borderColor: palette.border,
        borderRadius: RADIUS.sm,
        backgroundColor: fill,
      }}>
      {!isStreaming && !ready && viewport > 0 ? (
        // A horizontal content box gives text its intrinsic width on both native engines.
        // It is invisible, non-interactive and absent from the accessibility tree.
        <GHScrollView
          horizontal
          scrollEnabled={false}
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={{ position: 'absolute', height: 1, width: '100%', opacity: 0 }}>
          {sections.flatMap((section) =>
            section.rows.flatMap((row) =>
              row.map((cell) => (
                <MarkdownText
                  key={cell.key}
                  style={{
                    ...textStyle,
                    fontFamily: section.isHeader ? FONT_FAMILY.semibold : FONT_FAMILY.regular,
                    fontWeight: section.isHeader ? '600' : '400',
                  }}
                  onLayout={(e) => {
                    const width = e.nativeEvent.layout.width;
                    const pending = pendingRef.current;
                    if (pending.signature !== signature) {
                      if (pending.raf !== null && typeof cancelAnimationFrame === 'function') {
                        cancelAnimationFrame(pending.raf);
                        pending.raf = null;
                      }
                      pending.signature = signature;
                      pending.widths = {};
                      pending.count = 0;
                    }
                    if (pending.widths[cell.key] === undefined) {
                      pending.count += 1;
                    }
                    pending.widths[cell.key] = width;
                    if (pending.count >= uniqueCellCount) {
                      if (pending.raf !== null && typeof cancelAnimationFrame === 'function') {
                        cancelAnimationFrame(pending.raf);
                        pending.raf = null;
                      }
                      const committed = { ...pending.widths };
                      setMeasuredState({ signature, widths: committed });
                    } else if (pending.raf === null && typeof requestAnimationFrame === 'function') {
                      const capturedSignature = signature;
                      pending.raf = requestAnimationFrame(() => {
                        pending.raf = null;
                        if (pending.signature !== capturedSignature) return;
                        setMeasuredState({ signature: capturedSignature, widths: { ...pending.widths } });
                      });
                    }
                  }}>
                  {renderCellContent(cell, isDark, palette)}
                </MarkdownText>
              ))
            )
          )}
        </GHScrollView>
      ) : null}
      {fits
        ? sections.flatMap((section, sIdx) =>
            section.rows.map((row, rIdx) => (
              <View
                key={`${sIdx}-${rIdx}`}
                style={{
                  flexDirection: 'row',
                  borderTopWidth: sIdx + rIdx > 0 ? MARKDOWN_BORDER_WIDTH : 0,
                  borderTopColor: palette.border,
                  backgroundColor: section.isHeader ? palette.tableHeader : undefined,
                }}>
                {Array.from({ length: colCount }, (_, col) => (
                  <View
                    key={col}
                    style={{
                      width: colWidths[col],
                      alignItems: 'flex-start',
                      borderLeftWidth: col > 0 ? MARKDOWN_BORDER_WIDTH : 0,
                      borderLeftColor: palette.border,
                      paddingHorizontal: TABLE_CELL_PADDING_X,
                      paddingVertical: TABLE_CELL_PADDING_Y,
                    }}>
                    <MarkdownText
                      selectable
                      accessibilityRole={section.isHeader ? 'header' : undefined}
                      accessibilityLabel={
                        section.isHeader
                          ? label(col)
                          : `${label(col)}: ${nodeText(row[col]) || '—'}`
                      }
                      style={{
                        ...textStyle,
                        fontFamily: section.isHeader ? FONT_FAMILY.semibold : FONT_FAMILY.regular,
                        fontWeight: section.isHeader ? '600' : '400',
                        textAlign: 'left',
                        maxWidth: '100%',
                      }}>
                      {row[col] && nodeText(row[col]) ? renderCellContent(row[col], isDark, palette) : '—'}
                    </MarkdownText>
                  </View>
                ))}
              </View>
            ))
          )
        : (body.length ? body : sections)
            .flatMap((section, sIdx) =>
              section.rows.map((row, rIdx) => (
                <View
                  key={`${sIdx}-${rIdx}`}
                  style={{
                    padding: TABLE_CELL_PADDING_X,
                    gap: TABLE_CELL_PADDING_Y,
                    borderTopWidth: sIdx + rIdx > 0 ? MARKDOWN_BORDER_WIDTH : 0,
                    borderTopColor: palette.border,
                  }}>
                  {Array.from({ length: colCount }, (_, col) => (
                    <MarkdownText
                      key={col}
                      selectable
                      accessibilityRole={
                        col === 0 && nodeText(row[0]).trim() ? 'header' : undefined
                      }
                      accessibilityLabel={`${label(col)}: ${nodeText(row[col]) || '—'}`}
                      style={{
                        ...textStyle,
                        maxWidth: '100%',
                        fontFamily:
                          col === 0 && nodeText(row[0]).trim()
                            ? FONT_FAMILY.semibold
                            : FONT_FAMILY.regular,
                      }}>
                      <MarkdownText
                        style={{
                          fontFamily: FONT_FAMILY.medium,
                          fontWeight: '500',
                          color: palette.muted,
                        }}>
                        {label(col)}:{' '}
                      </MarkdownText>
                      {row[col] && nodeText(row[col])
                        ? renderCellContent(row[col], isDark, palette)
                        : '—'}
                    </MarkdownText>
                  ))}
                </View>
              ))
            )}
    </View>
  );
}
