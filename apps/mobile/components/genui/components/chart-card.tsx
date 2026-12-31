/**
 * The genui chart card shell: the title + Show-data header row, the series
 * legend, the figure slot, and the values sheet with the `DataTable`. The
 * bar/line model lives in `./charts`, the pie model in `./chart-pie`.
 */

import { useRef, useState, type ReactNode } from 'react';
import { Pressable, View } from 'react-native';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { useTranslation } from 'react-i18next';

import { KortixBottomSheetModal } from '@/components/kortix/sheet';
import { MarkdownText } from '@/components/markdown/markdown-text';
import { Separator } from '@/components/ui/separator';
import { Text } from '@/components/ui/text';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';

const SM_STYLE = { fontFamily: 'Roobert-Regular', fontSize: 14, lineHeight: 20 } as const;
const SM_MEDIUM_STYLE = { fontFamily: 'Roobert-Medium', fontSize: 14, lineHeight: 20 } as const;

export type Cell = string | number | null;
export type Slice = { key: string; label: string; value: number; percent: number; fill: string };

/** Web's `DIMMED`: the opacity of every series but the focused one. */
export const DIMMED = 0.15;

/**
 * The series (or slice) a reader focused from the legend, by index. Web previews on hover and selects on
 * click; a phone has only the tap, so a tap selects and a second tap on the same item clears it.
 */
export function useSeriesFocus() {
  const [focused, setFocused] = useState<number | null>(null);
  return {
    focused,
    toggle: (index: number) => setFocused((current) => (current === index ? null : index)),
    opacity: (index: number) => (focused === null || focused === index ? 1 : DIMMED),
  };
}
export type SeriesFocus = ReturnType<typeof useSeriesFocus>;

/**
 * A legend item (web's `legendTarget`): a tap focuses its series or slice, a second tap clears it. The
 * focused item keeps the hover fill (rounded-sm) and turns ink. Without `focus` it is inert.
 */
export function LegendItem({
  focus,
  index,
  label,
  className = '',
  children,
}: {
  focus: SeriesFocus | undefined;
  index: number;
  /** The screen-reader text, when the visible text does not carry the whole value. */
  label?: string;
  className?: string;
  children: ReactNode;
}) {
  const selected = focus?.focused === index;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected }}
      disabled={!focus}
      hitSlop={4}
      onPress={() => focus?.toggle(index)}
      className={`flex-row items-center rounded-sm ${selected ? 'bg-secondary' : ''} ${className}`}
    >
      {children}
    </Pressable>
  );
}

/** The card every genui chart renders through: the title + Show-data header
 * row, the series legend, the figure, and the values sheet. */
export function ChartCard({
  title,
  source,
  legend,
  palette = [],
  focus,
  minHeight,
  head,
  rows,
  format,
  children,
}: {
  /** What the chart shows, when the model wrote it; the source then moves under the plot. */
  title?: string;
  source: string;
  legend: string[];
  /** Legend swatch colors, one per series; a card without a legend (pie) needs none. */
  palette?: string[];
  /** When set, a tap on a legend item focuses its series (`useSeriesFocus`). */
  focus?: SeriesFocus;
  /** The settled height the pending block reserved (`pending.tsx`): the card never settles shorter. */
  minHeight: number;
  head: string[];
  rows: Cell[][];
  format: (value: Cell) => string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const theme = THEME[useTone()];
  const sheet = useRef<BottomSheetModal>(null);
  return (
    <View style={{ minHeight }} className="gap-2 rounded-2xl bg-card p-4">
      {/* Header row: the title (or the bare source) on the left, Show data on the right. A written title wraps. */}
      <View className="flex-row items-start gap-3">
        <MarkdownText selectable numberOfLines={title ? undefined : 1} style={[SM_MEDIUM_STYLE, { flex: 1, color: theme.foreground }]}>
          {title ?? source}
        </MarkdownText>
        <Pressable
          accessibilityRole="button"
          hitSlop={12}
          className="py-0.5 active:opacity-70"
          onPress={() => sheet.current?.present()}
        >
          <Text variant="muted">{t('genui.showData', 'Show data')}</Text>
        </Pressable>
      </View>
      {legend.length > 0 ? (
        // Web's legend pill: the focused item keeps the hover fill and turns ink.
        <View className="-mx-1.5 flex-row flex-wrap gap-x-1 gap-y-1">
          {legend.map((name, i) => (
            <LegendItem key={i} focus={focus} index={i} className="gap-1.5 px-1.5 py-0.5">
              <View style={{ backgroundColor: palette[i] }} className="size-2.5 rounded-sm" />
              <Text variant="muted" className={`shrink ${focus?.focused === i ? 'text-foreground' : ''}`}>
                {name}
              </Text>
            </LegendItem>
          ))}
        </View>
      ) : null}
      {children}
      {title ? (
        <Text variant="muted" className="text-xs leading-4">
          {source}
        </Text>
      ) : null}
      <KortixBottomSheetModal ref={sheet} title={t('genui.showData', 'Show data')} snapPoints={['60%']} enableDynamicSizing={false}>
        {/* The table scrolls inside the sheet, so a 365-point series keeps the title row in view. */}
        <SheetScrollView contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 24 }}>
          <MarkdownText selectable style={[SM_STYLE, { paddingBottom: 8, color: theme.mutedForeground }]}>
            {title ?? source}
          </MarkdownText>
          <DataTable head={head} rows={rows} format={format} />
        </SheetScrollView>
      </KortixBottomSheetModal>
    </View>
  );
}

/** Every value as text, so color never carries a number alone. Label column wider; values align right. */
function DataTable({ head, rows, format }: { head: string[]; rows: Cell[][]; format: (value: Cell) => string }) {
  const theme = THEME[useTone()];
  const flex = (c: number) => ({ flex: c === 0 ? 1.4 : 1 });
  return (
    <View>
      <View className="flex-row gap-3 py-1.5">
        {head.map((cell, c) => (
          <MarkdownText
            key={c}
            selectable
            style={[flex(c), SM_STYLE, { color: theme.mutedForeground }, c > 0 && { textAlign: 'right' }]}
          >
            {cell}
          </MarkdownText>
        ))}
      </View>
      {rows.map((row, r) => (
        <View key={r}>
          <Separator />
          <View className="flex-row gap-3 py-1.5">
            {row.map((cell, c) =>
              c === 0 ? (
                <MarkdownText key={c} selectable style={[flex(c), SM_STYLE, { color: theme.mutedForeground }]}>
                  {format(cell)}
                </MarkdownText>
              ) : (
                <MarkdownText
                  key={c}
                  selectable
                  style={[
                    flex(c),
                    SM_MEDIUM_STYLE,
                    { textAlign: 'right', fontVariant: ['tabular-nums'], color: theme.foreground },
                  ]}
                >
                  {format(cell)}
                </MarkdownText>
              ),
            )}
          </View>
        </View>
      ))}
    </View>
  );
}
