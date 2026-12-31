/**
 * RangeCalendar — one month of days to pick a range from: the first tap starts
 * it, the second ends it. The same control on iOS and Android, web's range
 * calendar on a phone. A day after `max` cannot be picked. The rules are in
 * `lib/ui/range-calendar.ts`.
 */
import * as React from 'react';
import { Pressable, View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { CaretLeftIcon, CaretRightIcon } from '@/lib/icons';
import { dayPlace, monthWeeks, pickDay, type DayRange } from '@/lib/ui/range-calendar';
import { cn } from '@/lib/utils/index';

const HIT = { top: 6, bottom: 6, left: 6, right: 6 };

export function RangeCalendar({ value, onChange, max }: { value: DayRange; onChange: (range: DayRange) => void; max: Date }) {
  const [shown, setShown] = React.useState(() => {
    const start = value.from ?? max;
    return { year: start.getFullYear(), month: start.getMonth() };
  });
  const weeks = monthWeeks(shown.year, shown.month);
  const isLast = shown.year === max.getFullYear() && shown.month === max.getMonth();
  const step = (by: number) => {
    haptics.selection();
    const next = new Date(shown.year, shown.month + by, 1);
    setShown({ year: next.getFullYear(), month: next.getMonth() });
  };

  return (
    <View className="gap-1">
      <View className="flex-row items-center justify-between pb-1">
        <Button variant="ghost" size="icon" className="rounded-full" onPress={() => step(-1)} accessibilityLabel="Previous month" hitSlop={HIT}>
          <Icon as={CaretLeftIcon} size={20} className="text-foreground" />
        </Button>
        <Text className="font-roobert-medium" accessibilityLiveRegion="polite">
          {new Date(shown.year, shown.month, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}
        </Text>
        <Button
          variant="ghost"
          size="icon"
          className="rounded-full"
          disabled={isLast}
          onPress={() => step(1)}
          accessibilityLabel="Next month"
          hitSlop={HIT}>
          <Icon as={CaretRightIcon} size={20} className="text-foreground" />
        </Button>
      </View>
      {/* 2024-01-01 is a Monday: the week starts there. */}
      <View className="flex-row" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        {Array.from({ length: 7 }, (_, i) => (
          <Text key={i} variant="muted" className="flex-1 text-center text-xs">
            {new Date(2024, 0, i + 1).toLocaleDateString(undefined, { weekday: 'narrow' })}
          </Text>
        ))}
      </View>
      {weeks.map((week, row) => (
        <View key={row} className="flex-row">
          {week.map((day, column) => {
            if (!day) return <View key={column} className="h-11 flex-1" />;
            const place = dayPlace(value, day);
            const disabled = day > max;
            return (
              <Pressable
                key={column}
                testID="calendar-day"
                disabled={disabled}
                accessibilityRole="button"
                accessibilityLabel={day.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}
                accessibilityState={{ selected: place !== null, disabled }}
                onPress={() => {
                  haptics.selection();
                  onChange(pickDay(value, day));
                }}
                className="h-11 flex-1 items-center justify-center active:opacity-70">
                <View
                  // Kept as its own view: Android drops the round corners of a fill that arrives later.
                  collapsable={false}
                  className={cn(
                    'size-10 items-center justify-center rounded-full',
                    place === 'end' && 'bg-primary',
                    place === 'inside' && 'bg-foreground/[0.06]',
                  )}>
                  <Text
                    maxFontSizeMultiplier={1.4}
                    className={place === 'end' ? 'text-primary-foreground' : disabled ? 'text-muted-foreground/50' : undefined}
                    style={{ fontVariant: ['tabular-nums'] }}>
                    {day.getDate()}
                  </Text>
                </View>
              </Pressable>
            );
          })}
        </View>
      ))}
    </View>
  );
}
