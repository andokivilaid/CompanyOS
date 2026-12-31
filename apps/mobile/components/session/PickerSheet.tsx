/**
 * PickerSheet — the bottom sheet behind the composer's model pill and the
 * thread header's agent pill.
 *
 * Title, an optional search field (lists longer than `PICKER_SEARCH_THRESHOLD`),
 * an optional block above the list (`children`: the model sheet's thinking
 * control and AutoContinue row), then Claude iOS 26 style picker rows (16pt
 * Medium title, optional 13pt Regular muted description, ring-accent-blue
 * checkmark on the active row) grouped into continuous 22pt rounded cards by
 * `option.group`. Choosing a row applies and, unless `closeOnSelect` is false,
 * closes.
 *
 * Detents:
 * - A tabbed or searchable picker opens at the floating 54% Liquid Glass detent
 *   and smoothly expands to 100% full width & height on scroll or drag
 *   (`PARTIAL_SHEET_SNAP`). `FadeEdges` softly fades scrolling rows beneath
 *   `SheetTitleRow`'s floating Liquid Glass `×` button and title.
 * - A short untabbed list sizes dynamically to its content up to 70% of the
 *   screen, then 100%.
 *
 * `tabs` pins a `FloatingTabCapsule glass` bar at the bottom over a `PinnedBar`
 * fade, anchored cleanly at both 54% and 100% detents.
 */
import * as React from 'react';
import { Pressable, StyleSheet, View, useWindowDimensions } from 'react-native';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { FadeEdges } from '@/components/kortix/fade-edges';
import {
  type SheetRef,
  KortixBottomSheetModal,
  useCloseThen,
  useSheetBackground,
  useSheetHandle,
} from '@/components/kortix/sheet';
import { SheetTextInput } from '@/components/kortix/SheetInput';
import { TILES, tileStyle } from '@/components/kortix/row-tiles';
import { SurfaceContext, rowSurface } from '@/components/kortix/surface-context';
import { PinnedBar, usePinnedBarInset } from '@/components/kortix/pinned-bar';
import { FloatingTabCapsule, type FloatingTabItem } from '@/components/navigation/FloatingTabBar';
import { FLOATING_BAR_HEIGHT } from '@/components/navigation/tab-bar-layout';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { CheckIcon } from '@/lib/icons';
import { pickerSections, showsPickerSearch, type PickerOption, type PickerSection } from '@/lib/session/composer-config';
import { useSheetRowLimit } from '@/components/kortix/sheet-settled';
import { cn } from '@/lib/utils/utils';

/**
 * Default stops:
 * - tabbed or searchable pickers open at 54% (authentic floating inset Liquid
 *   Glass sheet on iOS 26) and smoothly snap up to 100% full width & height.
 * - short untabbed lists keep dynamic content sizing up to 70%, then 100%.
 */
export const PARTIAL_SHEET_SNAP = ['54%', '100%'];
const FULL_SCREEN_SNAP = ['100%'];

const CARD_RADIUS = 22;
const ROW_PADDING_X = 18;
const ROW_MIN_HEIGHT = TILES ? 56 : 52;
const TOP_FADE_HEIGHT = 16;
const TAB_BOTTOM_FADE_HEIGHT = 20;

export type PickerRowOption = PickerOption & {
  /** Optional muted subtitle rendered under the option label. */
  description?: string;
};

interface PickerSheetTabs {
  items: FloatingTabItem[];
  activeIndex: number;
  onSelect: (index: number) => void;
}

interface PickerSheetProps {
  title: string;
  options: PickerRowOption[];
  /** The option in effect now; its row carries the ring-accent-blue check. */
  activeKey: string | null;
  onSelect: (key: string) => void;
  /** Placeholder and label of the search field, e.g. "Search models". */
  searchLabel: string;
  /** Shown when the search hides every row, e.g. "No matching models". */
  emptyLabel: string;
  /** Rendered between the search field and the rows. */
  children?: React.ReactNode;
  /**
   * Choosing a row closes the sheet (default). The model sheet passes false:
   * after a model pick the user may still set its thinking level.
   */
  closeOnSelect?: boolean;
  /**
   * Shown instead of the rows when there are no options at all (design.md
   * Projects empty state: `large` title, one primary pill, nothing else).
   */
  empty?: { title: string; actionLabel: string; onAction: () => void };
  /** A tab bar pinned at the bottom. The caller swaps the content per tab. */
  tabs?: PickerSheetTabs;
  /** One icon `Button` at the far right of the title row (the Agent tab's `+`). */
  titleTrailing?: React.ReactNode;
}

export const PickerSheet = React.forwardRef<SheetRef, PickerSheetProps>(
  ({ title, options, activeKey, onSelect, searchLabel, emptyLabel, children, empty, closeOnSelect = true, tabs, titleTrailing }, ref) => {
    const modalRef = useSheetHandle(ref);
    const { height } = useWindowDimensions();
    const insets = useSafeAreaInsets();
    const [query, setQuery] = React.useState('');
    const sheetBackground = useSheetBackground();
    const tabBarInset = usePinnedBarInset(FLOATING_BAR_HEIGHT);
    // A new tab is a new list: its search starts empty.
    const activeTab = tabs?.activeIndex;
    React.useEffect(() => setQuery(''), [activeTab]);
    // The empty state's action (e.g. `ConnectProviderSheet`) must not present
    // while this sheet is still animating closed — never two overlays at
    // once (`useCloseThen`, the shared slot). `onDismiss` fires once the
    // close animation actually finishes.
    const { deferAfterClose, takeAfterClose } = useCloseThen();

    const searchable = showsPickerSearch(options.length);
    const fixedSheet = searchable || Boolean(tabs);
    const sections = React.useMemo(
      () => pickerSections(options, query) as Array<Omit<PickerSection, 'options'> & { options: PickerRowOption[] }>,
      [options, query],
    );

    const scrollContent = (
      <SheetScrollView
        style={fixedSheet ? { flex: 1 } : undefined}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{
          paddingHorizontal: 16,
          // Pad at least `TOP_FADE_HEIGHT` when wrapped in `FadeEdges` so the
          // first block rests 100% opaque below the fade at scroll offset 0.
          paddingTop: fixedSheet ? TOP_FADE_HEIGHT : 4,
          // A tab bar floats over the list's end: pad past it.
          paddingBottom: tabs ? tabBarInset : Math.max(insets.bottom, 16) + 8,
          gap: 18,
        }}>
        {searchable ? (
          <SheetTextInput
            value={query}
            onChangeText={setQuery}
            placeholder={searchLabel}
            accessibilityLabel={searchLabel}
            autoCapitalize="none"
            autoCorrect={false}
            clearButtonMode="while-editing"
            returnKeyType="search"
          />
        ) : null}

        {children}

        <PickerSections
          sections={sections}
          activeKey={activeKey}
          onPick={(key) => {
            haptics.selection();
            onSelect(key);
            if (closeOnSelect) modalRef.current?.dismiss();
          }}
        />

        {options.length === 0 && empty ? (
          <View className="items-center gap-6 py-6">
            <Text variant="large">{empty.title}</Text>
            <Button
              size="lg"
              className="rounded-full"
              onPress={() => {
                haptics.tap();
                // Defer to `onDismiss`: never present the next sheet while
                // this one is still animating closed.
                deferAfterClose(empty.onAction);
                modalRef.current?.dismiss();
              }}>
              <Text>{empty.actionLabel}</Text>
            </Button>
          </View>
        ) : sections.length === 0 ? (
          <View className="items-center py-6">
            <Text variant="muted">{emptyLabel}</Text>
          </View>
        ) : null}
      </SheetScrollView>
    );

    return (
      <KortixBottomSheetModal
        ref={modalRef}
        title={title}
        titleTrailing={titleTrailing}
        snapPoints={fixedSheet ? PARTIAL_SHEET_SNAP : FULL_SCREEN_SNAP}
        enableDynamicSizing={!fixedSheet}
        maxDynamicContentSize={Math.floor(height * 0.7)}
        topInset={insets.top}
        enablePanDownToClose
        onDismiss={() => {
          setQuery('');
          takeAfterClose()?.();
        }}
        keyboardBehavior="interactive"
        keyboardBlurBehavior="restore">
        <View style={fixedSheet ? { flex: 1 } : undefined}>
          {fixedSheet ? (
            <FadeEdges
              top={TOP_FADE_HEIGHT}
              bottom={tabs ? TAB_BOTTOM_FADE_HEIGHT : 0}
              background={sheetBackground}>
              {scrollContent}
            </FadeEdges>
          ) : (
            scrollContent
          )}
          {tabs ? (
            <PinnedBar controlHeight={FLOATING_BAR_HEIGHT} background={sheetBackground} className="justify-center px-4">
              <FloatingTabCapsule
                glass
                items={tabs.items}
                activeIndex={tabs.activeIndex}
                onSelect={(index) => {
                  if (index !== tabs.activeIndex) haptics.selection();
                  tabs.onSelect(index);
                }}
              />
            </PinnedBar>
          ) : null}
        </View>
      </KortixBottomSheetModal>
    );
  },
);
PickerSheet.displayName = 'PickerSheet';

/**
 * The picker rows. A child of the sheet, so it reads `SheetSettledContext`:
 * while the sheet opens only the first rows mount (`useSheetRowLimit`), the
 * rest once it is at rest (KRTX-2929: a provider's whole model list mounted
 * during the open dropped frames). Only a fixed-detent sheet (search or tabs)
 * holds more rows than the limit, so a content-sized sheet never grows late.
 */
function PickerSections({
  sections,
  activeKey,
  onPick,
}: {
  sections: Array<{ title: string | undefined; options: PickerRowOption[] }>;
  activeKey: string | null;
  onPick: (key: string) => void;
}) {
  const surface = React.useContext(SurfaceContext);
  let budget = useSheetRowLimit(sections.reduce((n, section) => n + section.options.length, 0));
  return sections.map((section) => {
    if (budget <= 0) return null;
    const rows = section.options.slice(0, budget);
    budget -= rows.length;
    return (
      <View key={section.title ?? ''}>
        {section.title ? (
          <Text
            variant="muted"
            className="mb-2 px-2 font-roobert-medium text-[13px] leading-[17px] text-muted-foreground">
            {section.title}
          </Text>
        ) : null}
        <View
          className={TILES ? undefined : cn('overflow-hidden', rowSurface(surface))}
          style={TILES ? undefined : { borderRadius: CARD_RADIUS, borderCurve: 'continuous' }}>
          {rows.map((option, index) => {
            const row = (
              <PickerOptionRow
                key={option.key}
                option={option}
                checked={option.key === activeKey}
                separated={!TILES && index > 0}
                onPress={() => onPick(option.key)}
              />
            );
            return TILES ? (
              <View
                key={option.key}
                className={cn('overflow-hidden', rowSurface(surface))}
                style={tileStyle(index === 0, index === section.options.length - 1, CARD_RADIUS)}>
                {row}
              </View>
            ) : (
              row
            );
          })}
        </View>
      </View>
    );
  });
}

function PickerOptionRow({
  option,
  checked,
  separated,
  onPress,
}: {
  option: PickerRowOption;
  checked: boolean;
  separated: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="radio"
      accessibilityState={{ selected: checked, checked }}
      accessibilityLabel={option.description ? `${option.label}, ${option.description}` : option.label}
      className="active:bg-accent">
      {separated ? (
        <View
          pointerEvents="none"
          className="bg-border"
          style={{
            position: 'absolute',
            top: 0,
            left: ROW_PADDING_X,
            right: ROW_PADDING_X,
            height: StyleSheet.hairlineWidth,
          }}
        />
      ) : null}
      <View
        className="flex-row items-center py-3.5"
        style={{ paddingHorizontal: ROW_PADDING_X, minHeight: ROW_MIN_HEIGHT }}>
        <View className="flex-1">
          <Text
            className="font-roobert-medium text-[16px] leading-[21px] text-foreground"
            numberOfLines={1}>
            {option.label}
          </Text>
          {option.description ? (
            <Text
              className="mt-0.5 font-roobert text-[13px] leading-[17px] text-muted-foreground"
              numberOfLines={2}>
              {option.description}
            </Text>
          ) : null}
        </View>
        {checked ? (
          <View className="ml-3 shrink-0">
            <Icon as={CheckIcon} size={18} className="text-kortix-base" />
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}
