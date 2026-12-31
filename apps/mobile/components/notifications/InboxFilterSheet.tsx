/**
 * InboxFilterSheet — the Inbox's filter, sort and group menu as a sheet: on
 * Android, and on an iOS binary without the system menu. On iOS the system
 * menu (`NativeMenuButton`) opens it for one thing, the Custom range, which a
 * menu cannot draw.
 *
 * One row per facet with what is picked; a row pushes its choices
 * (`sheet-push`), Custom pushes the range calendar. A pick applies at once and
 * the sheet stays open. Rows come from `lib/notifications/inbox-menu.ts`.
 */
import * as React from 'react';
import { BackHandler, Platform, View } from 'react-native';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import Animated from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { CountBadge } from '@/components/kortix/count-badge';
import { RangeCalendar } from '@/components/kortix/range-calendar';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { KortixBottomSheetModal } from '@/components/kortix/sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { POP_IN, PUSH_IN, SheetBackButton } from '@/components/kortix/sheet-push';
import { haptics } from '@/lib/haptics';
import { facetNarrows, pickInboxChoice, type InboxFacet, type InboxFacetKey, type InboxView } from '@/lib/notifications/inbox-menu';

export interface InboxFilterSheetRef {
  /** The menu, or straight to the Custom range. */
  open: (at?: 'custom') => void;
}

interface InboxFilterSheetProps {
  view: InboxView;
  facets: InboxFacet[];
  /** A filter is on: the Clear filters row shows. */
  active: boolean;
  onView: (view: InboxView) => void;
  onClear: () => void;
}

type Level = 'menu' | 'custom' | InboxFacetKey;

export const InboxFilterSheet = React.forwardRef<InboxFilterSheetRef, InboxFilterSheetProps>(
  function InboxFilterSheet({ view, facets, active, onView, onClear }, ref) {
    const insets = useSafeAreaInsets();
    const sheetRef = React.useRef<BottomSheetModal>(null);
    const [shown, setShown] = React.useState(false);
    const [level, setLevel] = React.useState<Level>('menu');
    // Where the sheet opened: the first level has no Back and does not slide in.
    const [first, setFirst] = React.useState<Level>('menu');
    const [returning, setReturning] = React.useState(false);

    React.useImperativeHandle(ref, () => ({
      open: (at) => {
        setFirst(at ?? 'menu');
        setLevel(at ?? 'menu');
        setReturning(false);
        setShown(true);
        sheetRef.current?.present();
      },
    }), []);

    const push = (next: Level) => {
      haptics.tap();
      setReturning(false);
      setLevel(next);
    };
    const back = React.useCallback(() => {
      haptics.tap();
      setReturning(true);
      setLevel(level === 'custom' ? 'since' : 'menu');
    }, [level]);

    // Android back goes up one level, then closes the sheet.
    React.useEffect(() => {
      if (Platform.OS !== 'android' || !shown) return undefined;
      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        if (level === first) sheetRef.current?.dismiss();
        else back();
        return true;
      });
      return () => subscription.remove();
    }, [back, first, level, shown]);

    const pick = (key: InboxFacetKey, value: string) => {
      if (key === 'since' && value === 'custom') return push('custom');
      haptics.selection();
      onView(pickInboxChoice(view, key, value));
    };
    // A facet leaves the menu when its last extra choice is unpicked: show the menu, not an empty page.
    const facet = facets.find((one) => one.key === level);
    const at: Level = level === 'custom' || facet ? level : 'menu';
    const { since } = view.filters;

    const row = (one: InboxFacet) => (
      <SettingsRow key={one.key} label={one.title} value={one.summary ?? undefined} onPress={() => push(one.key)} />
    );
    const narrow = facets.filter((one) => facetNarrows(one.key));
    const arrange = facets.filter((one) => !facetNarrows(one.key));

    return (
      <KortixBottomSheetModal
        ref={sheetRef}
        title={at === 'custom' ? 'Custom' : (facet?.title ?? 'Filter')}
        titleLeading={at === first ? undefined : <SheetBackButton onPress={back} />}
        enableDynamicSizing
        enablePanDownToClose
        onDismiss={() => setShown(false)}>
        <SheetScrollView
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}>
          <Animated.View
            key={at}
            entering={returning ? POP_IN : at === first ? undefined : PUSH_IN}
            className="px-4"
            style={{ gap: 18 }}>
            {at === 'custom' ? (
              <RangeCalendar
                max={new Date()}
                value={since?.preset === 'custom' ? since : {}}
                onChange={(range) => onView({ ...view, filters: { ...view.filters, since: { preset: 'custom', ...range } } })}
              />
            ) : facet ? (
              <SettingsGroup>
                {facet.choices.map((choice) => (
                  <SettingsRow
                    key={choice.value}
                    label={choice.label}
                    labelAccessory={choice.count ? <CountBadge count={choice.count} /> : undefined}
                    checked={choice.checked}
                    // Custom opens the calendar: it keeps its chevron.
                    right={choice.value === 'custom' ? undefined : null}
                    onPress={() => pick(facet.key, choice.value)}
                  />
                ))}
              </SettingsGroup>
            ) : (
              <View style={{ gap: 18 }}>
                <SettingsGroup>{narrow.map(row)}</SettingsGroup>
                <SettingsGroup>{arrange.map(row)}</SettingsGroup>
                {active ? (
                  <SettingsGroup>
                    <SettingsRow
                      label="Clear filters"
                      right={null}
                      onPress={() => {
                        haptics.selection();
                        onClear();
                      }}
                    />
                  </SettingsGroup>
                ) : null}
              </View>
            )}
          </Animated.View>
        </SheetScrollView>
      </KortixBottomSheetModal>
    );
  },
);
