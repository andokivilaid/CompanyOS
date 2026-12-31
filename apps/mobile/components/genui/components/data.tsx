import { createContext, Fragment, useContext, useEffect, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Pressable, useWindowDimensions, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { GenuiComponentProps } from '@kortix/sdk/genui/react';
import { cellLink, checklistKey, numericColumns, RANKED_ITEMS_SHOWN, statTone, TABLE_ROWS_SHOWN } from '@kortix/shared/genui-layout';

import { MarkdownText } from '@/components/markdown/markdown-text';
import { Icon } from '@/components/ui/icon';
import { Progress } from '@/components/ui/progress';
import { Separator } from '@/components/ui/separator';
import { Text } from '@/components/ui/text';
import { CheckCircleIcon, CircleIcon, MinusIcon, TrendDownIcon, TrendUpIcon } from '@/lib/icons';
import { haptics } from '@/lib/haptics';
import { TYPE } from '@/lib/markdown/markdown-layout';
import mobileType from '@/lib/ui/type-scale.json';
import { phoneColumns } from '@/lib/genui/table-columns';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';

import { FoldToggle, useFold } from './fold';
import { GenuiImageView } from './inline';
import { kids, THUMB, TRANSCRIPT_EDGE } from './layout';
import { openGenuiLink } from './open-link';

// As on web (`statTone`, shared): the glyph follows the direction, the color follows what it means, so fewer
// open bugs is a down arrow in green. The delta's text repeats it, so color is never the only carrier.
const TREND_ICON = { up: TrendUpIcon, down: TrendDownIcon, flat: MinusIcon } as const;
const TONE_TEXT = { good: 'text-kortix-green', bad: 'text-kortix-red', neutral: 'text-muted-foreground' } as const;
const CELL_PAD = { paddingHorizontal: 12, paddingVertical: 8 } as const;
const BODY_STYLE = { fontFamily: 'Roobert-Regular', ...mobileType.body } as const;
const BODY_MEDIUM_STYLE = { fontFamily: 'Roobert-Medium', ...mobileType.body } as const;
const SM_STYLE = { fontFamily: 'Roobert-Regular', ...TYPE.sm } as const;
const SM_MEDIUM_STYLE = { fontFamily: 'Roobert-Medium', ...TYPE.sm } as const;
const LARGE_MEDIUM_STYLE = { fontFamily: 'Roobert-Medium', fontSize: 17, lineHeight: 22, letterSpacing: -0.25 } as const;
const LARGE_SEMIBOLD_STYLE = { fontFamily: 'Roobert-SemiBold', fontSize: 17, lineHeight: 22, letterSpacing: -0.25 } as const;
const H4_MEDIUM_STYLE = { fontFamily: 'Roobert-Medium', fontSize: 20, lineHeight: 28, letterSpacing: -0.5 } as const;
const RANK_FIRST_TITLE_STYLE = { fontFamily: 'Roobert-Medium', fontSize: 18, lineHeight: 24 } as const;
const RANK_TITLE_STYLE = { fontFamily: 'Roobert-Medium', fontSize: 16, lineHeight: 20 } as const;

const strings = (value: unknown): string[] => (Array.isArray(value) ? (value as string[]) : []);

/** True for a Stat inside a StatRow: it renders as one cell of the row's card. On its own it is set larger. */
const InStatRow = createContext(false);

export function GenuiStat({ props }: GenuiComponentProps) {
  const inRow = useContext(InStatRow);
  const scheme = useTone();
  const theme = THEME[scheme];
  const { trend, tone } = statTone(props);
  const deltaColor =
    tone === 'good' ? THEME.accent[scheme].green : tone === 'bad' ? THEME.accent[scheme].red : theme.mutedForeground;
  return (
    <View className={inRow ? 'flex-1 gap-0.5 px-4 py-3' : 'gap-0.5 rounded-2xl bg-card px-4 py-3'}>
      <MarkdownText selectable style={[SM_STYLE, { color: theme.mutedForeground }]}>
        {props.label}
      </MarkdownText>
      {/* Wraps: at a large text size in a half-width cell a long value and its unit break onto two lines, never past the card. */}
      <View className="flex-row flex-wrap items-baseline gap-x-1">
        {/* `large` / `h4` for the size; medium, as on web: the number is not a heading. */}
        <MarkdownText
          selectable
          style={[
            inRow ? LARGE_MEDIUM_STYLE : H4_MEDIUM_STYLE,
            { flexShrink: 1, fontVariant: ['tabular-nums'], color: theme.foreground },
          ]}
        >
          {props.value}
        </MarkdownText>
        {props.unit ? (
          <MarkdownText selectable style={[SM_STYLE, { color: theme.mutedForeground }]}>
            {props.unit}
          </MarkdownText>
        ) : null}
      </View>
      {props.delta ? (
        <View className="flex-row items-center gap-1">
          {trend ? <Icon as={TREND_ICON[trend]} size={14} className={TONE_TEXT[tone]} /> : null}
          <MarkdownText selectable style={[SM_MEDIUM_STYLE, { fontVariant: ['tabular-nums'], color: deltaColor }]}>
            {props.delta}
          </MarkdownText>
        </View>
      ) : null}
    </View>
  );
}

/**
 * One card split by separators (web's divided band, in the mobile surface): two stats per row on a phone,
 * a vertical separator between them and a horizontal one between rows. An odd last stat takes the full row.
 */
export function GenuiStatRow({ props, renderChild }: GenuiComponentProps) {
  const stats = kids(props.stats);
  const rows = Array.from({ length: Math.ceil(stats.length / 2) }, (_, r) => stats.slice(r * 2, r * 2 + 2));
  return (
    <InStatRow.Provider value>
      <View className="overflow-hidden rounded-2xl bg-card">
        {rows.map((pair, r) => (
          <Fragment key={r}>
            {r > 0 ? <Separator /> : null}
            <View className="flex-row">
              {pair.map((stat, c) => (
                <Fragment key={stat.id}>
                  {c > 0 ? <Separator orientation="vertical" className="h-auto self-stretch" /> : null}
                  {renderChild(stat)}
                </Fragment>
              ))}
            </View>
          </Fragment>
        ))}
      </View>
    </InStatRow.Provider>
  );
}

/** A blank cell reads as a dash, as in a markdown table, so its header never labels nothing. */
function cellText(value: unknown) {
  if (value == null || value === '') return '—';
  // A cell that is only an address reads as the site's name and opens it, as on web.
  const link = cellLink(value);
  if (!link) return String(value);
  return (
    <Text accessibilityRole="link" className="underline" onPress={() => openGenuiLink(link.href)}>
      {link.label}
    </Text>
  );
}

/** The width a record gives one column: three short facts share a line, two medium ones do, a sentence takes it all. */
function fieldWidth(column: string, cells: unknown[], fontScale: number): '33.33%' | '50%' | '100%' {
  const longest = Math.max(column.length, ...cells.map((cell) => (cellLink(cell)?.label ?? String(cell ?? '')).length)) * fontScale;
  if (longest <= 12) return '33.33%';
  return longest <= 20 ? '50%' : '100%';
}

/**
 * The transcript never scrolls sideways (KRTX-5792). Columns that fit the text column stay aligned; past it,
 * each row becomes a record: its first cell is the title, and every other cell sits under its column's name, short
 * ones side by side. Five rows then read at a glance instead of as thirty `Column: value` lines, and the rightmost
 * field is still read with its header.
 */
export function GenuiTable({ props }: GenuiComponentProps) {
  const theme = THEME[useTone()];
  const columns = props.columns as string[];
  const rows = props.rows as unknown[][];
  const screen = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const fold = useFold(rows.length, TABLE_ROWS_SHOWN);
  const numeric = numericColumns(columns, rows);
  const text = rows.map((row) => columns.map((_, c) => cellLink(row[c])?.label ?? (row[c] == null || row[c] === '' ? '—' : String(row[c]))));
  // Before the card is measured: the window less the transcript's edges.
  const room = width || screen.width - 2 * TRANSCRIPT_EDGE;
  // With no rows there is nothing to stack, so the header row stays and its cells wrap to the card.
  const aligned = phoneColumns(columns, text, numeric, room, screen.fontScale) ?? (rows.length === 0 ? columns.map(() => room / columns.length) : null);
  // 14/20 like a markdown table (markdown-table.tsx), through the token rather than a text-sm class.
  const cellStyle = (c: number) => ({ width: aligned?.[c], ...TYPE.sm });
  const widths = columns.map((column, c) => fieldWidth(column, rows.map((row) => row[c]), screen.fontScale));
  const body = rows.slice(0, fold.shown).map((row, r) => (
    <Fragment key={r}>
      {r > 0 ? <Separator /> : null}
      {aligned ? (
        <View className="flex-row">
          {columns.map((_, c) => (
            <MarkdownText
              key={c}
              selectable
              style={[
                cellStyle(c),
                CELL_PAD,
                SM_STYLE,
                { color: theme.foreground },
                numeric[c]
                  ? { textAlign: 'right', fontVariant: ['tabular-nums'] }
                  : { fontVariant: [] },
              ]}
            >
              {cellText(row[c])}
            </MarkdownText>
          ))}
        </View>
      ) : (
        <View className="gap-2 px-4 py-3">
          <MarkdownText selectable style={[BODY_MEDIUM_STYLE, { color: theme.foreground }]}>
            {cellText(row[0])}
          </MarkdownText>
          <View className="-mr-3 flex-row flex-wrap gap-y-2">
            {columns.slice(1).map((column, i) => (
              <View key={i} style={{ width: widths[i + 1] }} className="gap-0.5 pr-3">
                {/* One field per row: its name on every row would repeat, so only a screen reader hears it. */}
                {columns.length > 2 ? (
                  <Text variant="muted" className="text-xs leading-4">
                    {column}
                  </Text>
                ) : null}
                <MarkdownText
                  selectable
                  accessibilityLabel={columns.length > 2 ? undefined : `${column}: ${text[r]![i + 1]}`}
                  style={[SM_STYLE, { color: theme.foreground, fontVariant: numeric[i + 1] ? ['tabular-nums'] : [] }]}
                >
                  {cellText(row[i + 1])}
                </MarkdownText>
              </View>
            ))}
          </View>
        </View>
      )}
    </Fragment>
  ));
  // As web's aria-label: the caption names the table for a screen reader.
  const table = (
    <View
      className="overflow-hidden rounded-2xl bg-card"
      accessibilityLabel={props.caption ? String(props.caption) : undefined}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
      {aligned ? (
        <View className="flex-row bg-secondary">
          {columns.map((column, c) => (
            <MarkdownText
              key={c}
              selectable
              style={[
                cellStyle(c),
                CELL_PAD,
                SM_MEDIUM_STYLE,
                { color: theme.foreground },
                numeric[c] && { textAlign: 'right' },
              ]}
            >
              {column}
            </MarkdownText>
          ))}
        </View>
      ) : null}
      {body}
    </View>
  );
  if (!props.caption && !fold.folds) return table;
  // The caption is the table's title, as on web: above it, on the left, outside the card.
  return (
    <View className="gap-2">
      {props.caption ? (
        <MarkdownText selectable style={[SM_MEDIUM_STYLE, { color: theme.foreground }]}>
          {props.caption}
        </MarkdownText>
      ) : null}
      {table}
      <FoldToggle fold={fold} />
    </View>
  );
}

/** Up to this many options stand side by side on a phone; more get a card each. */
const COMPARE_COLUMNS = 3;

/**
 * Two or three options side by side, so each fact is read across: the fact's name on its own line, the values under
 * it in equal columns, then every option's pros and cons in its column. The pick's column takes web's tint.
 */
function CompareColumns({ props }: { props: GenuiComponentProps['props'] }) {
  const { t } = useTranslation();
  const items = kids(props.items);
  const specs = strings(props.specs);
  const notes = items.some((item) => strings(item.props.pros).length + strings(item.props.cons).length > 0);
  const pick = items.findIndex((item) => item.props.name === props.winner);
  const share = 100 / items.length;
  return (
    <View className="overflow-hidden rounded-2xl bg-card">
      {pick >= 0 ? (
        <View pointerEvents="none" className="absolute bottom-0 top-0 bg-secondary" style={{ left: `${pick * share}%`, width: `${share}%` }} />
      ) : null}
      <View className="flex-row">
        {items.map((item, c) => (
          <Text
            key={item.id}
            className="flex-1 px-4 py-3 font-medium"
            accessibilityRole="header"
            accessibilityLabel={c === pick ? `${String(item.props.name)}, ${t('genui.pick', 'Pick')}` : undefined}
          >
            {String(item.props.name)}
          </Text>
        ))}
      </View>
      {/* Keyed by position: a model may repeat a spec label or a note. */}
      {specs.map((spec, i) => (
        <Fragment key={i}>
          <Separator />
          <View className="gap-0.5 py-2.5">
            <Text variant="muted" className="px-4 text-xs leading-4">
              {spec}
            </Text>
            <View className="flex-row">
              {items.map((item) => (
                <Text key={item.id} style={TYPE.sm} className="flex-1 px-4" accessibilityLabel={`${String(item.props.name)}, ${spec}: ${strings(item.props.values)[i] ?? '—'}`}>
                  {strings(item.props.values)[i] ?? '—'}
                </Text>
              ))}
            </View>
          </View>
        </Fragment>
      ))}
      {notes ? (
        <>
          <Separator />
          <View className="flex-row py-2.5">
            {items.map((item) => (
              <View key={item.id} className="flex-1 gap-1 px-4">
                <CompareNotes item={item} />
              </View>
            ))}
          </View>
        </>
      ) : null}
    </View>
  );
}

/** One option's pros in ink and cons muted; the sign carries which is which. */
function CompareNotes({ item }: { item: ReturnType<typeof kids>[number] }) {
  const theme = THEME[useTone()];
  return (
    <>
      {strings(item.props.pros).map((pro, i) => (
        <MarkdownText key={`+${i}`} selectable style={[SM_STYLE, { color: theme.foreground }]}>
          {`+ ${pro}`}
        </MarkdownText>
      ))}
      {strings(item.props.cons).map((con, i) => (
        <MarkdownText key={`-${i}`} selectable style={[SM_STYLE, { color: theme.mutedForeground }]}>
          {`− ${con}`}
        </MarkdownText>
      ))}
    </>
  );
}

export function GenuiCompare({ props }: GenuiComponentProps) {
  const { t } = useTranslation();
  const theme = THEME[useTone()];
  const { fontScale } = useWindowDimensions();
  const specs = strings(props.specs);
  // At a large text size three columns hold about one word each, so the options stack.
  if (kids(props.items).length <= (fontScale > 1.3 ? 2 : COMPARE_COLUMNS)) return <CompareColumns props={props} />;
  return (
    <View className="gap-3">
      {kids(props.items).map((item) => {
        const pick = props.winner === item.props.name;
        return (
        // Web tints the pick's whole column; on a phone each option is a card, so the pick's card takes the tint.
        <View key={item.id} className={`gap-2 rounded-2xl px-4 py-3 ${pick ? 'bg-secondary' : 'bg-card'}`}>
          <View className="flex-row items-center justify-between gap-3">
            {/* The tint marks the pick; screen readers hear it named, since a tint alone reaches none. */}
            <MarkdownText
              selectable
              style={[LARGE_SEMIBOLD_STYLE, { flexShrink: 1, color: theme.foreground }]}
              accessibilityLabel={pick ? `${String(item.props.name)}, ${t('genui.pick', 'Pick')}` : undefined}
            >
              {String(item.props.name)}
            </MarkdownText>
          </View>
          {/* Keyed by position: a model may repeat a spec label or a note. */}
          {/* The label takes at most 45% and wraps; the value takes the rest, right-aligned, so neither pushes the other off the card. */}
          {specs.map((spec, i) => (
            <View key={i} className="flex-row justify-between gap-3">
              <MarkdownText selectable style={[SM_STYLE, { maxWidth: '45%', flexShrink: 1, color: theme.mutedForeground }]}>
                {spec}
              </MarkdownText>
              <MarkdownText selectable style={[BODY_STYLE, { flex: 1, textAlign: 'right', color: theme.foreground }]}>
                {strings(item.props.values)[i] ?? '—'}
              </MarkdownText>
            </View>
          ))}
          <CompareNotes item={item} />
        </View>
        );
      })}
    </View>
  );
}

/** A ranked list, as on web: one row per item, best first, its rank in a mono lane. #1 takes the larger title. */
export function GenuiRankedList({ props }: GenuiComponentProps) {
  const theme = THEME[useTone()];
  const items = kids(props.items);
  const fold = useFold(items.length, RANKED_ITEMS_SHOWN);
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  return (
    // Each rank is its own card with a gap between, so the rows read apart.
    <View className="gap-2">
      {items.slice(0, fold.shown).map((item, index) => {
        const href = item.props.href;
        const onLinkPress = href ? () => openGenuiLink(href) : undefined;
        const first = index === 0;
        // A photo that fails leaves the row: the title says it all, and an empty box says nothing.
        const image = item.props.image && !failed.has(String(item.props.image)) ? String(item.props.image) : null;
        // The rank is a mono number in a fixed right-aligned lane, so "10" lines up with "9". The lane's line box
        // matches the title's, so the number sits on the title's baseline. #1 takes ink.
        const row = (
          <View className="flex-row items-start gap-3 rounded-2xl bg-card px-4 py-3.5">
            <Text
              className={`${items.length > 9 ? 'w-5' : 'w-3'} shrink-0 text-right font-mono text-xs tabular-nums ${first ? 'text-foreground font-medium leading-6' : 'text-muted-foreground leading-5'}`}
            >
              {index + 1}
            </Text>
            {image ? (
              <View className="size-10 overflow-hidden rounded-md bg-secondary">
                <GenuiImageView src={image} alt="" fixedHeight={40} look={{ bare: true, resizeMode: 'cover', compact: true, onError: () => setFailed((known) => new Set(known).add(image)) }} />
              </View>
            ) : null}
            <View className="flex-1 gap-0.5">
              <MarkdownText
                selectable
                onPress={onLinkPress}
                suppressHighlighting={Boolean(href)}
                style={[
                  first ? RANK_FIRST_TITLE_STYLE : RANK_TITLE_STYLE,
                  { color: theme.foreground, textDecorationLine: href ? 'underline' : 'none' },
                ]}
              >
                {String(item.props.title)}
              </MarkdownText>
              {/* The meta is its own line under the title, as a price or spec line: a side column squeezes a sentence. */}
              {item.props.meta ? (
                <MarkdownText
                  selectable
                  onPress={onLinkPress}
                  suppressHighlighting={Boolean(href)}
                  style={[SM_MEDIUM_STYLE, { fontVariant: ['tabular-nums'], color: theme.foreground }]}
                >
                  {String(item.props.meta)}
                </MarkdownText>
              ) : null}
              <MarkdownText
                selectable
                onPress={onLinkPress}
                suppressHighlighting={Boolean(href)}
                style={[SM_STYLE, { color: theme.mutedForeground }]}
              >
                {String(item.props.reason)}
              </MarkdownText>
            </View>
          </View>
        );
        return (
          <View key={item.id}>
            {href ? (
              <Pressable accessibilityRole="link" className="active:opacity-70" onPress={() => openGenuiLink(href)}>
                {row}
              </Pressable>
            ) : (
              row
            )}
          </View>
        );
      })}
      <FoldToggle fold={fold} />
    </View>
  );
}

/**
 * A journey or a process, as on web: each row is a cropped photo on a rail, the title with its meta on the right,
 * and the text lines. A hairline under each rail joins it to the next row. A row with no photo, or a photo that
 * fails to load, shows its number on the same rail. A streaming row waits for its photo until the row is finished,
 * so a half-written URL never loads.
 */
export function GenuiSteps({ props }: GenuiComponentProps) {
  const theme = THEME[useTone()];
  const steps = kids(props.steps);
  // Keyed by URL, not by step: a step whose URL changes gets a fresh try.
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  // A list whose every photo failed goes back to the narrow numbered rail.
  const photos = steps.some((step) => step.props.image && !failed.has(String(step.props.image)));
  return (
    <View>
      {steps.map((step, index) => {
        const last = index === steps.length - 1;
        const src = step.props.image && !step.partial ? String(step.props.image) : null;
        const image = src && !failed.has(src) ? src : null;
        return (
          <View key={step.id} className="flex-row gap-3">
            <View className="items-center" style={{ width: photos ? THUMB : 28 }}>
              {image ? (
                <View style={{ width: THUMB, height: THUMB }} className="overflow-hidden rounded-lg bg-secondary">
                  <GenuiImageView src={image} alt="" fixedHeight={THUMB} look={{ bare: true, resizeMode: 'cover', compact: true, onError: () => setFailed((known) => new Set(known).add(image)) }} />
                </View>
              ) : photos ? (
                // In a list with photos, a row without one keeps the same thumbnail size: its number on the well.
                <View style={{ width: THUMB, height: THUMB }} className="items-center justify-center rounded-lg bg-secondary">
                  <Text variant="muted" className="font-mono tabular-nums">
                    {index + 1}
                  </Text>
                </View>
              ) : (
                <View className="size-7 items-center justify-center rounded-full bg-secondary">
                  <Text variant="small" className="tabular-nums">
                    {index + 1}
                  </Text>
                </View>
              )}
              {last ? null : <View className="my-1.5 min-h-4 w-px flex-1 bg-border" />}
            </View>
            <View className={['flex-1 gap-0.5', last ? '' : 'pb-4', photos ? '' : 'pt-1'].filter(Boolean).join(' ')}>
              {/* Beside a photo the row is narrow: the time or cost goes under the title instead of breaking both. */}
              <View className={photos ? 'gap-0.5' : 'flex-row items-baseline justify-between gap-3'}>
                <MarkdownText selectable style={[BODY_MEDIUM_STYLE, { flexShrink: 1, color: theme.foreground }]}>
                  {String(step.props.title)}
                </MarkdownText>
                {step.props.meta ? (
                  <MarkdownText
                    selectable
                    style={[
                      SM_STYLE,
                      photos ? null : { maxWidth: '35%', textAlign: 'right' },
                      { fontVariant: ['tabular-nums'], color: theme.mutedForeground },
                    ]}
                  >
                    {String(step.props.meta)}
                  </MarkdownText>
                ) : null}
              </View>
              {step.props.text ? (
                <MarkdownText selectable style={[SM_MEDIUM_STYLE, { color: theme.foreground }]}>
                  {String(step.props.text)}
                </MarkdownText>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

/** Things to tick off, with a "3/9 ready" count and a bar. Ticks stay on this device (AsyncStorage): no request. */
export function GenuiChecklist({ node, props, streaming }: GenuiComponentProps) {
  const { t } = useTranslation();
  const theme = THEME[useTone()];
  const items = strings(props.items);
  const [done, setDone] = useState<ReadonlySet<number>>(new Set());
  const total = items.length;
  // Half a list has another key, so ticks are read and written only once the block is finished.
  const key = streaming || node.partial ? null : checklistKey(String(props.title), items);
  useEffect(() => {
    if (!key) return;
    let live = true;
    AsyncStorage.getItem(key)
      .then((raw) => {
        const saved: unknown = raw ? JSON.parse(raw) : null;
        // A tick made before the read finished wins over the saved ones.
        if (live && Array.isArray(saved)) setDone((known) => (known.size > 0 ? known : new Set(saved.filter((i) => Number.isInteger(i) && i >= 0 && i < total))));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [key, total]);
  const toggle = (index: number) => {
    haptics.selection();
    const next = new Set(done);
    if (!next.delete(index)) next.add(index);
    setDone(next);
    if (key) AsyncStorage.setItem(key, JSON.stringify([...next])).catch(() => {});
  };
  return (
    <View className="gap-3 rounded-2xl bg-card px-4 py-3">
      <View className="flex-row items-baseline justify-between gap-3">
        <MarkdownText selectable style={[BODY_MEDIUM_STYLE, { flexShrink: 1, color: theme.foreground }]}>
          {String(props.title)}
        </MarkdownText>
        <Text variant="muted" className="tabular-nums">
          {t('genui.checklistReady', { defaultValue: '{{done}}/{{total}} ready', done: done.size, total: items.length })}
        </Text>
      </View>
      <Progress value={items.length === 0 ? 0 : (done.size / items.length) * 100} className="h-1 bg-secondary" indicatorClassName="bg-foreground" />
      {/* Keyed by position: items only append while streaming, and a model may repeat one. */}
      <View>
        {items.map((item, index) => {
          const checked = done.has(index);
          return (
            <Pressable
              key={index}
              accessibilityRole="checkbox"
              accessibilityState={{ checked }}
              className="min-h-11 flex-row items-center gap-3 py-1.5 active:opacity-70"
              onPress={() => toggle(index)}
            >
              {checked ? <Icon as={CheckCircleIcon} size={20} weight="fill" /> : <Icon as={CircleIcon} size={20} className="text-muted-foreground" />}
              <MarkdownText
                selectable
                onPress={() => toggle(index)}
                suppressHighlighting
                style={[
                  BODY_STYLE,
                  {
                    flexShrink: 1,
                    color: checked ? theme.mutedForeground : theme.foreground,
                    textDecorationLine: checked ? 'line-through' : 'none',
                  },
                ]}
              >
                {item}
              </MarkdownText>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
