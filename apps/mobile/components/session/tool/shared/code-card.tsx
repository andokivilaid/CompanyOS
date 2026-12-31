import { useTone } from '@/lib/utils/tone';
/**
 * Code and markdown payloads under a tool row.
 *
 * Mirrors apps/web `tool/shared/infrastructure.tsx`:
 * - `ToolCodeCard` — `mt-1.5` seam + tool indent, the card frame
 *   (`border-border bg-popover rounded-md border`), a copy button pinned
 *   top-right, and a `max-h-96` scroll body with `p-3 pr-11` around Shiki
 *   highlighted source (`HighlightedCode`, the app's `min-light` / `min-dark`
 *   palette via `lib/highlight/use-code-tokens.ts`);
 * - `ToolCode` — the frameless pane for code already inside a card:
 *   `max-h-96`, `p-3`, mono `text-xs leading-[1.65] text-foreground/90`;
 * - `ToolMarkdownCard` — the same chrome as `ToolCodeCard` around rendered
 *   markdown, with YAML frontmatter shown as a key/value card above the body;
 * - `ToolMarkdown` — markdown inside a tool card (web
 *   `<div className={'text-sm'}><UnifiedMarkdown/>`).
 */

import { memo, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ScrollView, View } from 'react-native';
import { useColorScheme } from 'nativewind';
import { MARKDOWN_IT } from '@/components/markdown/markdown-parse';
import { SelectableMarkdownText } from '@/components/kortix/selectable-markdown';
import { CodeText } from '@/components/markdown/code-text';
import { MarkdownText } from '@/components/markdown/markdown-text';
import { Badge } from '@/components/ui/badge';
import { Text } from '@/components/ui/text';
import { useCodeTokens } from '@/lib/highlight/use-code-tokens';
import { normalizeLanguage } from '@/lib/code-theme';
import { joinWrappedLines } from '@/lib/markdown/join-wrapped-lines';
import { markdownCuts } from '@/lib/markdown/progressive';
import { webSpace } from '@/lib/session/user-message';
import { parseFrontmatter, type FrontmatterValue } from '@/lib/session/tool-part-accessors';
import { TURN_SPACE, TURN_TYPE, monoFont, useTurnPalette } from './styles';
import { ToolCopyButton, ToolDetailContext, useToolCardFrame, useToolCardPad, useToolIndent, ToolScroll } from './surface';

/** Shiki-highlighted source as one selectable text, as a markdown code block renders it (`CodeText`). */
export const HighlightedCode = memo(function HighlightedCode({
  code,
  language,
  color,
  typeStyle = TURN_TYPE.xsCode,
}: {
  code: string;
  language: string;
  /** Base colour for untokenised text. */
  color?: string;
  typeStyle?: { fontSize: number; lineHeight: number };
}) {
  const palette = useTurnPalette();
  const scheme = useTone();
  const { lines } = useCodeTokens(code, normalizeLanguage(language || 'text'), scheme);

  return <CodeText lines={lines} style={[typeStyle, { fontFamily: monoFont, color: color ?? palette.foreground90 }]} />;
});

/** The frame + seam + copy button + capped scroll body every payload card shares. */
function PayloadCard({
  copyText,
  children,
  horizontal = false,
}: {
  copyText?: string;
  children: ReactNode;
  horizontal?: boolean;
}) {
  const indent = useToolIndent();
  const frame = useToolCardFrame();
  const pad = useToolCardPad();
  // The sheet's title row holds the one Copy button (`activity-sheet.tsx`), so the text keeps the full width.
  const copies = useContext(ToolDetailContext) === null ? copyText : undefined;
  const body = { padding: pad, paddingRight: copies ? TURN_SPACE.copyReserve : pad };

  return (
    <View style={indent ? { marginTop: TURN_SPACE.gap1_5, marginLeft: indent } : undefined}>
      <View style={[{ position: 'relative', overflow: 'hidden' }, frame]}>
        <ToolScroll maxHeight={TURN_SPACE.outputMaxHeight} showsVerticalScrollIndicator>
          {horizontal ? (
            <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator={false} contentContainerStyle={body}>
              {children}
            </ScrollView>
          ) : (
            <View style={body}>{children}</View>
          )}
        </ToolScroll>
        {copies ? <ToolCopyButton text={copies} /> : null}
      </View>
    </View>
  );
}

export function ToolCodeCard({ code, language }: { code: string; language: string }) {
  if (!code) return null;
  return (
    <PayloadCard copyText={code} horizontal>
      <HighlightedCode code={code} language={language} />
    </PayloadCard>
  );
}

export function ToolCode({ code, language }: { code: string; language: string }) {
  return (
    <ToolScroll maxHeight={TURN_SPACE.outputMaxHeight}>
      <ScrollView
        horizontal
        nestedScrollEnabled
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ padding: TURN_SPACE.cardPad }}
      >
        <HighlightedCode code={code} language={language} />
      </ScrollView>
    </ToolScroll>
  );
}

/**
 * Markdown in a tool body (web `text-sm` + `UnifiedMarkdown`).
 * `surface`: the card fill behind it, for its tables.
 */
export function ToolMarkdown({ content, isStreaming = false, surface }: { content: string; isStreaming?: boolean; surface?: string }) {
  const { colorScheme } = useColorScheme();
  return (
    <SelectableMarkdownText isDark={colorScheme === 'dark'} isStreaming={isStreaming} surface={surface}>
      {content}
    </SelectableMarkdownText>
  );
}

function FrontmatterScalar({ value }: { value: string }) {
  const palette = useTurnPalette();
  const type = useContext(ToolDetailContext) === null ? TURN_TYPE.xs : TURN_TYPE.rowSm;
  const v = value.replace(/^['"](.*)['"]$/, '$1');
  return (
    <MarkdownText selectable style={[type, { fontFamily: 'Roobert-Regular', color: palette.foreground90 }]}>
      {v || '—'}
    </MarkdownText>
  );
}

/**
 * Web `MarkdownFrontmatterCard`: one row per key, the key muted, the value a
 * scalar or a wrap of `key: value` badges for a nested object.
 */
export function MarkdownFrontmatterCard({ data }: { data: Record<string, FrontmatterValue> }) {
  const palette = useTurnPalette();
  const detail = useContext(ToolDetailContext) !== null;
  const entries = Object.entries(data);
  if (entries.length === 0) return null;

  return (
    <View
      style={
        detail
          ? { marginBottom: webSpace(6), rowGap: webSpace(3) }
          : {
              marginBottom: webSpace(4),
              borderWidth: 1,
              borderColor: palette.border,
              borderRadius: TURN_SPACE.radiusMd,
              paddingHorizontal: TURN_SPACE.cardPad,
              paddingVertical: webSpace(2),
              rowGap: webSpace(1.5),
            }
      }
    >
      {entries.map(([key, value]) => (
        // On the sheet each key sits above its value: a phone has no room for a key column, and `description` broke in it.
        <View key={key} style={detail ? { gap: webSpace(0.5) } : { flexDirection: 'row', gap: webSpace(3), alignItems: 'flex-start' }}>
          <MarkdownText selectable style={[TURN_TYPE.xs, { width: detail ? undefined : webSpace(24), color: palette.muted70, fontFamily: monoFont }]}>
            {key}
          </MarkdownText>
          <View style={detail ? undefined : { flex: 1, minWidth: 0 }}>
            {typeof value === 'string' ? (
              <FrontmatterScalar value={value} />
            ) : Object.keys(value).length === 0 ? (
              <Text variant="muted" style={[TURN_TYPE.xs, { color: palette.muted60 }]}>
                —
              </Text>
            ) : (
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: webSpace(1) }}>
                {Object.entries(value).map(([k, v]) => (
                  <Badge key={k} variant="secondary">
                    <MarkdownText selectable style={{ fontSize: 12, lineHeight: 16, fontFamily: 'Roobert-Medium', color: palette.foreground }}>
                      {`${k}: ${v.replace(/^['"](.*)['"]$/, '$1') || '—'}`}
                    </MarkdownText>
                  </Badge>
                ))}
              </View>
            )}
          </View>
        </View>
      ))}
    </View>
  );
}

export function ToolMarkdownCard({ code }: { code: string }) {
  const frame = useToolCardFrame();
  const { frontmatter, body } = useMemo(() => parseFrontmatter(code), [code]);
  // A file is often wrapped by hand: its line ends are spaces, unlike a chat message's.
  const text = useMemo(() => joinWrappedLines(body, MARKDOWN_IT as unknown as Parameters<typeof joinWrappedLines>[1]), [body]);
  if (!code) return null;
  return (
    <PayloadCard copyText={code}>
      {frontmatter ? <MarkdownFrontmatterCard data={frontmatter} /> : null}
      <ProgressiveMarkdown content={text} surface={frame.backgroundColor} />
    </PayloadCard>
  );
}

/** A long file: the first screen at once, the rest a part per frame, so the tap that opened it answers right away. */
function ProgressiveMarkdown({ content, surface }: { content: string; surface?: string }) {
  const cuts = useMemo(() => markdownCuts(content), [content]);
  const [shown, setShown] = useState(1);
  useEffect(() => {
    if (shown >= cuts.length) return;
    const timer = setTimeout(() => setShown((n) => n + 1), 32);
    return () => clearTimeout(timer);
  }, [shown, cuts.length]);
  return <ToolMarkdown content={content.slice(0, cuts[Math.min(shown, cuts.length) - 1])} surface={surface} />;
}

export { PayloadCard as ToolOutputCard };
