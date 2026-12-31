import { Pressable } from 'react-native';

import { IOS_NATIVE_SELECT_AVAILABLE, IosNativeSelect } from '@/components/kortix/native-select';
import { AnchoredMenu, MenuRow } from '@/components/kortix/anchored-menu';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { CaretUpDownIcon } from '@/lib/icons';
import { cn } from '@/lib/utils/utils';

type SelectFieldOption = { value: string; label: string };

const FIELD_CLASS = 'h-12 flex-row items-center gap-2 rounded-xl bg-secondary px-4 active:opacity-80';

/** A pick-one form field. Use the iOS system menu where available; keep the
 * shared `AnchoredMenu` on Android and older iOS binaries. */
export function SheetSelectField({
  label,
  selected,
  options,
  placeholder,
  emptyLabel,
  disabled = false,
  onChange,
}: {
  label: string;
  selected: SelectFieldOption | undefined;
  options: readonly SelectFieldOption[];
  placeholder: string;
  emptyLabel?: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const change = (value: string) => {
    if (disabled || value === selected?.value || !options.some((option) => option.value === value)) return;
    haptics.selection();
    onChange(value);
  };
  const text = selected?.label ?? (disabled || options.length ? placeholder : emptyLabel ?? placeholder);

  if (IOS_NATIVE_SELECT_AVAILABLE && !disabled && options.length > 0) {
    return (
      <IosNativeSelect
        accessibilityLabel={label}
        value={selected?.value ?? ''}
        options={options}
        onChange={change}
        ios={{ kind: 'field', text }}
      />
    );
  }

  const locked = disabled || options.length === 0;
  return (
    <AnchoredMenu
      matchTrigger
      accessibilityLabel={label}
      disabled={locked}
      list={{
        data: options,
        keyExtractor: optionKey,
        renderItem: ({ item }) => (
          <MenuRow
            radio
            label={item.label}
            checked={item.value === selected?.value}
            onPress={() => change(item.value)}
          />
        ),
      }}
      trigger={(open, expanded) => (
        <Pressable
          onPress={() => {
            haptics.tap();
            open();
          }}
          disabled={locked}
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityValue={{ text }}
          accessibilityState={{ expanded, disabled: locked }}
          className={cn(FIELD_CLASS, locked && 'opacity-50')}>
          <Text className={cn('flex-1', !selected && 'text-muted-foreground')} numberOfLines={1}>
            {text}
          </Text>
          <Icon as={CaretUpDownIcon} size={16} className="text-muted-foreground" />
        </Pressable>
      )}
    />
  );
}

const optionKey = (option: SelectFieldOption) => option.value;
